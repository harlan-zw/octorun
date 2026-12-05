import type { AgentProvider, AgentRequest, AgentResponse, AgentToolCall, JsonValue, Result, TaskFailure, Usage } from './types.ts'
import { isJsonValue } from './types.ts'

export { checkAcpReadiness, createAcpProvider, sanitizeAcpEnvironment } from './acp-provider.ts'
export type { AcpProviderOptions, AcpReadinessOptions, AcpReadinessResult } from './acp-provider.ts'
export { createClaudeProvider } from './claude-provider.ts'
export type { ClaudeAgentProvider, ClaudeProviderOptions } from './claude-provider.ts'
export { checkClaudeAuthentication, withClaudeReadiness } from './claude-readiness.ts'
export type { ClaudeAuthenticationOptions } from './claude-readiness.ts'
export { estimateUsageCost, findModelSpec, loadModelCatalog, MODELS_DEV_API_URL, parseModelsDevPayload } from './model-catalog.ts'
export type { LoadModelCatalogOptions, ModelCatalog, ModelCostPerMillion, ModelLimits, ModelSpec } from './model-catalog.ts'
export { DEFAULT_MODEL_TIER, MODEL_TIERS, parseModelTier, PROVIDER_MODEL_ENV_KEYS, PROVIDER_TIER_MODELS, resolveProviderModel } from './model-tier.ts'
export type { ModelTier, ResolveProviderModelOptions } from './model-tier.ts'

export interface OpenAICompatibleConfiguration {
  baseUrl: string
  model: string
  apiKey: string
  timeoutMs?: number
  maxResponseBytes?: number
  maxInputCharacters?: number
}

export interface ProviderFailure extends TaskFailure {
  code: 'configuration' | 'authentication' | 'quota' | 'transient' | 'timeout' | 'cancelled' | 'invalid-response'
  status?: number
  usage?: Usage
}

export interface HttpAgentProvider extends AgentProvider {
  generate: (request: AgentRequest) => Promise<Result<AgentResponse, ProviderFailure>>
}

export interface ProviderDependencies {
  fetch?: typeof fetch
  now?: () => Date
}

const fail = (error: ProviderFailure): Result<never, ProviderFailure> => ({ _tag: 'Err', error })
const success = <T>(value: T): Result<T, ProviderFailure> => ({ _tag: 'Ok', value })
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const positiveInteger = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max

function configurationError(message: string): Result<never, ProviderFailure> {
  return fail({ _tag: 'Configuration', code: 'configuration', message, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } })
}

type ParsedChoice
  = | { _tag: 'Final', response: AgentResponse }
    | { _tag: 'ToolCalls', calls: AgentToolCall[], assistantMessage: Record<string, unknown>, usage: Usage }

function parseResponse(value: unknown, maxOutputTokens: number, allowTools = false): Result<ParsedChoice, ProviderFailure> {
  const usage = record(value) && record(value.usage) && positiveInteger(value.usage.prompt_tokens, 0, 100_000_000)
    && positiveInteger(value.usage.completion_tokens, 0, 100_000_000)
    ? { inputTokens: value.usage.prompt_tokens, outputTokens: value.usage.completion_tokens, costUsd: null }
    : null
  const invalid = () => fail({ _tag: 'Permanent', code: 'invalid-response', message: 'The agent provider returned an incomplete or invalid text response.', ...(usage ? { usage } : {}) })
  if (!record(value) || !Array.isArray(value.choices) || value.choices.length !== 1)
    return invalid()
  const choice: unknown = value.choices[0]
  if (!record(choice) || !record(choice.message))
    return invalid()
  const message = choice.message
  const hasTools = Array.isArray(message.tool_calls) ? message.tool_calls.length > 0 : message.tool_calls !== undefined && message.tool_calls !== null
  if (message.function_call !== undefined && message.function_call !== null)
    return invalid()
  if (message.refusal || !usage || usage.outputTokens > maxOutputTokens)
    return invalid()
  if (allowTools && choice.finish_reason === 'tool_calls' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0 && message.tool_calls.length <= 16) {
    const calls: AgentToolCall[] = []
    for (const rawCall of message.tool_calls) {
      if (!record(rawCall) || typeof rawCall.id !== 'string' || !rawCall.id || !record(rawCall.function)
        || typeof rawCall.function.name !== 'string' || typeof rawCall.function.arguments !== 'string') {
        return invalid()
      }
      const parsedArgs: unknown = (() => {
        try {
          return JSON.parse(rawCall.function.arguments)
        }
        catch {
          return undefined
        }
      })()
      if (parsedArgs === undefined || !isJsonValue(parsedArgs))
        return invalid()
      calls.push({ id: rawCall.id, name: rawCall.function.name, arguments: parsedArgs as JsonValue })
    }
    return success({ _tag: 'ToolCalls', calls, assistantMessage: message, usage })
  }
  if (choice.finish_reason !== 'stop' || typeof message.content !== 'string' || hasTools)
    return invalid()
  return success({
    _tag: 'Final',
    response: {
      text: message.content,
      usage,
    },
  })
}

async function readBody(response: Response, maxBytes: number): Promise<Result<string, ProviderFailure>> {
  const tooLarge = () => fail({ _tag: 'Permanent', code: 'invalid-response', message: 'The agent provider response exceeds the response limit.' })
  const declaredLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel()
    return tooLarge()
  }
  if (!response.body)
    return success('')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  while (true) {
    const chunk = await reader.read()
    if (chunk.done)
      break
    bytes += chunk.value.byteLength
    if (bytes > maxBytes) {
      await reader.cancel()
      return tooLarge()
    }
    chunks.push(chunk.value)
  }
  return success(Buffer.concat(chunks, bytes).toString('utf8'))
}

function statusFailure(response: Response, now: Date): ProviderFailure {
  const status = response.status
  if (status === 401 || status === 403)
    return { _tag: 'Authorization', code: 'authentication', status, message: 'The agent provider rejected its credentials or model access.', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } }
  if (status === 429) {
    const header = response.headers.get('retry-after')
    const seconds = header === null ? Number.NaN : Number(header)
    const timestamp = header === null ? Number.NaN : Date.parse(header)
    const delay = Number.isFinite(seconds) ? seconds * 1000 : timestamp - now.getTime()
    const retryAt = new Date(now.getTime() + Math.min(86_400_000, Math.max(1000, Number.isFinite(delay) ? delay : 60_000))).toISOString()
    return { _tag: 'Capacity', code: 'quota', status, retryAt, message: 'The agent provider has no available quota or capacity.', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } }
  }
  if (status === 408 || status === 409 || status >= 500)
    return { _tag: 'Transient', code: 'transient', status, message: `The agent provider is temporarily unavailable, HTTP ${status}.` }
  return { _tag: 'Configuration', code: 'configuration', status, message: `The agent provider rejected the configured request, HTTP ${status}.`, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } }
}

/** A text-only transport. Repository content never becomes tools or executable instructions. */
export function createOpenAICompatibleProvider(configuration: OpenAICompatibleConfiguration, dependencies: ProviderDependencies = {}): Result<HttpAgentProvider, ProviderFailure> {
  if (typeof configuration.baseUrl !== 'string' || typeof configuration.model !== 'string' || !configuration.model.trim()
    || configuration.model.length > 200 || typeof configuration.apiKey !== 'string' || !configuration.apiKey.trim()
    || /[\r\n]/.test(configuration.apiKey)) {
    return configurationError('Configure an agent provider URL, model, and API key.')
  }
  const parsedUrl = (() => {
    try {
      return new URL(configuration.baseUrl)
    }
    catch {
      return null
    }
  })()
  if (!parsedUrl || parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash
    || (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsedUrl.hostname)))) {
    return configurationError('Use an HTTPS agent provider URL. Local HTTP endpoints are allowed.')
  }
  const timeoutMs = configuration.timeoutMs ?? 120_000
  const maxResponseBytes = configuration.maxResponseBytes ?? 262_144
  const maxInputCharacters = configuration.maxInputCharacters ?? 262_144
  if (!positiveInteger(timeoutMs, 1, 900_000) || !positiveInteger(maxResponseBytes, 1024, 4_194_304)
    || !positiveInteger(maxInputCharacters, 1024, 1_048_576)) {
    return configurationError('Agent provider limits are outside their supported ranges.')
  }
  const url = `${parsedUrl.toString().replace(/\/$/, '')}/chat/completions`
  const transport = dependencies.fetch ?? fetch
  const now = dependencies.now ?? (() => new Date())
  return success({
    id: 'openai-compatible',
    async generate(request) {
      if (!positiveInteger(request.maxOutputTokens, 1, 32_768) || !Array.isArray(request.messages)
        || request.messages.length < 1 || request.messages.length > 64
        || request.messages.some(message => !['system', 'user', 'assistant'].includes(message.role) || typeof message.content !== 'string')
        || request.messages.reduce((total, message) => total + message.content.length, 0) > maxInputCharacters) {
        return configurationError('The agent turn exceeds the message or token limits.')
      }
      if (request.signal.aborted)
        return fail({ _tag: 'Permanent', code: 'cancelled', message: 'The agent turn was cancelled.', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } })
      const controller = new AbortController()
      const cancel = () => controller.abort(request.signal.reason)
      request.signal.addEventListener('abort', cancel, { once: true })
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort(new Error('Agent provider timeout'))
      }, timeoutMs)
      timer.unref()
      const toolsEnabled = Array.isArray(request.tools) && request.tools.length > 0 && typeof request.onToolCall === 'function'
      const allowedToolNames = new Set((request.tools ?? []).map(tool => tool.name))
      const maxToolSteps = positiveInteger(request.maxToolSteps, 1, 24) ? request.maxToolSteps : 8
      const serializedTools = toolsEnabled
        ? request.tools!.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } }))
        : undefined
      const conversation: unknown[] = request.messages.map(message => ({ role: message.role, content: message.content }))
      let totalInput = 0
      let totalOutput = 0
      let remainingOutput = request.maxOutputTokens

      const result = await (async (): Promise<Result<AgentResponse, ProviderFailure>> => {
        for (let step = 0; step <= (toolsEnabled ? maxToolSteps : 0); step++) {
          if (request.signal.aborted)
            return fail({ _tag: 'Permanent', code: 'cancelled', message: 'The agent turn was cancelled.', usage: { inputTokens: totalInput, outputTokens: totalOutput, costUsd: null } })
          const payload: Record<string, unknown> = {
            model: configuration.model,
            messages: conversation,
            max_completion_tokens: remainingOutput,
            stream: false,
            store: false,
          }
          if (serializedTools && step < maxToolSteps)
            payload.tools = serializedTools
          const response = await transport(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'authorization': `Bearer ${configuration.apiKey}` },
            body: JSON.stringify(payload),
            redirect: 'error',
            credentials: 'omit',
            signal: controller.signal,
          })
          if (!response.ok) {
            await response.body?.cancel()
            const failure = statusFailure(response, now())
            return fail(totalInput > 0 || totalOutput > 0 ? { ...failure, usage: { inputTokens: totalInput, outputTokens: totalOutput, costUsd: null } } : failure)
          }
          const body = await readBody(response, maxResponseBytes)
          if (body._tag === 'Err')
            return body
          const parsed: unknown = (() => {
            try {
              return JSON.parse(body.value)
            }
            catch {
              return null
            }
          })()
          const choice = parseResponse(parsed, remainingOutput, toolsEnabled && step < maxToolSteps)
          if (choice._tag === 'Err') {
            const stepUsage = choice.error.usage
            const combined = stepUsage
              ? { inputTokens: totalInput + stepUsage.inputTokens, outputTokens: totalOutput + stepUsage.outputTokens, costUsd: null }
              : totalInput > 0 || totalOutput > 0 ? { inputTokens: totalInput, outputTokens: totalOutput, costUsd: null } : undefined
            return fail({ ...choice.error, ...(combined ? { usage: combined } : {}) })
          }
          if (choice.value._tag === 'Final') {
            totalInput += choice.value.response.usage.inputTokens
            totalOutput += choice.value.response.usage.outputTokens
            return success({
              text: choice.value.response.text,
              usage: { inputTokens: totalInput, outputTokens: totalOutput, costUsd: null },
            })
          }
          totalInput += choice.value.usage.inputTokens
          totalOutput += choice.value.usage.outputTokens
          remainingOutput = Math.max(1, request.maxOutputTokens - totalOutput)
          if (choice.value.calls.some(call => !allowedToolNames.has(call.name)))
            return fail({ _tag: 'Permanent', code: 'invalid-response', message: 'The agent provider requested an unregistered tool.', usage: { inputTokens: totalInput, outputTokens: totalOutput, costUsd: null } })
          conversation.push({ role: 'assistant', content: typeof choice.value.assistantMessage.content === 'string' ? choice.value.assistantMessage.content : null, tool_calls: choice.value.assistantMessage.tool_calls })
          for (const call of choice.value.calls) {
            const toolResult = await request.onToolCall!(call)
            conversation.push({ role: 'tool', tool_call_id: toolResult.callId, content: toolResult.content.slice(0, 65_536) })
          }
          if (JSON.stringify(conversation).length > maxInputCharacters)
            return fail({ _tag: 'Permanent', code: 'invalid-response', message: 'The tool conversation exceeded the configured input limit.', usage: { inputTokens: totalInput, outputTokens: totalOutput, costUsd: null } })
        }
        return fail({ _tag: 'Permanent', code: 'invalid-response', message: 'The agent provider exceeded its tool step limit without a final response.', usage: { inputTokens: totalInput, outputTokens: totalOutput, costUsd: null } })
      })().catch((): Result<AgentResponse, ProviderFailure> => {
        if (request.signal.aborted)
          return fail({ _tag: 'Permanent', code: 'cancelled', message: 'The agent turn was cancelled.' })
        if (timedOut)
          return fail({ _tag: 'Transient', code: 'timeout', message: 'The agent provider exceeded its time limit.' })
        return fail({ _tag: 'Transient', code: 'transient', message: 'The agent provider connection failed.' })
      })
      clearTimeout(timer)
      request.signal.removeEventListener('abort', cancel)
      return result
    },
  })
}
