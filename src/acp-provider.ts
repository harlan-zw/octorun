import type { ChildProcess } from 'node:child_process'
import type { AgentProvider, AgentRequest, AgentResponse, Result, Usage } from './types.ts'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { err, ok } from './types.ts'

export interface AcpProviderOptions {
  command: string
  args?: string[]
  model?: string
  cwd?: string
  timeoutMs?: number
  maxResponseBytes?: number
  maxInputBytes?: number
  /** When true, approve read-only tool permission requests. Write and shell requests stay denied unless readOnly is false. */
  allowTools?: boolean
  readOnly?: boolean
  env?: NodeJS.ProcessEnv
  spawnProcess?: (command: string, args: string[], options: { cwd: string, env: NodeJS.ProcessEnv, detached: boolean }) => ChildProcess
}

export interface AcpReadinessOptions {
  command: string
  args?: string[]
  cwd?: string
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  spawnProcess?: AcpProviderOptions['spawnProcess']
}

export interface AcpReadinessResult {
  ready: boolean
  agentName: string | null
  agentVersion: string | null
  protocolVersion: number | null
  message: string
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const positiveInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const ALLOWED_ENV_PREFIXES = ['XDG_', 'LC_', 'SSL_', 'NODE_EXTRA_CA_CERTS', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']
const ALLOWED_ENV_KEYS = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'SHELL', 'TMPDIR', 'TERM', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENCODE_CONFIG_DIR'])

export function sanitizeAcpEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined)
      continue
    if (ALLOWED_ENV_KEYS.has(key) || ALLOWED_ENV_PREFIXES.some(prefix => key.startsWith(prefix)))
      clean[key] = value
  }
  return clean
}

function killGroup(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null)
    return
  try {
    if (child.pid !== undefined)
      process.kill(-child.pid, 'SIGKILL')
    else
      child.kill('SIGKILL')
  }
  catch {
    // Process already exited before kill reached it.
  }
}

function formatPrompt(request: AgentRequest): string {
  const sections: string[] = []
  for (const message of request.messages) {
    const label = message.role === 'system' ? 'System instructions' : message.role === 'assistant' ? 'Previous assistant response' : 'Input'
    sections.push(`## ${label}\n\n${message.content}`)
  }
  return sections.join('\n\n')
}

function isReadOnlyPermission(params: Record<string, unknown>): boolean {
  const toolCall = isRecord(params.toolCall) ? params.toolCall : null
  const kind = typeof toolCall?.kind === 'string' ? toolCall.kind.toLowerCase() : ''
  const title = typeof toolCall?.title === 'string' ? toolCall.title.toLowerCase() : ''
  if (kind === 'read' || kind === 'search' || kind === 'think' || kind === 'fetch')
    return true
  if (kind === 'edit' || kind === 'delete' || kind === 'execute' || kind === 'move')
    return false
  return /^(?:read|list|search|grep|glob|find)\b/.test(title)
}

function pickPermissionOption(params: Record<string, unknown>, permit: boolean): Record<string, unknown> {
  const options = Array.isArray(params.options) ? params.options.filter(isRecord) : []
  if (permit) {
    const allowed = options.find(option => option.kind === 'allow_once' || option.kind === 'allow_always')
    if (allowed && typeof allowed.optionId === 'string')
      return { outcome: { outcome: 'selected', optionId: allowed.optionId } }
  }
  const rejected = options.find(option => option.kind === 'reject_once' || option.kind === 'reject_always')
  if (rejected && typeof rejected.optionId === 'string')
    return { outcome: { outcome: 'selected', optionId: rejected.optionId } }
  return { outcome: { outcome: 'cancelled' } }
}

function extractTextDelta(update: Record<string, unknown>): string {
  if (update.sessionUpdate !== 'agent_message_chunk' && update.sessionUpdate !== 'agent_message')
    return ''
  const content = update.content
  if (typeof content === 'string')
    return content
  if (isRecord(content) && content.type === 'text' && typeof content.text === 'string')
    return content.text
  return ''
}

function extractUsage(result: Record<string, unknown>): Usage {
  const raw = isRecord(result.usage) ? result.usage : isRecord(result._meta) && isRecord(result._meta.usage) ? result._meta.usage : null
  const inputTokens = positiveInt(raw?.inputTokens) ? raw.inputTokens : positiveInt(raw?.input_tokens) ? raw.input_tokens : 0
  const outputTokens = positiveInt(raw?.outputTokens) ? raw.outputTokens : positiveInt(raw?.output_tokens) ? raw.output_tokens : 0
  const costUsd = typeof raw?.costUsd === 'number' && Number.isFinite(raw.costUsd) && raw.costUsd >= 0
    ? raw.costUsd
    : typeof raw?.cost_usd === 'number' && Number.isFinite(raw.cost_usd) && raw.cost_usd >= 0
      ? raw.cost_usd
      : null
  return { inputTokens, outputTokens, costUsd }
}

/**
 * Checks that an ACP-compliant coding agent binary responds to JSON-RPC `initialize`
 * without starting a session or spending tokens.
 */
export async function checkAcpReadiness(options: AcpReadinessOptions): Promise<AcpReadinessResult> {
  const timeoutMs = options.timeoutMs ?? 10_000
  const cwd = options.cwd ?? process.cwd()
  const env = sanitizeAcpEnvironment(options.env)
  const args = options.args ?? []
  const launch = options.spawnProcess ?? ((command, spawnArgs, opts) => spawn(command, spawnArgs, { cwd: opts.cwd, env: opts.env, detached: opts.detached, stdio: ['pipe', 'pipe', 'pipe'] }))
  const child = launch(options.command, args, { cwd, env, detached: true })
  if (!child.stdin || !child.stdout) {
    killGroup(child)
    return { ready: false, agentName: null, agentVersion: null, protocolVersion: null, message: 'The ACP agent did not open standard I/O streams.' }
  }
  const lines = createInterface({ input: child.stdout })
  return new Promise<AcpReadinessResult>((resolve) => {
    let settled = false
    const finish = (result: AcpReadinessResult) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      lines.close()
      killGroup(child)
      resolve(result)
    }
    const timer = setTimeout(finish, timeoutMs, { ready: false, agentName: null, agentVersion: null, protocolVersion: null, message: 'The ACP agent timed out during initialization.' })
    timer.unref()
    child.on('error', (error: NodeJS.ErrnoException) => {
      const reason = error.code === 'ENOENT' ? `ACP command not found: ${options.command}.` : `ACP agent failed to start: ${error.message}`
      finish({ ready: false, agentName: null, agentVersion: null, protocolVersion: null, message: reason })
    })
    child.on('exit', (code) => {
      finish({ ready: false, agentName: null, agentVersion: null, protocolVersion: null, message: `The ACP agent exited before initialization completed (exit ${code ?? 'signal'}).` })
    })
    lines.on('line', (line) => {
      const parsed: unknown = (() => {
        try {
          return JSON.parse(line)
        }
        catch {
          return null
        }
      })()
      if (!isRecord(parsed) || parsed.id !== 1)
        return
      if (isRecord(parsed.error)) {
        const message = typeof parsed.error.message === 'string' ? parsed.error.message : 'ACP initialize rejected.'
        finish({ ready: false, agentName: null, agentVersion: null, protocolVersion: null, message })
        return
      }
      const result = isRecord(parsed.result) ? parsed.result : {}
      const info = isRecord(result.agentInfo) ? result.agentInfo : null
      finish({
        ready: true,
        agentName: typeof info?.name === 'string' ? info.name : null,
        agentVersion: typeof info?.version === 'string' ? info.version : null,
        protocolVersion: typeof result.protocolVersion === 'number' ? result.protocolVersion : null,
        message: 'ACP agent initialized.',
      })
    })
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'octorun', version: '0.1.0' } } })}\n`)
  })
}

/**
 * Runs any ACP-compliant coding agent (Claude ACP, Codex ACP, OpenCode ACP, Gemini ACP)
 * through one standard JSON-RPC 2.0 stdio transport with controller-owned permission gating.
 */
export function createAcpProvider(options: AcpProviderOptions): AgentProvider {
  const timeoutMs = options.timeoutMs ?? 180_000
  const maxResponseBytes = options.maxResponseBytes ?? 2_097_152
  const maxInputBytes = options.maxInputBytes ?? 262_144
  const allowTools = options.allowTools ?? false
  const readOnly = options.readOnly ?? true
  const launch = options.spawnProcess ?? ((command, spawnArgs, opts) => spawn(command, spawnArgs, { cwd: opts.cwd, env: opts.env, detached: opts.detached, stdio: ['pipe', 'pipe', 'pipe'] }))

  return {
    id: `acp:${options.command}`,
    inputTokenOverhead: 512,
    async generate(request: AgentRequest): Promise<Result<AgentResponse>> {
      if (request.signal.aborted)
        return err({ _tag: 'Permanent', message: 'The ACP agent turn was cancelled.', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } })
      const promptText = formatPrompt(request)
      if (Buffer.byteLength(promptText, 'utf8') > maxInputBytes)
        return err({ _tag: 'Configuration', message: 'The prompt exceeds the configured ACP input byte limit.', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } })
      const cwd = request.workspace ?? options.cwd ?? process.cwd()
      const env = sanitizeAcpEnvironment(options.env)
      const child = launch(options.command, options.args ?? [], { cwd, env, detached: true })
      if (!child.stdin || !child.stdout) {
        killGroup(child)
        return err({ _tag: 'Permanent', message: 'The ACP agent did not expose stdio streams.', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } })
      }
      const lines = createInterface({ input: child.stdout })
      return new Promise<Result<AgentResponse>>((resolve) => {
        let settled = false
        let sessionId: string | null = null
        let collected = ''
        let collectedBytes = 0

        const send = (payload: unknown) => {
          if (!settled && child.stdin && !child.stdin.destroyed)
            child.stdin.write(`${JSON.stringify(payload)}\n`)
        }
        const finish = (outcome: Result<AgentResponse>) => {
          if (settled)
            return
          settled = true
          clearTimeout(timer)
          request.signal.removeEventListener('abort', onAbort)
          lines.close()
          killGroup(child)
          resolve(outcome)
        }
        const onAbort = () => {
          if (sessionId)
            send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
          finish(err({ _tag: 'Permanent', message: 'The ACP agent turn was cancelled.' }))
        }
        request.signal.addEventListener('abort', onAbort, { once: true })
        const timer = setTimeout(() => {
          if (sessionId)
            send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
          finish(err({ _tag: 'Transient', message: 'The ACP agent turn exceeded its timeout.' }))
        }, timeoutMs)
        timer.unref()

        child.on('error', (error: NodeJS.ErrnoException) => {
          const tag = error.code === 'ENOENT' ? 'Configuration' : 'Transient'
          finish(err({ _tag: tag, message: `The ACP agent failed to start: ${error.message}`, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } }))
        })
        child.on('exit', (code) => {
          finish(err({ _tag: 'Transient', message: `The ACP agent exited before completing the turn (exit ${code ?? 'signal'}).` }))
        })

        lines.on('line', (line) => {
          if (settled)
            return
          const message: unknown = (() => {
            try {
              return JSON.parse(line)
            }
            catch {
              return null
            }
          })()
          if (!isRecord(message))
            return

          // Server-initiated permission request: enforce controller capability boundary.
          if (typeof message.method === 'string' && message.id !== undefined) {
            if (message.method === 'session/request_permission') {
              const params = isRecord(message.params) ? message.params : {}
              const permit = allowTools && (!readOnly || isReadOnlyPermission(params))
              send({ jsonrpc: '2.0', id: message.id, result: pickPermissionOption(params, permit) })
              return
            }
            send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Unsupported client method: ${message.method}` } })
            return
          }

          // Streaming session updates.
          if (message.method === 'session/update' && isRecord(message.params) && isRecord(message.params.update)) {
            const delta = extractTextDelta(message.params.update)
            if (delta.length > 0) {
              collectedBytes += Buffer.byteLength(delta, 'utf8')
              if (collectedBytes > maxResponseBytes) {
                finish(err({ _tag: 'Permanent', message: 'The ACP agent response exceeded the response byte limit.' }))
                return
              }
              collected += delta
            }
            return
          }

          // Responses to our initialize (1), session/new (2), optional session/set_model (3), session/prompt (4).
          if (message.id === 1) {
            if (isRecord(message.error)) {
              finish(err({ _tag: 'Configuration', message: typeof message.error.message === 'string' ? message.error.message : 'ACP initialize failed.', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } }))
              return
            }
            send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd, mcpServers: [] } })
            return
          }
          if (message.id === 2) {
            if (isRecord(message.error) || !isRecord(message.result) || typeof message.result.sessionId !== 'string') {
              finish(err({ _tag: 'Configuration', message: 'The ACP agent did not create a session.', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } }))
              return
            }
            sessionId = message.result.sessionId
            if (options.model)
              send({ jsonrpc: '2.0', id: 3, method: 'session/set_model', params: { sessionId, modelId: options.model } })
            send({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: promptText }] } })
            return
          }
          if (message.id === 4) {
            if (isRecord(message.error)) {
              const reason = typeof message.error.message === 'string' ? message.error.message : 'ACP prompt failed.'
              const tag = /rate|quota|limit/i.test(reason) ? 'Capacity' : /auth|token|login|unauthorized/i.test(reason) ? 'Authorization' : 'Transient'
              finish(err({ _tag: tag, message: reason }))
              return
            }
            const result = isRecord(message.result) ? message.result : {}
            const stopReason = typeof result.stopReason === 'string' ? result.stopReason : 'end_turn'
            if (stopReason === 'cancelled') {
              finish(err({ _tag: 'Permanent', message: 'The ACP agent cancelled the turn.' }))
              return
            }
            const text = collected.trim() || (typeof result.text === 'string' ? result.text.trim() : '')
            if (!text) {
              finish(err({ _tag: 'Permanent', message: 'The ACP agent returned an empty response.' }))
              return
            }
            finish(ok({ text, usage: extractUsage(result) }))
          }
        })

        send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'octorun', version: '0.1.0' } } })
      })
    },
  }
}
