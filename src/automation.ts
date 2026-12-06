import type { StateIssueContext } from './action.ts'
import type { AgentBackend, SafeOutputType } from './protocol.ts'
import type { JsonObject, JsonValue, Result, TaskFailure } from './types.ts'
import { spawn } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MAX_PROMPT_CHARS, VALID_BACKENDS, VALID_SAFE_OUTPUTS } from './protocol.ts'
import { redactSecrets, truncateOutput } from './scrubber.ts'
import { err, isJsonValue, isPlainObject, ok } from './types.ts'

export const DEFAULT_AUTOMATION_TIMEOUT_MS = 60_000
export const MAX_AUTOMATION_EXEC_OUTPUT_BYTES = 64 * 1024
export const MAX_AUTOMATION_GH_OUTPUT_BYTES = 64 * 1024
export const MAX_AUTOMATION_MODEL_CHARS = 128
export const MAX_AUTOMATION_VERIFY_CHARS = 4_000
export const MAX_AUTOMATION_TEXT_FIELD_CHARS = 16_000

const ALLOWED_SCRIPT_EXTENSIONS = new Set(['.ts', '.mts', '.js', '.mjs'])
const SECRET_ENV_KEY_PATTERN = /TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|AUTH/i
const WINDOWS_DRIVE_PATTERN = /^[a-z]:/i

const ALLOWED_GH_RESOURCE_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  attestation: new Set(['verify']),
  cache: new Set(['list']),
  issue: new Set(['list', 'status', 'view']),
  label: new Set(['list']),
  pr: new Set(['checks', 'diff', 'list', 'status', 'view']),
  project: new Set(['field-list', 'item-list', 'list', 'view']),
  release: new Set(['list', 'view']),
  repo: new Set(['list', 'view']),
  ruleset: new Set(['check', 'list', 'view']),
  run: new Set(['list', 'view']),
  search: new Set(['code', 'commits', 'issues', 'prs', 'repos']),
  workflow: new Set(['list', 'view']),
}

const GH_API_BOOLEAN_LONG_FLAGS = new Set([
  '--include',
  '--silent',
  '--paginate',
  '--slurp',
])

const GH_API_VALUE_LONG_FLAGS = new Set([
  '--header',
  '--jq',
  '--template',
  '--cache',
  '--preview',
  '--hostname',
])

const GH_API_BOOLEAN_SHORT_FLAGS = new Set(['i', 's'])
const GH_API_VALUE_SHORT_FLAGS = new Set(['H', 'q', 't'])
const GH_API_GRAPHQL_ENDPOINT_PATTERN = /(?:^|\/)graphql(?:$|[?/#])/i

export interface AutomationExecResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface AutomationGhClient {
  text: (args: readonly string[]) => Promise<string>
  json: <T = unknown>(args: readonly string[]) => Promise<T>
}

export interface AutomationContext {
  repository: string
  headSha: string
  workspaceDir: string
  stateKey?: string
  stateIssue: StateIssueContext | null
  /** Run a sanitized shell command (strips TOKEN/SECRET/KEY/AUTH env vars). */
  exec: (command: string, args?: readonly string[]) => Promise<AutomationExecResult>
  /** Run read-only `gh` CLI commands against the current repository (if GH_TOKEN is available). */
  gh: AutomationGhClient
  log: (message: string) => void
}

export type AutomationDecision
  = | { _tag: 'Skip', reason?: string }
    | { _tag: 'CloseStateIssue', reason?: string, title?: string, body?: string }
    | {
      _tag: 'InvokeAgent'
      prompt: string
      context?: JsonObject
      allowedOutputs?: SafeOutputType[]
      priority?: number
      agent?: AgentBackend
      model?: string
      verify?: string
    }

export type AutomationScriptReturn
  = | null
    | undefined
    | false
    | string
    | { skip: true, reason?: string }
    | { closeStateIssue: true, reason?: string, title?: string, body?: string }
    | {
      prompt: string
      context?: JsonObject
      allowedOutputs?: SafeOutputType[]
      priority?: number
      agent?: AgentBackend
      model?: string
      verify?: string
    }

export type AutomationHandler = (ctx: AutomationContext) => AutomationScriptReturn | Promise<AutomationScriptReturn>

export interface AutomationProcessOutput {
  exitCode: number
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
}

export interface AutomationProcessRequest {
  command: string
  args: readonly string[]
  cwd: string
  env: Record<string, string>
  maxOutputBytes: number
  signal: AbortSignal
}

export type AutomationProcessRunner = (request: AutomationProcessRequest) => Promise<AutomationProcessOutput>

export interface RunAutomationScriptOptions {
  scriptPath: string
  workspaceDir: string
  repository: string
  headSha: string
  stateKey?: string
  stateIssue?: StateIssueContext | null
  githubToken?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  signal?: AbortSignal
  log?: (message: string) => void
  spawnProcess?: AutomationProcessRunner
}

export interface BuiltInRoutineGateInput {
  routine: string
  hasOpenStateIssue: boolean
  failedRuns?: readonly unknown[]
  openPullRequests?: readonly unknown[]
}

function redactJsonValue(value: JsonValue): JsonValue {
  if (typeof value === 'string')
    return redactSecrets(value)
  if (Array.isArray(value))
    return value.map(item => redactJsonValue(item))
  if (value !== null && typeof value === 'object') {
    const out: JsonObject = {}
    for (const [key, item] of Object.entries(value))
      out[key] = redactJsonValue(item)
    return out
  }
  return value
}

function redactUnknownJson(value: unknown): unknown {
  if (typeof value === 'string')
    return redactSecrets(value)
  if (Array.isArray(value))
    return value.map(item => redactUnknownJson(item))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value))
      out[key] = redactUnknownJson(item)
    return out
  }
  return value
}

function parseOptionalStringField(
  raw: unknown,
  fieldName: string,
  maxChars: number,
  options: { allowEmpty?: boolean, redact?: boolean } = {},
): Result<string | undefined, TaskFailure> {
  if (raw === undefined)
    return ok(undefined)
  if (typeof raw !== 'string')
    return err({ _tag: 'Configuration', message: `Automation ${fieldName} must be a string.` })
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    if (options.allowEmpty)
      return ok(undefined)
    return err({ _tag: 'Configuration', message: `Automation ${fieldName} must be a non-empty string.` })
  }
  if (trimmed.length > maxChars)
    return err({ _tag: 'Configuration', message: `Automation ${fieldName} exceeds ${maxChars} characters.` })
  return ok(options.redact === false ? trimmed : redactSecrets(trimmed))
}

/**
 * Parses an untrusted return value from an automation script into a typed AutomationDecision.
 */
export function parseAutomationReturn(raw: unknown): Result<AutomationDecision, TaskFailure> {
  if (raw === null || raw === undefined || raw === false)
    return ok({ _tag: 'Skip' })

  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.length === 0)
      return ok({ _tag: 'Skip' })
    if (trimmed.length > MAX_PROMPT_CHARS)
      return err({ _tag: 'Configuration', message: `Automation prompt exceeds ${MAX_PROMPT_CHARS} characters.` })
    return ok({
      _tag: 'InvokeAgent',
      prompt: redactSecrets(trimmed),
    })
  }

  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: 'Automation script must return null, undefined, false, a string, or a plain decision object.' })

  if (raw.skip !== undefined && typeof raw.skip !== 'boolean')
    return err({ _tag: 'Configuration', message: 'Automation skip must be a boolean.' })

  if (raw.closeStateIssue !== undefined && typeof raw.closeStateIssue !== 'boolean')
    return err({ _tag: 'Configuration', message: 'Automation closeStateIssue must be a boolean.' })

  if (raw.skip === true) {
    if (raw.closeStateIssue === true || raw.prompt !== undefined)
      return err({ _tag: 'Configuration', message: 'Automation return cannot combine skip with closeStateIssue or prompt.' })
    const reason = parseOptionalStringField(raw.reason, 'reason', MAX_AUTOMATION_TEXT_FIELD_CHARS, { allowEmpty: true })
    if (reason._tag === 'Err')
      return reason
    return ok({
      _tag: 'Skip',
      ...(reason.value !== undefined ? { reason: reason.value } : {}),
    })
  }

  if (raw.closeStateIssue === true) {
    if (raw.prompt !== undefined)
      return err({ _tag: 'Configuration', message: 'Automation return cannot combine closeStateIssue with prompt.' })
    const reason = parseOptionalStringField(raw.reason, 'reason', MAX_AUTOMATION_TEXT_FIELD_CHARS, { allowEmpty: true })
    if (reason._tag === 'Err')
      return reason
    const title = parseOptionalStringField(raw.title, 'title', 256, { allowEmpty: true })
    if (title._tag === 'Err')
      return title
    const body = parseOptionalStringField(raw.body, 'body', MAX_AUTOMATION_TEXT_FIELD_CHARS, { allowEmpty: true })
    if (body._tag === 'Err')
      return body
    return ok({
      _tag: 'CloseStateIssue',
      ...(reason.value !== undefined ? { reason: reason.value } : {}),
      ...(title.value !== undefined ? { title: title.value } : {}),
      ...(body.value !== undefined ? { body: body.value } : {}),
    })
  }

  if (raw.prompt === undefined)
    return err({ _tag: 'Configuration', message: 'Automation decision object must specify skip: true, closeStateIssue: true, or a prompt string.' })

  if (typeof raw.prompt !== 'string')
    return err({ _tag: 'Configuration', message: 'Automation prompt must be a string.' })
  const promptTrimmed = raw.prompt.trim()
  if (promptTrimmed.length === 0)
    return err({ _tag: 'Configuration', message: 'Automation prompt must be a non-empty string.' })
  if (promptTrimmed.length > MAX_PROMPT_CHARS)
    return err({ _tag: 'Configuration', message: `Automation prompt exceeds ${MAX_PROMPT_CHARS} characters.` })

  let context: JsonObject | undefined
  if (raw.context !== undefined) {
    if (!isPlainObject(raw.context) || !isJsonValue(raw.context))
      return err({ _tag: 'Configuration', message: 'Automation context must be a JSON object.' })
    context = redactJsonValue(raw.context as JsonObject) as JsonObject
  }

  let allowedOutputs: SafeOutputType[] | undefined
  if (raw.allowedOutputs !== undefined) {
    if (!Array.isArray(raw.allowedOutputs) || raw.allowedOutputs.length === 0)
      return err({ _tag: 'Configuration', message: 'Automation allowedOutputs must be a non-empty array of SafeOutputType.' })
    const parsed: SafeOutputType[] = []
    for (const item of raw.allowedOutputs) {
      if (typeof item !== 'string' || !VALID_SAFE_OUTPUTS.has(item as SafeOutputType))
        return err({ _tag: 'Configuration', message: `Unsupported automation allowedOutput: ${String(item)}.` })
      if (!parsed.includes(item as SafeOutputType))
        parsed.push(item as SafeOutputType)
    }
    allowedOutputs = parsed
  }

  let priority: number | undefined
  if (raw.priority !== undefined) {
    if (typeof raw.priority !== 'number' || !Number.isSafeInteger(raw.priority) || raw.priority < -1000 || raw.priority > 1000)
      return err({ _tag: 'Configuration', message: 'Automation priority must be a safe integer between -1000 and 1000.' })
    priority = raw.priority
  }

  let agent: AgentBackend | undefined
  if (raw.agent !== undefined) {
    if (typeof raw.agent !== 'string' || !VALID_BACKENDS.has(raw.agent as AgentBackend))
      return err({ _tag: 'Configuration', message: `Unsupported automation agent backend: ${String(raw.agent)}.` })
    agent = raw.agent as AgentBackend
  }

  const model = parseOptionalStringField(raw.model, 'model', MAX_AUTOMATION_MODEL_CHARS, { redact: false })
  if (model._tag === 'Err')
    return model

  const verify = parseOptionalStringField(raw.verify, 'verify', MAX_AUTOMATION_VERIFY_CHARS, { redact: false })
  if (verify._tag === 'Err')
    return verify

  return ok({
    _tag: 'InvokeAgent',
    prompt: redactSecrets(promptTrimmed),
    ...(context !== undefined ? { context } : {}),
    ...(allowedOutputs !== undefined ? { allowedOutputs } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(model.value !== undefined ? { model: model.value } : {}),
    ...(verify.value !== undefined ? { verify: verify.value } : {}),
  })
}

/**
 * Strips credential and secret environment variables before running automation subprocesses.
 */
export function sanitizeAutomationEnv(sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const sanitized: Record<string, string> = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined)
      continue
    if (SECRET_ENV_KEY_PATTERN.test(key))
      continue
    sanitized[key] = value
  }
  return sanitized
}

/**
 * Validates that a `gh` argument list represents a read-only CLI invocation.
 */
export function validateReadOnlyGhArgs(args: readonly string[]): Result<readonly string[], TaskFailure> {
  if (args.length === 0)
    return err({ _tag: 'Configuration', message: 'gh command requires at least one argument.' })

  const command = args[0]?.trim() ?? ''
  if (command.length === 0 || command.startsWith('-'))
    return err({ _tag: 'Authorization', message: 'gh command must start with a read-only subcommand.' })

  if (command === 'status')
    return ok(args)

  if (command === 'api') {
    const endpoints: string[] = []
    let endOfFlags = false
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!
      if (endOfFlags) {
        endpoints.push(arg)
        continue
      }
      if (arg === '--') {
        endOfFlags = true
        continue
      }
      if (!arg.startsWith('-')) {
        endpoints.push(arg)
        continue
      }
      if (arg === '-')
        return err({ _tag: 'Authorization', message: 'Invalid gh api argument "-".' })

      if (arg === '-X' || arg === '--method') {
        const method = args[i + 1]?.trim().toUpperCase()
        if (method !== 'GET')
          return err({ _tag: 'Authorization', message: `Only GET requests are allowed for gh api in automation scripts (got "${args[i + 1] ?? ''}").` })
        i++
        continue
      }

      if (arg.startsWith('--')) {
        const eqIdx = arg.indexOf('=')
        if (eqIdx !== -1) {
          const flagName = arg.slice(0, eqIdx)
          const value = arg.slice(eqIdx + 1)
          if (flagName === '--method') {
            if (value.trim().toUpperCase() !== 'GET')
              return err({ _tag: 'Authorization', message: `Only GET requests are allowed for gh api in automation scripts (got "${value}").` })
            continue
          }
          if (GH_API_VALUE_LONG_FLAGS.has(flagName))
            continue
          return err({ _tag: 'Authorization', message: `gh api flag "${flagName}" is not allowed in automation scripts.` })
        }

        if (GH_API_BOOLEAN_LONG_FLAGS.has(arg))
          continue
        if (GH_API_VALUE_LONG_FLAGS.has(arg)) {
          if (i + 1 >= args.length)
            return err({ _tag: 'Authorization', message: `gh api flag "${arg}" requires a value.` })
          i++
          continue
        }
        return err({ _tag: 'Authorization', message: `gh api flag "${arg}" is not allowed in automation scripts.` })
      }

      const shortBody = arg.slice(1)
      let consumesNext = false
      for (let j = 0; j < shortBody.length; j++) {
        const ch = shortBody[j]!
        if (GH_API_BOOLEAN_SHORT_FLAGS.has(ch))
          continue
        if (GH_API_VALUE_SHORT_FLAGS.has(ch) && j === shortBody.length - 1) {
          consumesNext = true
          continue
        }
        return err({ _tag: 'Authorization', message: `gh api flag "${arg}" is not allowed in automation scripts.` })
      }
      if (consumesNext) {
        if (i + 1 >= args.length)
          return err({ _tag: 'Authorization', message: `gh api flag "${arg}" requires a value.` })
        i++
      }
    }

    if (endpoints.length !== 1)
      return err({ _tag: 'Authorization', message: 'gh api requires exactly one read-only REST endpoint in automation scripts.' })

    const rawEndpoint = endpoints[0]!.trim()
    if (rawEndpoint.length === 0 || rawEndpoint.toLowerCase() === 'graphql' || GH_API_GRAPHQL_ENDPOINT_PATTERN.test(rawEndpoint))
      return err({ _tag: 'Authorization', message: `gh api endpoint "${rawEndpoint}" is not allowed in automation scripts.` })

    return ok(args)
  }

  const allowedActions = ALLOWED_GH_RESOURCE_ACTIONS[command]
  if (!allowedActions)
    return err({ _tag: 'Authorization', message: `gh subcommand "${command}" is not allowed in automation scripts.` })

  const action = args[1]?.trim() ?? ''
  if (!allowedActions.has(action))
    return err({ _tag: 'Authorization', message: `gh subcommand "${command} ${action}" is not allowed in automation scripts.` })

  return ok(args)
}

/**
 * Resolves and validates a repository-relative automation script path inside workspaceDir.
 * Rejects absolute paths, path traversal, symlinks escaping workspaceDir, and unsupported extensions.
 */
export async function resolveAutomationScriptPath(
  workspaceDir: string,
  scriptPath: string,
): Promise<Result<string, TaskFailure>> {
  const trimmed = scriptPath.trim()
  if (trimmed.length === 0)
    return err({ _tag: 'Configuration', message: 'Automation script path must be non-empty.' })

  if (trimmed.includes('\0'))
    return err({ _tag: 'Authorization', message: 'Automation script path contains NUL bytes.' })

  if (isAbsolute(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\') || WINDOWS_DRIVE_PATTERN.test(trimmed))
    return err({ _tag: 'Authorization', message: `Automation script path must be repository-relative: "${trimmed}".` })

  const segments = trimmed.split(/[\\/]/)
  if (segments.includes('..'))
    return err({ _tag: 'Authorization', message: `Automation script path cannot traverse parent directories: "${trimmed}".` })

  const requestedExt = extname(trimmed).toLowerCase()
  if (!ALLOWED_SCRIPT_EXTENSIONS.has(requestedExt))
    return err({ _tag: 'Configuration', message: `Automation script must end in .ts, .mts, .js, or .mjs (got "${trimmed}").` })

  const workspaceReal = await realpath(workspaceDir).then(
    value => ok(value),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({ _tag: 'Configuration', message: `Failed to resolve workspace directory: ${message}` })
    },
  )
  if (workspaceReal._tag === 'Err')
    return workspaceReal

  const candidatePath = resolve(workspaceReal.value, trimmed)
  const lexicalRelative = relative(workspaceReal.value, candidatePath)
  if (lexicalRelative.length === 0 || lexicalRelative.startsWith('..') || isAbsolute(lexicalRelative))
    return err({ _tag: 'Authorization', message: `Automation script path escapes workspace directory: "${trimmed}".` })

  const resolvedReal = await realpath(candidatePath).then(
    value => ok(value),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({ _tag: 'Configuration', message: `Automation script not found or unreadable "${trimmed}": ${message}` })
    },
  )
  if (resolvedReal._tag === 'Err')
    return resolvedReal

  const realRelative = relative(workspaceReal.value, resolvedReal.value)
  if (realRelative.length === 0 || realRelative.startsWith('..') || isAbsolute(realRelative))
    return err({ _tag: 'Authorization', message: `Automation script symlink escapes workspace directory: "${trimmed}".` })

  const resolvedExt = extname(resolvedReal.value).toLowerCase()
  if (!ALLOWED_SCRIPT_EXTENSIONS.has(resolvedExt))
    return err({ _tag: 'Authorization', message: `Resolved automation script extension "${resolvedExt}" is not allowed.` })

  const fileStat = await stat(resolvedReal.value).then(
    value => ok(value),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({ _tag: 'Configuration', message: `Failed to stat automation script "${trimmed}": ${message}` })
    },
  )
  if (fileStat._tag === 'Err')
    return fileStat

  if (!fileStat.value.isFile())
    return err({ _tag: 'Configuration', message: `Automation script path is not a regular file: "${trimmed}".` })

  return ok(resolvedReal.value)
}

function createAbortError(message: string): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function spawnAutomationProcess(request: AutomationProcessRequest): Promise<AutomationProcessOutput> {
  if (request.signal.aborted)
    return Promise.reject(createAbortError('Process aborted before start.'))

  return new Promise<AutomationProcessOutput>((resolvePromise, rejectPromise) => {
    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      env: request.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let stdoutTruncated = false
    let stderrTruncated = false
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const cleanup = () => {
      request.signal.removeEventListener('abort', onAbort)
      if (killTimer !== undefined) {
        clearTimeout(killTimer)
        killTimer = undefined
      }
    }

    const onAbort = () => {
      if (settled)
        return
      settled = true
      cleanup()
      child.kill('SIGTERM')
      killTimer = setTimeout(() => {
        child.kill('SIGKILL')
      }, 2_000)
      killTimer.unref()
      rejectPromise(createAbortError('Automation subprocess aborted.'))
    }

    request.signal.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= request.maxOutputBytes) {
        stdoutTruncated = true
        return
      }
      const remaining = request.maxOutputBytes - stdoutBytes
      if (chunk.length > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining))
        stdoutBytes += remaining
        stdoutTruncated = true
      }
      else {
        stdoutChunks.push(chunk)
        stdoutBytes += chunk.length
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= request.maxOutputBytes) {
        stderrTruncated = true
        return
      }
      const remaining = request.maxOutputBytes - stderrBytes
      if (chunk.length > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining))
        stderrBytes += remaining
        stderrTruncated = true
      }
      else {
        stderrChunks.push(chunk)
        stderrBytes += chunk.length
      }
    })

    child.on('error', (error) => {
      if (settled)
        return
      settled = true
      cleanup()
      rejectPromise(error)
    })

    child.on('close', (code) => {
      if (settled)
        return
      settled = true
      cleanup()
      const rawStdout = Buffer.concat(stdoutChunks).toString('utf8')
      const rawStderr = Buffer.concat(stderrChunks).toString('utf8')
      resolvePromise({
        exitCode: code ?? 1,
        stdout: stdoutTruncated ? truncateOutput(rawStdout, request.maxOutputBytes) : rawStdout,
        stderr: stderrTruncated ? truncateOutput(rawStderr, request.maxOutputBytes) : rawStderr,
        stdoutTruncated,
        stderrTruncated,
      })
    })
  })
}

function createAutomationGhClient(options: {
  repository: string
  workspaceDir: string
  sanitizedEnv: Record<string, string>
  githubToken: string | undefined
  signal: AbortSignal
  spawnProcess: AutomationProcessRunner
}): AutomationGhClient {
  const runGh = async (args: readonly string[]): Promise<AutomationProcessOutput> => {
    const validated = validateReadOnlyGhArgs(args)
    if (validated._tag === 'Err')
      throw new Error(validated.error.message)

    const token = options.githubToken?.trim()
    if (!token)
      throw new Error('GH_TOKEN is not available for automation gh commands.')

    const output = await options.spawnProcess({
      command: 'gh',
      args: validated.value,
      cwd: options.workspaceDir,
      env: {
        ...options.sanitizedEnv,
        GH_TOKEN: token,
        GH_REPO: options.repository,
        GH_PROMPT_DISABLED: '1',
        NO_COLOR: '1',
      },
      maxOutputBytes: MAX_AUTOMATION_GH_OUTPUT_BYTES,
      signal: options.signal,
    })

    if (output.exitCode !== 0) {
      const detail = redactSecrets(output.stderr.trim() || output.stdout.trim() || `exit code ${output.exitCode}`)
      throw new Error(`gh ${validated.value[0]} failed: ${detail}`)
    }
    return output
  }

  return {
    async text(args: readonly string[]): Promise<string> {
      const output = await runGh(args)
      const capped = output.stdout.length > MAX_AUTOMATION_GH_OUTPUT_BYTES
        ? truncateOutput(output.stdout, MAX_AUTOMATION_GH_OUTPUT_BYTES)
        : output.stdout
      return redactSecrets(capped)
    },
    async json<T = unknown>(args: readonly string[]): Promise<T> {
      const output = await runGh(args)
      if (output.stdoutTruncated || Buffer.byteLength(output.stdout, 'utf8') > MAX_AUTOMATION_GH_OUTPUT_BYTES)
        throw new Error(`gh json output exceeded ${MAX_AUTOMATION_GH_OUTPUT_BYTES} byte limit.`)
      let parsed: unknown
      try {
        parsed = JSON.parse(output.stdout)
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`Failed to parse gh JSON output: ${redactSecrets(message)}`)
      }
      return redactUnknownJson(parsed) as T
    },
  }
}

/**
 * Loads and runs a repository-local codemode automation script with sanitized subprocess helpers
 * and a timeout guard, returning a typed AutomationDecision.
 */
export async function runAutomationScript(
  options: RunAutomationScriptOptions,
): Promise<Result<AutomationDecision, TaskFailure>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_AUTOMATION_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000)
    return err({ _tag: 'Configuration', message: 'Automation timeoutMs must be between 1 and 600000.' })

  const resolvedPath = await resolveAutomationScriptPath(options.workspaceDir, options.scriptPath)
  if (resolvedPath._tag === 'Err')
    return resolvedPath

  const workspaceReal = await realpath(options.workspaceDir).then(
    value => ok(value),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({ _tag: 'Configuration', message: `Failed to resolve workspace directory: ${message}` })
    },
  )
  if (workspaceReal._tag === 'Err')
    return workspaceReal

  const controller = new AbortController()
  let timedOut = false
  let externallyAborted = false

  const onExternalAbort = () => {
    externallyAborted = true
    controller.abort(options.signal?.reason)
  }

  if (options.signal) {
    if (options.signal.aborted) {
      return err({ _tag: 'Transient', message: 'Automation script was aborted before execution.' })
    }
    options.signal.addEventListener('abort', onExternalAbort, { once: true })
  }

  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(createAbortError(`Automation script timed out after ${timeoutMs}ms.`))
  }, timeoutMs)

  const sourceEnv = options.env ?? process.env
  const sanitizedEnv = sanitizeAutomationEnv(sourceEnv)
  const githubToken = options.githubToken ?? sourceEnv.GH_TOKEN ?? sourceEnv.GITHUB_TOKEN
  const spawnProcess = options.spawnProcess ?? spawnAutomationProcess
  const log = options.log ?? (() => {})

  const ctx: AutomationContext = {
    repository: options.repository,
    headSha: options.headSha,
    workspaceDir: workspaceReal.value,
    ...(options.stateKey !== undefined ? { stateKey: options.stateKey } : {}),
    stateIssue: options.stateIssue ?? null,
    async exec(command: string, args: readonly string[] = []): Promise<AutomationExecResult> {
      const trimmedCommand = command.trim()
      if (trimmedCommand.length === 0)
        throw new Error('Automation exec command must be non-empty.')
      const output = await spawnProcess({
        command: trimmedCommand,
        args,
        cwd: workspaceReal.value,
        env: { ...sanitizedEnv },
        maxOutputBytes: MAX_AUTOMATION_EXEC_OUTPUT_BYTES,
        signal: controller.signal,
      })
      return {
        exitCode: output.exitCode,
        stdout: redactSecrets(output.stdout),
        stderr: redactSecrets(output.stderr),
      }
    },
    gh: createAutomationGhClient({
      repository: options.repository,
      workspaceDir: workspaceReal.value,
      sanitizedEnv,
      githubToken,
      signal: controller.signal,
      spawnProcess,
    }),
    log(message: string) {
      log(redactSecrets(message))
    },
  }

  let onControllerAbort: (() => void) | undefined
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onControllerAbort = () => {
      reject(createAbortError(timedOut ? `Automation script timed out after ${timeoutMs}ms.` : 'Automation script was aborted.'))
    }
    controller.signal.addEventListener('abort', onControllerAbort, { once: true })
  })

  try {
    const moduleUrl = pathToFileURL(resolvedPath.value).href
    const loaded = await Promise.race([
      import(moduleUrl) as Promise<Record<string, unknown>>,
      abortPromise,
    ])

    const handler = typeof loaded.default === 'function'
      ? loaded.default as AutomationHandler
      : typeof loaded.run === 'function'
        ? loaded.run as AutomationHandler
        : null

    if (!handler)
      return err({ _tag: 'Configuration', message: `Automation script "${options.scriptPath}" must export a default function or named run() function.` })

    const rawDecision = await Promise.race([
      Promise.resolve().then(() => handler(ctx)),
      abortPromise,
    ])

    return parseAutomationReturn(rawDecision)
  }
  catch (error: unknown) {
    if (timedOut)
      return err({ _tag: 'Transient', message: `Automation script timed out after ${timeoutMs}ms.` })
    if (externallyAborted || controller.signal.aborted)
      return err({ _tag: 'Transient', message: 'Automation script was aborted.' })
    const message = error instanceof Error ? error.message : String(error)
    return err({ _tag: 'Permanent', message: `Automation script failed: ${redactSecrets(message)}` })
  }
  finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
    if (onControllerAbort)
      controller.signal.removeEventListener('abort', onControllerAbort)
  }
}

/**
 * Pure zero-token gate for built-in scheduled routines.
 * Returns a Skip or CloseStateIssue decision when no agent turn is needed, or null to proceed.
 */
export function evaluateBuiltInRoutineGate(input: BuiltInRoutineGateInput): AutomationDecision | null {
  const routine = input.routine.trim().toLowerCase()

  if (routine === 'ci-review') {
    if (input.failedRuns === undefined)
      return null
    if (input.failedRuns.length === 0) {
      if (input.hasOpenStateIssue) {
        return {
          _tag: 'CloseStateIssue',
          title: 'CI review: all checks green',
          body: 'No recent failed workflow runs remain.',
        }
      }
      return {
        _tag: 'Skip',
        reason: 'No failed workflow runs.',
      }
    }
    return null
  }

  if (routine === 'stale-prs') {
    if (input.openPullRequests === undefined)
      return null
    if (input.openPullRequests.length === 0) {
      if (input.hasOpenStateIssue) {
        return {
          _tag: 'CloseStateIssue',
          title: 'Stale PRs: queue clear',
          body: 'No open pull requests remain.',
        }
      }
      return {
        _tag: 'Skip',
        reason: 'No open pull requests.',
      }
    }
    return null
  }

  return null
}
