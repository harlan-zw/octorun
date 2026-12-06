import type { ChildProcess } from 'node:child_process'
import type { DaemonDriverStatus } from '../protocol.ts'
import type { Result, TaskFailure, Usage } from '../types.ts'
import type { AgentDriver, DriverRunContext, DriverTurnResult, VerifyFeedback } from './types.ts'
import { spawn } from 'node:child_process'
import { claudeEnvironment } from '../claude-environment.ts'
import { checkClaudeAuthentication } from '../claude-readiness.ts'
import { err, isPlainObject, ok } from '../types.ts'
import { extractProposalsFromText, formatVerifyFeedbackPrompt } from './proposals.ts'

export interface ClaudeDriverOptions {
  binary?: string
  env?: NodeJS.ProcessEnv
  spawn?: typeof spawn
  checkAuth?: typeof checkClaudeAuthentication
}

const MAX_LOG_SUMMARY_CHARS = 2000
const MAX_STDERR_BYTES = 65_536

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function truncateSummary(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length <= MAX_LOG_SUMMARY_CHARS)
    return trimmed
  return `${trimmed.slice(0, MAX_LOG_SUMMARY_CHARS - 3)}...`
}

function toStringEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined)
      out[key] = value
  }
  return out
}

function formatGuardCommand(guardScriptPath: string): string {
  return /[\s"'`$\\]/.test(guardScriptPath)
    ? `node ${JSON.stringify(guardScriptPath)}`
    : `node ${guardScriptPath}`
}

function buildGuardSettingsJson(guardScriptPath: string): string {
  return JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          matcher: 'Read|Grep|Glob|Edit|Write',
          hooks: [
            {
              type: 'command',
              command: formatGuardCommand(guardScriptPath),
            },
          ],
        },
      ],
    },
  })
}

function resolveMcpConfigArg(ctx: DriverRunContext): string {
  if (ctx.trustTier !== 'trusted')
    return '{"mcpServers":{}}'
  if (ctx.sandbox.mcpConfigPath && ctx.sandbox.mcpConfigPath.trim().length > 0)
    return ctx.sandbox.mcpConfigPath
  if (Object.keys(ctx.sandbox.mcps).length > 0)
    return JSON.stringify({ mcpServers: ctx.sandbox.mcps })
  return '{"mcpServers":{}}'
}

function formatToolSummary(name: string, input: unknown): string {
  if (!isPlainObject(input))
    return name
  const pathCandidate = input.file_path ?? input.path ?? input.pattern ?? input.command
  if (typeof pathCandidate === 'string' && pathCandidate.trim().length > 0)
    return truncateSummary(`${name}: ${pathCandidate.trim()}`)
  return name
}

function parseClaudeUsage(payload: Record<string, unknown>): Usage | undefined {
  const raw = isPlainObject(payload.usage) ? payload.usage : null
  if (!raw)
    return undefined
  const input = isNonNegativeInt(raw.input_tokens) ? raw.input_tokens : null
  const output = isNonNegativeInt(raw.output_tokens) ? raw.output_tokens : null
  if (input === null || output === null)
    return undefined
  const created = isNonNegativeInt(raw.cache_creation_input_tokens) ? raw.cache_creation_input_tokens : 0
  const cached = isNonNegativeInt(raw.cache_read_input_tokens) ? raw.cache_read_input_tokens : 0
  const cost = typeof payload.total_cost_usd === 'number' && Number.isFinite(payload.total_cost_usd) && payload.total_cost_usd >= 0
    ? payload.total_cost_usd
    : null
  return {
    inputTokens: input + created + cached,
    outputTokens: output,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    costUsd: cost,
  }
}

function classifyClaudeFailure(diagnostic: string, usage?: Usage): Result<never, TaskFailure> {
  const withUsage = usage ? { usage } : {}
  if (/invalid.?api.?key|authentication|unauthorized|not logged in|login required|please (?:run.*login|log in)|oauth.*expired|\b401\b|\b403\b/i.test(diagnostic))
    return err({ _tag: 'Authorization', message: 'Claude authentication failed. Run claude auth login, then retry.', ...withUsage })
  if (/rate.?limit|usage.?limit|quota|too many requests|(?:hit|reached|exceeded).{0,60}(?:limit|budget)|credit balance|usage credits required|\b429\b/i.test(diagnostic))
    return err({ _tag: 'Capacity', message: 'Claude reached its usage limit. Retry after capacity returns.', ...withUsage })
  if (/connection|network|timed? ?out|overloaded|temporar|\b50[0234]\b|\b529\b|econn|enotfound|fetch failed/i.test(diagnostic))
    return err({ _tag: 'Transient', message: 'Claude could not complete the request. Retry the run.', ...withUsage })
  if (/unknown (?:option|flag|model)|invalid (?:option|flag|model|argument)|unrecognized option|model.*(?:unavailable|not found|not exist)|unsupported.*(?:flag|option)/i.test(diagnostic))
    return err({ _tag: 'Configuration', message: 'Claude rejected its configuration. Check the CLI version and model.', ...withUsage })
  return err({ _tag: 'Permanent', message: diagnostic.trim() || 'Claude failed to complete the turn.', ...withUsage })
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

export function createClaudeDriver(options: ClaudeDriverOptions = {}): AgentDriver {
  const binary = options.binary ?? 'claude'
  const baseEnv = options.env ?? process.env
  const spawnProcess = options.spawn ?? spawn
  const checkAuth = options.checkAuth ?? checkClaudeAuthentication

  const executeTurn = async (
    ctx: DriverRunContext,
    prompt: string,
    resumeSessionId?: string,
  ): Promise<Result<DriverTurnResult, TaskFailure>> => {
    if (ctx.signal.aborted)
      return err({ _tag: 'Permanent', message: 'Claude turn was cancelled before starting.' })

    const model = ctx.model ?? ctx.job.model
    const tools = ctx.trustTier === 'trusted'
      ? 'Read,Grep,Glob,Edit,Write,Bash'
      : 'Read,Grep,Glob'
    const disallowedTools = ctx.trustTier === 'trusted'
      ? 'WebFetch,WebSearch'
      : 'Bash,Edit,Write,WebFetch,WebSearch'

    const args: string[] = [
      '--print',
      '--output-format',
      'stream-json',
      '--verbose',
      '--strict-mcp-config',
      '--mcp-config',
      resolveMcpConfigArg(ctx),
      '--disable-slash-commands',
      '--setting-sources',
      '',
      '--tools',
      tools,
      '--disallowedTools',
      disallowedTools,
    ]

    if (model && model.trim().length > 0)
      args.push('--model', model.trim())
    if (ctx.job.limits.maxTurns !== undefined)
      args.push('--max-turns', String(ctx.job.limits.maxTurns))
    if (resumeSessionId !== undefined && resumeSessionId.trim().length > 0)
      args.push('--resume', resumeSessionId.trim())
    if (ctx.sandbox.guardScriptPath && ctx.sandbox.guardScriptPath.trim().length > 0)
      args.push('--settings', buildGuardSettingsJson(ctx.sandbox.guardScriptPath.trim()))
    if (!resumeSessionId && ctx.systemPrompt.trim().length > 0)
      args.push('--append-system-prompt', ctx.systemPrompt)

    const env: Record<string, string> = {
      ...toStringEnv(claudeEnvironment(baseEnv)),
      CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    }

    const wrapped = ctx.sandbox.wrapCommand
      ? ctx.sandbox.wrapCommand(binary, args, env)
      : { command: binary, args, env }

    let sessionId: string | undefined = resumeSessionId
    let resultText: string | undefined
    let usage: Usage | undefined
    let isError = false
    const assistantTextParts: string[] = []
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

      if (typeof parsed.session_id === 'string' && parsed.session_id.trim().length > 0)
        sessionId = parsed.session_id.trim()

      if (parsed.type === 'assistant' && isPlainObject(parsed.message) && Array.isArray(parsed.message.content)) {
        for (const block of parsed.message.content) {
          if (!isPlainObject(block) || typeof block.type !== 'string')
            continue
          if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim().length > 0) {
            ctx.onEvent({ type: 'agent.log', stream: 'thought', summary: truncateSummary(block.thinking) })
          }
          else if (block.type === 'tool_use' && typeof block.name === 'string' && block.name.trim().length > 0) {
            ctx.onEvent({ type: 'agent.log', stream: 'tool', summary: formatToolSummary(block.name.trim(), block.input) })
          }
          else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
            assistantTextParts.push(block.text)
            ctx.onEvent({ type: 'agent.log', stream: 'text', summary: truncateSummary(block.text) })
          }
        }
        return
      }

      if (parsed.type === 'content_block_delta' && isPlainObject(parsed.delta)) {
        if (parsed.delta.type === 'thinking_delta' && typeof parsed.delta.thinking === 'string' && parsed.delta.thinking.trim().length > 0)
          ctx.onEvent({ type: 'agent.log', stream: 'thought', summary: truncateSummary(parsed.delta.thinking) })
        else if (parsed.delta.type === 'text_delta' && typeof parsed.delta.text === 'string' && parsed.delta.text.trim().length > 0)
          ctx.onEvent({ type: 'agent.log', stream: 'text', summary: truncateSummary(parsed.delta.text) })
        return
      }

      if (parsed.type === 'result') {
        const parsedUsage = parseClaudeUsage(parsed)
        if (parsedUsage)
          usage = parsedUsage
        if (typeof parsed.result === 'string')
          resultText = parsed.result
        if (parsed.is_error === true)
          isError = true
        if (Array.isArray(parsed.errors)) {
          for (const item of parsed.errors) {
            if (typeof item === 'string' && item.trim().length > 0)
              errorLines.push(item.trim())
          }
        }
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
        resolveOutcome({ _tag: 'Unavailable', message: `Cannot start Claude binary "${wrapped.command}".` })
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
          settle({ _tag: 'Unavailable', message: `Cannot start Claude binary "${wrapped.command}".` })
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
        ? err({ _tag: 'Transient', message: 'Claude turn timed out.' })
        : err({ _tag: 'Permanent', message: 'Claude turn was cancelled.' })
    }

    if (outcome.exitCode !== 0 || isError) {
      const diagnostic = [resultText ?? '', ...errorLines, outcome.stderr].filter(Boolean).join('\n')
      return classifyClaudeFailure(diagnostic, usage)
    }

    const finalText = (resultText ?? assistantTextParts.join('\n')).trim()
    const proposals = extractProposalsFromText(finalText, ctx.job.allowedOutputs)

    return ok({
      ...(sessionId !== undefined ? { sessionId } : {}),
      proposals,
      finalText,
      ...(usage !== undefined ? { usage } : {}),
    })
  }

  return {
    id: 'claude',
    async probe(signal?: AbortSignal): Promise<DaemonDriverStatus> {
      if (signal?.aborted)
        return { kind: 'claude', id: 'claude', ready: false, detail: 'Probe cancelled.' }
      const auth = await checkAuth({ command: binary, env: baseEnv })
      if (auth._tag === 'Ok')
        return { kind: 'claude', id: 'claude', ready: true, detail: 'Authenticated.' }
      return { kind: 'claude', id: 'claude', ready: false, detail: auth.error.message }
    },
    run(ctx: DriverRunContext): Promise<Result<DriverTurnResult, TaskFailure>> {
      return executeTurn(ctx, ctx.userPrompt)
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
