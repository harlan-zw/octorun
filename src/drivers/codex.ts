import type { ChildProcess } from 'node:child_process'
import type { DaemonDriverStatus } from '../protocol.ts'
import type { Result, TaskFailure, Usage } from '../types.ts'
import type { AgentDriver, DriverRunContext, DriverTurnResult, VerifyFeedback } from './types.ts'
import { spawn } from 'node:child_process'
import { err, isPlainObject, ok } from '../types.ts'
import { extractProposalsFromText, formatVerifyFeedbackPrompt } from './proposals.ts'

export interface CodexDriverOptions {
  binary?: string
  env?: NodeJS.ProcessEnv
  spawn?: typeof spawn
}

const MAX_LOG_SUMMARY_CHARS = 2000
const MAX_STDERR_BYTES = 65_536
const PROBE_TIMEOUT_MS = 10_000

const CODEX_ENV_ALLOWLIST = new Set([
  'HOME',
  'PATH',
  'USER',
  'LOGNAME',
  'SHELL',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'LANG',
  'LANGUAGE',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TERM',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'NODE_USE_SYSTEM_CA',
  'NODE_USE_ENV_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'CODEX_HOME',
  'OPENAI_API_KEY',
  'OPENAI_ORG_ID',
  'OPENAI_PROJECT',
])

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function truncateSummary(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length <= MAX_LOG_SUMMARY_CHARS)
    return trimmed
  return `${trimmed.slice(0, MAX_LOG_SUMMARY_CHARS - 3)}...`
}

function sanitizeCodexEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined)
      continue
    if (CODEX_ENV_ALLOWLIST.has(key) || key.startsWith('LC_'))
      out[key] = value
  }
  return out
}

function parseCodexUsage(payload: Record<string, unknown>): Usage | undefined {
  const raw = isPlainObject(payload.usage) ? payload.usage : null
  if (!raw)
    return undefined
  const input = isNonNegativeInt(raw.input_tokens)
    ? raw.input_tokens
    : isNonNegativeInt(raw.prompt_tokens)
      ? raw.prompt_tokens
      : isNonNegativeInt(raw.inputTokens)
        ? raw.inputTokens
        : null
  const output = isNonNegativeInt(raw.output_tokens)
    ? raw.output_tokens
    : isNonNegativeInt(raw.completion_tokens)
      ? raw.completion_tokens
      : isNonNegativeInt(raw.outputTokens)
        ? raw.outputTokens
        : null
  if (input === null || output === null)
    return undefined
  const cached = isNonNegativeInt(raw.cached_input_tokens)
    ? raw.cached_input_tokens
    : isNonNegativeInt(raw.cachedInputTokens)
      ? raw.cachedInputTokens
      : 0
  const cost = typeof payload.total_cost_usd === 'number' && Number.isFinite(payload.total_cost_usd) && payload.total_cost_usd >= 0
    ? payload.total_cost_usd
    : typeof raw.cost_usd === 'number' && Number.isFinite(raw.cost_usd) && raw.cost_usd >= 0
      ? raw.cost_usd
      : null
  return {
    inputTokens: input,
    outputTokens: output,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    costUsd: cost,
  }
}

function classifyCodexFailure(diagnostic: string, usage?: Usage): Result<never, TaskFailure> {
  const withUsage = usage ? { usage } : {}
  if (/invalid.?api.?key|authentication|unauthorized|not logged in|login required|please (?:run.*login|log in)|oauth.*expired|token.*expired|\b401\b|\b403\b/i.test(diagnostic))
    return err({ _tag: 'Authorization', message: 'Codex authentication failed. Run codex login, then retry.', ...withUsage })
  if (/rate.?limit|usage.?limit|quota|too many requests|(?:hit|reached|exceeded).{0,60}(?:limit|budget)|credit balance|\b429\b/i.test(diagnostic))
    return err({ _tag: 'Capacity', message: 'Codex reached its usage limit. Retry after capacity returns.', ...withUsage })
  if (/connection|network|timed? ?out|overloaded|temporar|\b50[0234]\b|\b529\b|econn|enotfound|fetch failed/i.test(diagnostic))
    return err({ _tag: 'Transient', message: 'Codex could not complete the request. Retry the run.', ...withUsage })
  if (/unknown (?:option|flag|model)|invalid (?:option|flag|model|argument)|unrecognized option|unexpected argument|model.*(?:unavailable|not found|not exist)/i.test(diagnostic))
    return err({ _tag: 'Configuration', message: 'Codex rejected its configuration. Check the CLI version and model.', ...withUsage })
  return err({ _tag: 'Permanent', message: diagnostic.trim() || 'Codex failed to complete the turn.', ...withUsage })
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals, fallbackToChild = true): void {
  if (!child.pid) {
    if (fallbackToChild && typeof child.kill === 'function')
      child.kill(signal)
    return
  }
  if (process.platform === 'win32') {
    if (fallbackToChild)
      child.kill(signal)
    return
  }
  try {
    process.kill(-child.pid, signal)
  }
  catch (error) {
    // Process group may already have exited or not be detached in mocked spawns.
    if (fallbackToChild && error instanceof Error && (error as NodeJS.ErrnoException).code === 'ESRCH' && typeof child.kill === 'function')
      child.kill(signal)
  }
}

function buildCombinedPrompt(systemPrompt: string, userPrompt: string): string {
  const sys = systemPrompt.trim()
  if (!sys)
    return userPrompt
  return `SYSTEM:\n${sys}\n\nUSER:\n${userPrompt}`
}

function describeCodexItem(item: Record<string, unknown>): { stream: 'thought' | 'tool' | 'text', summary: string } | null {
  const itemType = typeof item.type === 'string' ? item.type : ''
  if (itemType === 'reasoning') {
    const text = typeof item.text === 'string' ? item.text : typeof item.summary === 'string' ? item.summary : ''
    return text.trim() ? { stream: 'thought', summary: truncateSummary(text) } : null
  }
  if (itemType === 'command_execution') {
    const command = typeof item.command === 'string' && item.command.trim() ? item.command.trim() : 'command_execution'
    return { stream: 'tool', summary: truncateSummary(`bash: ${command}`) }
  }
  if (itemType === 'mcp_tool_call' || itemType === 'tool_call') {
    const tool = typeof item.tool === 'string' ? item.tool : typeof item.name === 'string' ? item.name : itemType
    const server = typeof item.server === 'string' && item.server.trim() ? `${item.server}:` : ''
    return { stream: 'tool', summary: truncateSummary(`${server}${tool}`) }
  }
  if (itemType === 'file_change') {
    const changes = Array.isArray(item.changes)
      ? item.changes.map(c => isPlainObject(c) && typeof c.path === 'string' ? c.path : '').filter(Boolean)
      : []
    const summary = changes.length > 0 ? `file_change: ${changes.join(', ')}` : 'file_change'
    return { stream: 'tool', summary: truncateSummary(summary) }
  }
  if (itemType === 'agent_message') {
    const text = typeof item.text === 'string' ? item.text : ''
    return text.trim() ? { stream: 'text', summary: truncateSummary(text) } : null
  }
  return null
}

export function createCodexDriver(options: CodexDriverOptions = {}): AgentDriver {
  const binary = options.binary ?? 'codex'
  const baseEnv = options.env ?? process.env
  const spawnProcess = options.spawn ?? spawn

  const executeTurn = async (
    ctx: DriverRunContext,
    prompt: string,
    resumeSessionId?: string,
  ): Promise<Result<DriverTurnResult, TaskFailure>> => {
    if (ctx.signal.aborted)
      return err({ _tag: 'Permanent', message: 'Codex turn was cancelled before starting.' })

    const model = ctx.model ?? ctx.job.model
    const sandboxMode = ctx.trustTier === 'trusted' ? 'workspace-write' : 'read-only'

    const args: string[] = resumeSessionId !== undefined && resumeSessionId.trim().length > 0
      ? ['exec', 'resume', resumeSessionId.trim(), '--json']
      : ['exec', '-s', sandboxMode, '--ephemeral', '--json', '--skip-git-repo-check', '-C', ctx.sandbox.workspaceDir]

    if (model && model.trim().length > 0)
      args.push('--model', model.trim())

    if (ctx.trustTier === 'trusted' && Object.keys(ctx.sandbox.mcps).length > 0)
      args.push('-c', `mcp_servers=${JSON.stringify(ctx.sandbox.mcps)}`)

    args.push('-')

    const env = sanitizeCodexEnv(baseEnv)
    const wrapped = ctx.sandbox.wrapCommand
      ? ctx.sandbox.wrapCommand(binary, args, env)
      : { command: binary, args, env }

    let sessionId: string | undefined = resumeSessionId
    let turnMessage: string | undefined
    let lastAgentMessage: string | undefined
    let usage: Usage | undefined
    let isError = false
    const errorLines: string[] = []

    const handleJsonlLine = (rawLine: string): void => {
      const trimmed = rawLine.trim()
      if (!trimmed)
        return
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed) as unknown
      }
      catch {
        // Ignore non-JSON diagnostic lines on stdout.
        return
      }
      if (!isPlainObject(parsed))
        return

      if (parsed.type === 'thread.started') {
        const tid = typeof parsed.thread_id === 'string'
          ? parsed.thread_id
          : typeof parsed.session_id === 'string'
            ? parsed.session_id
            : undefined
        if (tid && tid.trim().length > 0)
          sessionId = tid.trim()
        return
      }

      if ((parsed.type === 'item.started' || parsed.type === 'item.completed') && isPlainObject(parsed.item)) {
        const item = parsed.item
        const described = describeCodexItem(item)
        if (described)
          ctx.onEvent({ type: 'agent.log', stream: described.stream, summary: described.summary })
        if (parsed.type === 'item.completed' && item.type === 'agent_message' && typeof item.text === 'string')
          lastAgentMessage = item.text
        return
      }

      if (parsed.type === 'turn.completed') {
        const parsedUsage = parseCodexUsage(parsed)
        if (parsedUsage)
          usage = parsedUsage
        const finalCandidate = typeof parsed.message === 'string'
          ? parsed.message
          : typeof parsed.result === 'string'
            ? parsed.result
            : typeof parsed.response === 'string'
              ? parsed.response
              : undefined
        if (finalCandidate !== undefined && finalCandidate.trim().length > 0)
          turnMessage = finalCandidate
        return
      }

      if (parsed.type === 'turn.failed' || parsed.type === 'error') {
        isError = true
        if (typeof parsed.message === 'string' && parsed.message.trim().length > 0)
          errorLines.push(parsed.message.trim())
        else if (isPlainObject(parsed.error) && typeof parsed.error.message === 'string' && parsed.error.message.trim().length > 0)
          errorLines.push(parsed.error.message.trim())
        else if (typeof parsed.error === 'string' && parsed.error.trim().length > 0)
          errorLines.push(parsed.error.trim())
      }
    }

    type StreamOutcome
      = | { _tag: 'Completed', exitCode: number | null, stderr: string }
        | { _tag: 'Stopped', reason: 'cancelled' | 'timeout' }
        | { _tag: 'Unavailable', message: string }

    const outcome = await new Promise<StreamOutcome>((resolveOutcome) => {
      let child: ChildProcess
      try {
        child = spawnProcess(wrapped.command, wrapped.args, {
          cwd: ctx.sandbox.workspaceDir,
          env: wrapped.env,
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      }
      catch {
        resolveOutcome({ _tag: 'Unavailable', message: `Cannot start Codex binary "${wrapped.command}".` })
        return
      }

      if (typeof child.pid === 'number')
        ctx.onProcess?.(child.pid)

      const decoder = new TextDecoder('utf-8')
      let lineBuffer = ''
      let stderrText = ''
      let stopped: 'cancelled' | 'timeout' | null = null
      let settled = false
      let killTimer: ReturnType<typeof setTimeout> | undefined
      let finishTimer: ReturnType<typeof setTimeout> | undefined

      const settle = (result: StreamOutcome): void => {
        if (settled)
          return
        settled = true
        clearTimeout(timeoutTimer)
        clearTimeout(killTimer)
        clearTimeout(finishTimer)
        ctx.signal.removeEventListener('abort', onAbort)
        resolveOutcome(result)
      }

      const stop = (reason: 'cancelled' | 'timeout'): void => {
        if (stopped || settled)
          return
        stopped = reason
        killProcessGroup(child, 'SIGTERM')
        killTimer = setTimeout(killProcessGroup, 100, child, 'SIGKILL')
        killTimer.unref()
        finishTimer = setTimeout(() => {
          killProcessGroup(child, 'SIGKILL')
          settle({ _tag: 'Stopped', reason })
        }, 1500)
        finishTimer.unref()
      }

      const onAbort = (): void => stop('cancelled')
      const timeoutMs = Math.max(1, ctx.job.limits.timeoutSec) * 1000
      const timeoutTimer = setTimeout(stop, timeoutMs, 'timeout')
      timeoutTimer.unref()
      ctx.signal.addEventListener('abort', onAbort, { once: true })

      child.stdout?.on('data', (chunk: Buffer | string) => {
        if (stopped)
          return
        const decoded = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
        lineBuffer += decoded
        const lines = lineBuffer.split('\n')
        lineBuffer = lines.pop() ?? ''
        for (const line of lines)
          handleJsonlLine(line)
      })

      child.stderr?.on('data', (chunk: Buffer | string) => {
        if (stderrText.length >= MAX_STDERR_BYTES)
          return
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        stderrText += text.slice(0, MAX_STDERR_BYTES - stderrText.length)
      })

      child.stdin?.on('error', () => {
        // Child may exit before consuming stdin.
      })

      child.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'EACCES')
          settle({ _tag: 'Unavailable', message: `Cannot start Codex binary "${wrapped.command}".` })
        else
          settle({ _tag: 'Completed', exitCode: 1, stderr: error.message })
      })

      child.once('close', (exitCode) => {
        if (settled)
          return
        lineBuffer += decoder.decode()
        if (lineBuffer.trim().length > 0)
          handleJsonlLine(lineBuffer)
        if (stopped) {
          killProcessGroup(child, 'SIGKILL', false)
          settle({ _tag: 'Stopped', reason: stopped })
        }
        else {
          settle({ _tag: 'Completed', exitCode, stderr: stderrText })
        }
      })

      if (ctx.signal.aborted)
        stop('cancelled')
      else
        child.stdin?.end(prompt)
    })

    if (outcome._tag === 'Unavailable')
      return err({ _tag: 'Configuration', message: outcome.message })
    if (outcome._tag === 'Stopped') {
      return outcome.reason === 'timeout'
        ? err({ _tag: 'Transient', message: 'Codex turn timed out.' })
        : err({ _tag: 'Permanent', message: 'Codex turn was cancelled.' })
    }

    if (outcome.exitCode !== 0 || isError) {
      const diagnostic = [...errorLines, outcome.stderr].filter(Boolean).join('\n')
      return classifyCodexFailure(diagnostic, usage)
    }

    const finalText = (turnMessage ?? lastAgentMessage ?? '').trim()
    const proposals = extractProposalsFromText(finalText, ctx.job.allowedOutputs)

    return ok({
      ...(sessionId !== undefined ? { sessionId } : {}),
      proposals,
      finalText,
      ...(usage !== undefined ? { usage } : {}),
    })
  }

  return {
    id: 'codex',
    probe(signal?: AbortSignal): Promise<DaemonDriverStatus> {
      if (signal?.aborted)
        return Promise.resolve({ kind: 'codex', id: 'codex', ready: false, detail: 'Probe cancelled.' })

      const env = sanitizeCodexEnv(baseEnv)
      return new Promise<DaemonDriverStatus>((resolveStatus) => {
        let child: ChildProcess
        try {
          child = spawnProcess(binary, ['login', 'status'], {
            env,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        }
        catch {
          resolveStatus({ kind: 'codex', id: 'codex', ready: false, detail: 'Codex CLI not found in PATH.' })
          return
        }

        let stdout = ''
        let stderr = ''
        let settled = false

        const settle = (status: DaemonDriverStatus): void => {
          if (settled)
            return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          resolveStatus(status)
        }

        const onAbort = (): void => {
          killProcessGroup(child, 'SIGKILL')
          settle({ kind: 'codex', id: 'codex', ready: false, detail: 'Probe cancelled.' })
        }

        const timer = setTimeout(() => {
          killProcessGroup(child, 'SIGKILL')
          settle({ kind: 'codex', id: 'codex', ready: false, detail: 'Codex login status timed out.' })
        }, PROBE_TIMEOUT_MS)
        timer.unref()
        signal?.addEventListener('abort', onAbort, { once: true })

        child.stdout?.on('data', (chunk: Buffer | string) => {
          stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        })
        child.stderr?.on('data', (chunk: Buffer | string) => {
          stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        })
        child.on('error', (error: NodeJS.ErrnoException) => {
          const detail = error.code === 'ENOENT' || error.code === 'EACCES'
            ? 'Codex CLI not found in PATH.'
            : `Codex probe failed: ${error.message}`
          settle({ kind: 'codex', id: 'codex', ready: false, detail })
        })
        child.on('close', (exitCode) => {
          if (exitCode === 0) {
            settle({ kind: 'codex', id: 'codex', ready: true, detail: stdout.trim().slice(0, 256) || 'Authenticated.' })
          }
          else {
            const detail = (stderr.trim() || stdout.trim() || 'Codex is not authenticated. Run codex login.').slice(0, 256)
            settle({ kind: 'codex', id: 'codex', ready: false, detail })
          }
        })
      })
    },
    run(ctx: DriverRunContext): Promise<Result<DriverTurnResult, TaskFailure>> {
      return executeTurn(ctx, buildCombinedPrompt(ctx.systemPrompt, ctx.userPrompt))
    },
    resume(
      ctx: DriverRunContext,
      sessionId: string,
      feedback: VerifyFeedback,
    ): Promise<Result<DriverTurnResult, TaskFailure>> {
      return executeTurn(ctx, formatVerifyFeedbackPrompt(feedback), sessionId)
    },
  }
}
