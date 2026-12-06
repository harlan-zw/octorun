import type { ChildProcess } from 'node:child_process'
import type { McpServerConfig } from '../profile.ts'
import type { DaemonDriverStatus } from '../protocol.ts'
import type { Result, TaskFailure, Usage } from '../types.ts'
import type { AgentDriver, DriverRunContext, DriverTurnResult, VerifyFeedback } from './types.ts'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { err, isPlainObject, ok } from '../types.ts'
import { extractProposalsFromText, formatVerifyFeedbackPrompt } from './proposals.ts'

export interface OpenCodeDriverOptions {
  binary?: string
  env?: NodeJS.ProcessEnv
  spawn?: typeof spawn
}

const MAX_LOG_SUMMARY_CHARS = 2000
const MAX_STDERR_BYTES = 65_536
const PROBE_TIMEOUT_MS = 10_000

const OPENCODE_ENV_ALLOWLIST = new Set([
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
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_HOME',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'OPENROUTER_API_KEY',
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

function sanitizeOpenCodeEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined)
      continue
    if (OPENCODE_ENV_ALLOWLIST.has(key) || key.startsWith('LC_'))
      out[key] = value
  }
  return out
}

function mapOpenCodeMcps(mcps: Record<string, McpServerConfig>): Record<string, unknown> {
  const mapped: Record<string, unknown> = {}
  for (const [name, cfg] of Object.entries(mcps)) {
    if (cfg.url) {
      mapped[name] = {
        type: 'remote',
        url: cfg.url,
        enabled: true,
      }
    }
    else if (cfg.command) {
      mapped[name] = {
        type: 'local',
        command: [cfg.command, ...(cfg.args ?? [])],
        ...(cfg.env ? { environment: cfg.env } : {}),
        enabled: true,
      }
    }
  }
  return mapped
}

function buildOpenCodeConfigContent(ctx: DriverRunContext): string {
  const trusted = ctx.trustTier === 'trusted'
  const config = {
    instructions: [join(ctx.sandbox.agentConfigDir, '*.md')],
    skills: [join(ctx.sandbox.agentConfigDir, 'skills')],
    mcp: trusted ? mapOpenCodeMcps(ctx.sandbox.mcps) : {},
    permission: trusted
      ? { edit: 'allow', bash: 'allow', webfetch: 'deny' }
      : { edit: 'deny', bash: 'deny', webfetch: 'deny' },
  }
  return JSON.stringify(config)
}

function parseStepUsage(payload: Record<string, unknown>): Usage | undefined {
  const part = isPlainObject(payload.part) ? payload.part : null
  const tokens = part && isPlainObject(part.tokens)
    ? part.tokens
    : isPlainObject(payload.tokens)
      ? payload.tokens
      : isPlainObject(payload.usage)
        ? payload.usage
        : null
  if (!tokens)
    return undefined

  const input = isNonNegativeInt(tokens.input)
    ? tokens.input
    : isNonNegativeInt(tokens.input_tokens)
      ? tokens.input_tokens
      : isNonNegativeInt(tokens.inputTokens)
        ? tokens.inputTokens
        : null
  const output = isNonNegativeInt(tokens.output)
    ? tokens.output
    : isNonNegativeInt(tokens.output_tokens)
      ? tokens.output_tokens
      : isNonNegativeInt(tokens.outputTokens)
        ? tokens.outputTokens
        : null
  if (input === null || output === null)
    return undefined

  const cacheObj = isPlainObject(tokens.cache) ? tokens.cache : null
  const cached = cacheObj && isNonNegativeInt(cacheObj.read)
    ? cacheObj.read
    : isNonNegativeInt(tokens.cached_input_tokens)
      ? tokens.cached_input_tokens
      : isNonNegativeInt(tokens.cachedInputTokens)
        ? tokens.cachedInputTokens
        : 0

  const costCandidate = part && typeof part.cost === 'number'
    ? part.cost
    : typeof payload.cost === 'number'
      ? payload.cost
      : typeof payload.total_cost_usd === 'number'
        ? payload.total_cost_usd
        : null
  const costUsd = costCandidate !== null && Number.isFinite(costCandidate) && costCandidate >= 0
    ? costCandidate
    : null

  return {
    inputTokens: input,
    outputTokens: output,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    costUsd,
  }
}

function mergeUsage(prev: Usage | undefined, next: Usage): Usage {
  if (!prev)
    return next
  const cached = (prev.cachedInputTokens ?? 0) + (next.cachedInputTokens ?? 0)
  const costUsd = prev.costUsd !== null || next.costUsd !== null
    ? (prev.costUsd ?? 0) + (next.costUsd ?? 0)
    : null
  return {
    inputTokens: prev.inputTokens + next.inputTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    costUsd,
  }
}

function classifyOpenCodeFailure(diagnostic: string, usage?: Usage): Result<never, TaskFailure> {
  const withUsage = usage ? { usage } : {}
  if (/invalid.?api.?key|authentication|unauthorized|not logged in|login required|oauth.*expired|token.*expired|\b401\b|\b403\b/i.test(diagnostic))
    return err({ _tag: 'Authorization', message: 'OpenCode authentication failed. Run opencode auth login, then retry.', ...withUsage })
  if (/rate.?limit|usage.?limit|quota|too many requests|credit balance|\b429\b/i.test(diagnostic))
    return err({ _tag: 'Capacity', message: 'OpenCode reached its usage limit. Retry after capacity returns.', ...withUsage })
  if (/connection|network|timed? ?out|overloaded|temporar|\b50[0234]\b|\b529\b|econn|enotfound|fetch failed/i.test(diagnostic))
    return err({ _tag: 'Transient', message: 'OpenCode could not complete the request. Retry the run.', ...withUsage })
  if (/unknown (?:option|flag|model)|invalid (?:option|flag|model|argument)|unrecognized option|model.*(?:unavailable|not found|not exist)/i.test(diagnostic))
    return err({ _tag: 'Configuration', message: 'OpenCode rejected its configuration. Check the CLI version and model.', ...withUsage })
  return err({ _tag: 'Permanent', message: diagnostic.trim() || 'OpenCode failed to complete the turn.', ...withUsage })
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

function extractOpenCodeToolSummary(payload: Record<string, unknown>): string {
  const part = isPlainObject(payload.part) ? payload.part : payload
  const toolName = typeof part.tool === 'string' && part.tool.trim().length > 0
    ? part.tool.trim()
    : typeof payload.tool === 'string' && payload.tool.trim().length > 0
      ? payload.tool.trim()
      : 'tool_use'
  const state = isPlainObject(part.state) ? part.state : null
  const title = state && typeof state.title === 'string' && state.title.trim().length > 0
    ? state.title.trim()
    : undefined
  if (title)
    return truncateSummary(`${toolName}: ${title}`)
  const input = state && isPlainObject(state.input)
    ? state.input
    : isPlainObject(payload.input)
      ? payload.input
      : null
  const hint = input ? (input.filePath ?? input.file_path ?? input.path ?? input.command ?? input.pattern) : undefined
  if (typeof hint === 'string' && hint.trim().length > 0)
    return truncateSummary(`${toolName}: ${hint.trim()}`)
  return toolName
}

export function createOpenCodeDriver(options: OpenCodeDriverOptions = {}): AgentDriver {
  const binary = options.binary ?? 'opencode'
  const baseEnv = options.env ?? process.env
  const spawnProcess = options.spawn ?? spawn

  const executeTurn = async (
    ctx: DriverRunContext,
    prompt: string,
    resumeSessionId?: string,
  ): Promise<Result<DriverTurnResult, TaskFailure>> => {
    if (ctx.signal.aborted)
      return err({ _tag: 'Permanent', message: 'OpenCode turn was cancelled before starting.' })

    const model = ctx.model ?? ctx.job.model
    const args: string[] = ['run', '--format', 'json']
    if (resumeSessionId !== undefined && resumeSessionId.trim().length > 0)
      args.push('--session', resumeSessionId.trim())
    if (model && model.trim().length > 0)
      args.push('--model', model.trim())

    const env: Record<string, string> = {
      ...sanitizeOpenCodeEnv(baseEnv),
      OPENCODE_FILEWATCHER_DISABLE: 'true',
      OPENCODE_CONFIG_CONTENT: buildOpenCodeConfigContent(ctx),
    }

    const wrapped = ctx.sandbox.wrapCommand
      ? ctx.sandbox.wrapCommand(binary, args, env)
      : { command: binary, args, env }

    let sessionId: string | undefined = resumeSessionId
    let usage: Usage | undefined
    let isError = false
    const textChunks: string[] = []
    const errorLines: string[] = []

    const handleNdjsonLine = (rawLine: string): void => {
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

      const sid = typeof parsed.sessionID === 'string'
        ? parsed.sessionID
        : typeof parsed.session_id === 'string'
          ? parsed.session_id
          : typeof parsed.sessionId === 'string'
            ? parsed.sessionId
            : undefined
      if (sid && sid.trim().length > 0)
        sessionId = sid.trim()

      const part = isPlainObject(parsed.part) ? parsed.part : null

      if (parsed.type === 'reasoning') {
        const text = part && typeof part.text === 'string'
          ? part.text
          : typeof parsed.text === 'string'
            ? parsed.text
            : ''
        if (text.trim().length > 0)
          ctx.onEvent({ type: 'agent.log', stream: 'thought', summary: truncateSummary(text) })
        return
      }

      if (parsed.type === 'tool_use') {
        ctx.onEvent({ type: 'agent.log', stream: 'tool', summary: extractOpenCodeToolSummary(parsed) })
        return
      }

      if (parsed.type === 'text') {
        const text = part && typeof part.text === 'string'
          ? part.text
          : typeof parsed.text === 'string'
            ? parsed.text
            : ''
        if (text.trim().length > 0) {
          textChunks.push(text)
          ctx.onEvent({ type: 'agent.log', stream: 'text', summary: truncateSummary(text) })
        }
        return
      }

      if (parsed.type === 'step_finish') {
        const stepUsage = parseStepUsage(parsed)
        if (stepUsage)
          usage = mergeUsage(usage, stepUsage)
        return
      }

      if (parsed.type === 'error') {
        isError = true
        const message = typeof parsed.message === 'string'
          ? parsed.message
          : typeof parsed.error === 'string'
            ? parsed.error
            : isPlainObject(parsed.error) && typeof parsed.error.message === 'string'
              ? parsed.error.message
              : isPlainObject(parsed.error) && isPlainObject(parsed.error.data) && typeof parsed.error.data.message === 'string'
                ? parsed.error.data.message
                : ''
        if (message.trim().length > 0)
          errorLines.push(message.trim())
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
        resolveOutcome({ _tag: 'Unavailable', message: `Cannot start OpenCode binary "${wrapped.command}".` })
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
          handleNdjsonLine(line)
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
          settle({ _tag: 'Unavailable', message: `Cannot start OpenCode binary "${wrapped.command}".` })
        else
          settle({ _tag: 'Completed', exitCode: 1, stderr: error.message })
      })

      child.once('close', (exitCode) => {
        if (settled)
          return
        lineBuffer += decoder.decode()
        if (lineBuffer.trim().length > 0)
          handleNdjsonLine(lineBuffer)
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
        ? err({ _tag: 'Transient', message: 'OpenCode turn timed out.' })
        : err({ _tag: 'Permanent', message: 'OpenCode turn was cancelled.' })
    }

    if (outcome.exitCode !== 0 || isError) {
      const diagnostic = [...errorLines, outcome.stderr].filter(Boolean).join('\n')
      return classifyOpenCodeFailure(diagnostic, usage)
    }

    const finalText = textChunks.join('\n').trim()
    const proposals = extractProposalsFromText(finalText, ctx.job.allowedOutputs)

    return ok({
      ...(sessionId !== undefined ? { sessionId } : {}),
      proposals,
      finalText,
      ...(usage !== undefined ? { usage } : {}),
    })
  }

  return {
    id: 'opencode',
    probe(signal?: AbortSignal): Promise<DaemonDriverStatus> {
      if (signal?.aborted)
        return Promise.resolve({ kind: 'opencode', id: 'opencode', ready: false, detail: 'Probe cancelled.' })

      const env = sanitizeOpenCodeEnv(baseEnv)
      return new Promise<DaemonDriverStatus>((resolveStatus) => {
        let child: ChildProcess
        try {
          child = spawnProcess(binary, ['--version'], {
            env,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        }
        catch {
          resolveStatus({ kind: 'opencode', id: 'opencode', ready: false, detail: 'OpenCode CLI not found in PATH.' })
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
          settle({ kind: 'opencode', id: 'opencode', ready: false, detail: 'Probe cancelled.' })
        }

        const timer = setTimeout(() => {
          killProcessGroup(child, 'SIGKILL')
          settle({ kind: 'opencode', id: 'opencode', ready: false, detail: 'OpenCode probe timed out.' })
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
            ? 'OpenCode CLI not found in PATH.'
            : `OpenCode probe failed: ${error.message}`
          settle({ kind: 'opencode', id: 'opencode', ready: false, detail })
        })
        child.on('close', (exitCode) => {
          if (exitCode === 0) {
            settle({ kind: 'opencode', id: 'opencode', ready: true, detail: stdout.trim().slice(0, 256) || 'Available.' })
          }
          else {
            const detail = (stderr.trim() || stdout.trim() || 'OpenCode CLI is not ready.').slice(0, 256)
            settle({ kind: 'opencode', id: 'opencode', ready: false, detail })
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
