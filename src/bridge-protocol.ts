import type { JsonObject, JsonValue, Result, Usage } from './types.ts'
import { err, isJsonValue, ok } from './types.ts'

export interface OpenAIChatToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export type OpenAIChatMessage
  = | { role: 'system', content: string, name?: string }
    | { role: 'user', content: string, name?: string }
    | { role: 'assistant', content: string | null, name?: string, tool_calls?: OpenAIChatToolCall[] }
    | { role: 'tool', content: string, tool_call_id: string, name?: string }

export interface OpenAIChatTool {
  type: 'function'
  function: {
    name: string
    description?: string
    parameters?: JsonObject
  }
}

export interface OpenAIChatRequest {
  model: string
  messages: OpenAIChatMessage[]
  max_completion_tokens?: number
  max_tokens?: number
  tools?: OpenAIChatTool[]
  temperature?: number
  stream?: false
  store?: boolean
}

export interface OpenAIChatResponse {
  [key: string]: JsonValue
  id: string
  object: 'chat.completion'
  created: number
  model: string
  choices: [
    {
      [key: string]: JsonValue
      index: 0
      finish_reason: 'stop'
      message: {
        [key: string]: JsonValue
        role: 'assistant'
        content: string
      }
    },
  ]
  usage: {
    [key: string]: JsonValue
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
  }
}

export interface FormatOpenAIChatResponseInput {
  id: string
  model: string
  text: string
  usage: Usage
  created?: number
}

export type BridgeProviderKind = 'claude' | 'codex' | 'agy' | 'acp' | 'ollama' | 'http'

export type BridgeCapability = 'chat' | 'review-job'

export interface BridgeProviderStatus {
  kind: BridgeProviderKind
  id: string
  ready: boolean
  detail?: string
}

export interface ReviewJobRequestPayload {
  repository: string
  pullRequestNumber: number
  headSha: string
  baseSha: string
  snapshot: JsonValue
  repoContext?: JsonValue
  projectValues?: JsonValue
  useGate?: boolean
  full?: boolean
  proofEnabled?: boolean
  model?: string
}

export interface ConversationJobRequestPayload {
  repository: string
  pullRequestNumber: number
  headSha: string
  baseSha: string
  snapshot: JsonValue
  conversation: JsonObject
  repoContext?: JsonValue
  model?: string
}

export type WorkerFrame
  = | { _tag: 'Hello', token: string, workerId: string, providerId: string, maxConcurrency: number, capabilities?: BridgeCapability[], providers?: BridgeProviderStatus[] }
    | { _tag: 'Ping', at?: number }
    | { _tag: 'Pong', at?: number }
    | { _tag: 'ChatResponse', jobId: string, status: number, body: JsonValue }
    | { _tag: 'ReviewJobResponse', jobId: string, status: number, body: JsonValue }
    | { _tag: 'ConversationJobResponse', jobId: string, status: number, body: JsonValue }

export type RelayFrame
  = | { _tag: 'Welcome', workerId: string }
    | { _tag: 'Ping', at?: number }
    | { _tag: 'Pong', at?: number }
    | { _tag: 'ChatRequest', jobId: string, body: OpenAIChatRequest }
    | { _tag: 'ChatCancel', jobId: string }
    | { _tag: 'ReviewJobRequest', jobId: string, payload: ReviewJobRequestPayload }
    | { _tag: 'ConversationJobRequest', jobId: string, payload: ConversationJobRequestPayload }
    | { _tag: 'JobCancel', jobId: string }
    | { _tag: 'Error', message: string }

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype
}

function isJsonObject(value: unknown): value is JsonObject {
  return isPlainRecord(value)
    && Object.entries(value).every(([key, entry]) => !PROTOTYPE_KEYS.has(key) && isJsonValue(entry))
}

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength
}

function isSafeIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function decodeRawJson(raw: unknown): Result<unknown> {
  if (typeof raw !== 'string')
    return ok(raw)
  try {
    return ok(JSON.parse(raw) as unknown)
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Bridge frame must be valid JSON.' })
  }
}

function parseTextContent(value: unknown): string | null {
  if (typeof value === 'string')
    return value
  if (!Array.isArray(value))
    return null
  const parts: string[] = []
  for (const part of value) {
    if (!isPlainRecord(part) || part.type !== 'text' || typeof part.text !== 'string')
      return null
    parts.push(part.text)
  }
  return parts.join('\n')
}

function parseToolCalls(value: unknown): Result<OpenAIChatToolCall[]> {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32)
    return err({ _tag: 'Configuration', message: 'Assistant tool_calls must be a non-empty array of at most 32 items.' })
  const calls: OpenAIChatToolCall[] = []
  for (const entry of value) {
    if (!isPlainRecord(entry)
      || !isNonEmptyString(entry.id, 128)
      || entry.type !== 'function'
      || !isPlainRecord(entry.function)
      || !isNonEmptyString(entry.function.name, 128)
      || typeof entry.function.arguments !== 'string') {
      return err({ _tag: 'Configuration', message: 'Each assistant tool_call must include id, type "function", name, and arguments.' })
    }
    calls.push({
      id: entry.id,
      type: 'function',
      function: {
        name: entry.function.name,
        arguments: entry.function.arguments,
      },
    })
  }
  return ok(calls)
}

function parseChatMessage(raw: unknown): Result<OpenAIChatMessage> {
  if (!isPlainRecord(raw))
    return err({ _tag: 'Configuration', message: 'Each chat message must be a JSON object.' })
  if (raw.name !== undefined && !isNonEmptyString(raw.name, 128))
    return err({ _tag: 'Configuration', message: 'Message name must be a non-empty string.' })
  const namePart = typeof raw.name === 'string' ? { name: raw.name } : {}

  if (raw.role === 'system' || raw.role === 'user') {
    const content = parseTextContent(raw.content)
    if (content === null)
      return err({ _tag: 'Configuration', message: `Message with role "${raw.role}" requires text content.` })
    return ok({ role: raw.role, content, ...namePart })
  }

  if (raw.role === 'assistant') {
    let toolCalls: OpenAIChatToolCall[] | undefined
    if (raw.tool_calls !== undefined && raw.tool_calls !== null) {
      const parsedCalls = parseToolCalls(raw.tool_calls)
      if (parsedCalls._tag === 'Err')
        return parsedCalls
      toolCalls = parsedCalls.value
    }
    if (raw.content === null || raw.content === undefined) {
      if (!toolCalls)
        return err({ _tag: 'Configuration', message: 'Assistant messages without tool_calls require string content.' })
      return ok({ role: 'assistant', content: null, ...namePart, tool_calls: toolCalls })
    }
    const content = parseTextContent(raw.content)
    if (content === null)
      return err({ _tag: 'Configuration', message: 'Assistant message content must be text or null.' })
    return ok({
      role: 'assistant',
      content,
      ...namePart,
      ...(toolCalls ? { tool_calls: toolCalls } : {}),
    })
  }

  if (raw.role === 'tool') {
    if (!isNonEmptyString(raw.tool_call_id, 128))
      return err({ _tag: 'Configuration', message: 'Tool messages require a non-empty tool_call_id.' })
    const content = parseTextContent(raw.content)
    if (content === null)
      return err({ _tag: 'Configuration', message: 'Tool messages require text content.' })
    return ok({ role: 'tool', content, tool_call_id: raw.tool_call_id, ...namePart })
  }

  return err({ _tag: 'Configuration', message: 'Chat message role must be system, user, assistant, or tool.' })
}

function parseChatTools(raw: unknown): Result<OpenAIChatTool[]> {
  if (!Array.isArray(raw) || raw.length > 64)
    return err({ _tag: 'Configuration', message: 'Tools must be an array of at most 64 function definitions.' })
  const tools: OpenAIChatTool[] = []
  for (const entry of raw) {
    if (!isPlainRecord(entry) || entry.type !== 'function' || !isPlainRecord(entry.function) || !isNonEmptyString(entry.function.name, 128))
      return err({ _tag: 'Configuration', message: 'Each tool must be a function definition with a name.' })
    if (entry.function.description !== undefined && (typeof entry.function.description !== 'string' || entry.function.description.length > 4096))
      return err({ _tag: 'Configuration', message: 'Tool description must be a bounded string.' })
    if (entry.function.parameters !== undefined && !isJsonObject(entry.function.parameters))
      return err({ _tag: 'Configuration', message: 'Tool parameters must be a valid JSON object.' })
    tools.push({
      type: 'function',
      function: {
        name: entry.function.name,
        ...(entry.function.description !== undefined ? { description: entry.function.description } : {}),
        ...(entry.function.parameters !== undefined ? { parameters: entry.function.parameters } : {}),
      },
    })
  }
  return ok(tools)
}

export function parseOpenAIChatRequest(raw: unknown): Result<OpenAIChatRequest> {
  if (!isPlainRecord(raw))
    return err({ _tag: 'Configuration', message: 'Chat request must be a JSON object.' })
  if (!isNonEmptyString(raw.model, 200))
    return err({ _tag: 'Configuration', message: 'Chat request requires a non-empty model name.' })
  if (!Array.isArray(raw.messages) || raw.messages.length < 1 || raw.messages.length > 128)
    return err({ _tag: 'Configuration', message: 'Chat request requires between 1 and 128 messages.' })

  const messages: OpenAIChatMessage[] = []
  for (const item of raw.messages) {
    const parsed = parseChatMessage(item)
    if (parsed._tag === 'Err')
      return parsed
    messages.push(parsed.value)
  }

  let maxCompletionTokens: number | undefined
  if (raw.max_completion_tokens !== undefined) {
    if (!isSafeIntInRange(raw.max_completion_tokens, 1, 1_000_000))
      return err({ _tag: 'Configuration', message: 'max_completion_tokens must be a positive integer.' })
    maxCompletionTokens = raw.max_completion_tokens
  }

  let maxTokens: number | undefined
  if (raw.max_tokens !== undefined) {
    if (!isSafeIntInRange(raw.max_tokens, 1, 1_000_000))
      return err({ _tag: 'Configuration', message: 'max_tokens must be a positive integer.' })
    maxTokens = raw.max_tokens
  }

  let tools: OpenAIChatTool[] | undefined
  if (raw.tools !== undefined) {
    const parsedTools = parseChatTools(raw.tools)
    if (parsedTools._tag === 'Err')
      return parsedTools
    tools = parsedTools.value
  }

  let temperature: number | undefined
  if (raw.temperature !== undefined) {
    if (typeof raw.temperature !== 'number' || !Number.isFinite(raw.temperature) || raw.temperature < 0 || raw.temperature > 2)
      return err({ _tag: 'Configuration', message: 'temperature must be a finite number between 0 and 2.' })
    temperature = raw.temperature
  }

  if (raw.stream !== undefined && raw.stream !== false)
    return err({ _tag: 'Configuration', message: 'Streaming chat completions are not supported by the bridge.' })

  let store: boolean | undefined
  if (raw.store !== undefined) {
    if (typeof raw.store !== 'boolean')
      return err({ _tag: 'Configuration', message: 'store must be a boolean.' })
    store = raw.store
  }

  return ok({
    model: raw.model,
    messages,
    ...(maxCompletionTokens !== undefined ? { max_completion_tokens: maxCompletionTokens } : {}),
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(raw.stream === false ? { stream: false as const } : {}),
    ...(store !== undefined ? { store } : {}),
  })
}

const BRIDGE_PROVIDER_KINDS = new Set<BridgeProviderKind>(['claude', 'codex', 'agy', 'acp', 'ollama', 'http'])
const BRIDGE_CAPABILITIES = new Set<BridgeCapability>(['chat', 'review-job'])
const COMMIT_SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i

export function parseBridgeCapabilities(raw: unknown): Result<BridgeCapability[]> {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8)
    return err({ _tag: 'Configuration', message: 'Invalid Hello capabilities list.' })
  const result: BridgeCapability[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !BRIDGE_CAPABILITIES.has(item as BridgeCapability))
      return err({ _tag: 'Configuration', message: 'Invalid Hello capabilities list.' })
    if (!result.includes(item as BridgeCapability))
      result.push(item as BridgeCapability)
  }
  return ok(result)
}

export function parseBridgeProviderStatuses(raw: unknown): Result<BridgeProviderStatus[]> {
  if (!Array.isArray(raw) || raw.length > 16)
    return err({ _tag: 'Configuration', message: 'Bridge providers must be an array of at most 16 entries.' })
  const parsed: BridgeProviderStatus[] = []
  for (const item of raw) {
    if (!isPlainRecord(item)
      || typeof item.kind !== 'string'
      || !BRIDGE_PROVIDER_KINDS.has(item.kind as BridgeProviderKind)
      || !isNonEmptyString(item.id, 128)
      || typeof item.ready !== 'boolean'
      || (item.detail !== undefined && (typeof item.detail !== 'string' || item.detail.length > 512))) {
      return err({ _tag: 'Configuration', message: 'Invalid bridge provider status entry.' })
    }
    parsed.push({
      kind: item.kind as BridgeProviderKind,
      id: item.id,
      ready: item.ready,
      ...(item.detail !== undefined ? { detail: item.detail } : {}),
    })
  }
  return ok(parsed)
}

export function parseReviewJobRequestPayload(raw: unknown): Result<ReviewJobRequestPayload> {
  if (!isPlainRecord(raw))
    return err({ _tag: 'Configuration', message: 'Review job payload must be a JSON object.' })
  if (!isNonEmptyString(raw.repository, 200) || !/^[^/\s]+\/[^/\s]+$/.test(raw.repository))
    return err({ _tag: 'Configuration', message: 'Review job requires a valid owner/repository.' })
  if (!isSafeIntInRange(raw.pullRequestNumber, 1, 10_000_000))
    return err({ _tag: 'Configuration', message: 'Review job requires a positive pullRequestNumber.' })
  if (typeof raw.headSha !== 'string' || !COMMIT_SHA_RE.test(raw.headSha) || typeof raw.baseSha !== 'string' || !COMMIT_SHA_RE.test(raw.baseSha))
    return err({ _tag: 'Configuration', message: 'Review job requires valid headSha and baseSha commit digests.' })
  if (!isJsonValue(raw.snapshot))
    return err({ _tag: 'Configuration', message: 'Review job requires a JSON snapshot.' })
  if (raw.repoContext !== undefined && !isJsonValue(raw.repoContext))
    return err({ _tag: 'Configuration', message: 'Review job repoContext must be valid JSON.' })
  if (raw.projectValues !== undefined && !isJsonValue(raw.projectValues))
    return err({ _tag: 'Configuration', message: 'Review job projectValues must be valid JSON.' })
  if (raw.useGate !== undefined && typeof raw.useGate !== 'boolean')
    return err({ _tag: 'Configuration', message: 'Review job useGate must be a boolean.' })
  if (raw.full !== undefined && typeof raw.full !== 'boolean')
    return err({ _tag: 'Configuration', message: 'Review job full must be a boolean.' })
  if (raw.proofEnabled !== undefined && typeof raw.proofEnabled !== 'boolean')
    return err({ _tag: 'Configuration', message: 'Review job proofEnabled must be a boolean.' })
  if (raw.model !== undefined && !isNonEmptyString(raw.model, 200))
    return err({ _tag: 'Configuration', message: 'Review job model must be a non-empty string.' })
  return ok({
    repository: raw.repository,
    pullRequestNumber: raw.pullRequestNumber,
    headSha: raw.headSha,
    baseSha: raw.baseSha,
    snapshot: raw.snapshot,
    ...(raw.repoContext !== undefined ? { repoContext: raw.repoContext } : {}),
    ...(raw.projectValues !== undefined ? { projectValues: raw.projectValues } : {}),
    ...(raw.useGate !== undefined ? { useGate: raw.useGate } : {}),
    ...(raw.full !== undefined ? { full: raw.full } : {}),
    ...(raw.proofEnabled !== undefined ? { proofEnabled: raw.proofEnabled } : {}),
    ...(raw.model !== undefined ? { model: raw.model } : {}),
  })
}

export function parseConversationJobRequestPayload(raw: unknown): Result<ConversationJobRequestPayload> {
  if (!isPlainRecord(raw))
    return err({ _tag: 'Configuration', message: 'Conversation job payload must be a JSON object.' })
  if (!isNonEmptyString(raw.repository, 200) || !/^[^/\s]+\/[^/\s]+$/.test(raw.repository))
    return err({ _tag: 'Configuration', message: 'Conversation job requires a valid owner/repository.' })
  if (!isSafeIntInRange(raw.pullRequestNumber, 1, 10_000_000))
    return err({ _tag: 'Configuration', message: 'Conversation job requires a positive pullRequestNumber.' })
  if (typeof raw.headSha !== 'string' || !COMMIT_SHA_RE.test(raw.headSha) || typeof raw.baseSha !== 'string' || !COMMIT_SHA_RE.test(raw.baseSha))
    return err({ _tag: 'Configuration', message: 'Conversation job requires valid headSha and baseSha commit digests.' })
  if (!isJsonValue(raw.snapshot))
    return err({ _tag: 'Configuration', message: 'Conversation job requires a JSON snapshot.' })
  if (!isJsonObject(raw.conversation)
    || !isSafeIntInRange(raw.conversation.commentId, 1, Number.MAX_SAFE_INTEGER)
    || !isNonEmptyString(raw.conversation.question, 8000)) {
    return err({ _tag: 'Configuration', message: 'Conversation job requires a conversation object with commentId and question.' })
  }
  if (raw.repoContext !== undefined && !isJsonValue(raw.repoContext))
    return err({ _tag: 'Configuration', message: 'Conversation job repoContext must be valid JSON.' })
  if (raw.model !== undefined && !isNonEmptyString(raw.model, 200))
    return err({ _tag: 'Configuration', message: 'Conversation job model must be a non-empty string.' })
  return ok({
    repository: raw.repository,
    pullRequestNumber: raw.pullRequestNumber,
    headSha: raw.headSha,
    baseSha: raw.baseSha,
    snapshot: raw.snapshot,
    conversation: raw.conversation,
    ...(raw.repoContext !== undefined ? { repoContext: raw.repoContext } : {}),
    ...(raw.model !== undefined ? { model: raw.model } : {}),
  })
}

export function parseWorkerFrame(raw: unknown): Result<WorkerFrame> {
  const decoded = decodeRawJson(raw)
  if (decoded._tag === 'Err')
    return decoded
  const value = decoded.value
  if (!isPlainRecord(value) || typeof value._tag !== 'string')
    return err({ _tag: 'Configuration', message: 'Worker frame must be a tagged JSON object.' })

  if (value._tag === 'Hello') {
    if (!isNonEmptyString(value.token, 512)
      || !isNonEmptyString(value.workerId, 128)
      || !isNonEmptyString(value.providerId, 128)
      || !isSafeIntInRange(value.maxConcurrency, 1, 64)) {
      return err({ _tag: 'Configuration', message: 'Invalid Hello frame payload.' })
    }
    let capabilities: BridgeCapability[] | undefined
    if (value.capabilities !== undefined) {
      const parsedCapabilities = parseBridgeCapabilities(value.capabilities)
      if (parsedCapabilities._tag === 'Err')
        return parsedCapabilities
      capabilities = parsedCapabilities.value
    }
    let providers: BridgeProviderStatus[] | undefined
    if (value.providers !== undefined) {
      const parsedProviders = parseBridgeProviderStatuses(value.providers)
      if (parsedProviders._tag === 'Err')
        return parsedProviders
      providers = parsedProviders.value
    }
    return ok({
      _tag: 'Hello',
      token: value.token,
      workerId: value.workerId,
      providerId: value.providerId,
      maxConcurrency: value.maxConcurrency,
      ...(capabilities !== undefined ? { capabilities } : {}),
      ...(providers !== undefined ? { providers } : {}),
    })
  }

  if (value._tag === 'Ping' || value._tag === 'Pong') {
    if (value.at !== undefined && (typeof value.at !== 'number' || !Number.isFinite(value.at) || value.at < 0))
      return err({ _tag: 'Configuration', message: `Invalid ${value._tag} frame payload.` })
    return ok({ _tag: value._tag, ...(value.at !== undefined ? { at: value.at } : {}) })
  }

  if (value._tag === 'ChatResponse' || value._tag === 'ReviewJobResponse' || value._tag === 'ConversationJobResponse') {
    if (!isNonEmptyString(value.jobId, 128)
      || !isSafeIntInRange(value.status, 100, 599)
      || !isJsonValue(value.body)) {
      return err({ _tag: 'Configuration', message: `Invalid ${value._tag} frame payload.` })
    }
    return ok({
      _tag: value._tag,
      jobId: value.jobId,
      status: value.status,
      body: value.body,
    })
  }

  return err({ _tag: 'Configuration', message: `Unsupported worker frame tag: ${value._tag}.` })
}

export function parseRelayFrame(raw: unknown): Result<RelayFrame> {
  const decoded = decodeRawJson(raw)
  if (decoded._tag === 'Err')
    return decoded
  const value = decoded.value
  if (!isPlainRecord(value) || typeof value._tag !== 'string')
    return err({ _tag: 'Configuration', message: 'Relay frame must be a tagged JSON object.' })

  if (value._tag === 'Welcome') {
    if (!isNonEmptyString(value.workerId, 128))
      return err({ _tag: 'Configuration', message: 'Invalid Welcome frame payload.' })
    return ok({ _tag: 'Welcome', workerId: value.workerId })
  }

  if (value._tag === 'Ping' || value._tag === 'Pong') {
    if (value.at !== undefined && (typeof value.at !== 'number' || !Number.isFinite(value.at) || value.at < 0))
      return err({ _tag: 'Configuration', message: `Invalid ${value._tag} frame payload.` })
    return ok({ _tag: value._tag, ...(value.at !== undefined ? { at: value.at } : {}) })
  }

  if (value._tag === 'ChatRequest') {
    if (!isNonEmptyString(value.jobId, 128))
      return err({ _tag: 'Configuration', message: 'Invalid ChatRequest jobId.' })
    const parsedBody = parseOpenAIChatRequest(value.body)
    if (parsedBody._tag === 'Err')
      return parsedBody
    return ok({ _tag: 'ChatRequest', jobId: value.jobId, body: parsedBody.value })
  }

  if (value._tag === 'ReviewJobRequest') {
    if (!isNonEmptyString(value.jobId, 128))
      return err({ _tag: 'Configuration', message: 'Invalid ReviewJobRequest jobId.' })
    const parsedPayload = parseReviewJobRequestPayload(value.payload)
    if (parsedPayload._tag === 'Err')
      return parsedPayload
    return ok({ _tag: 'ReviewJobRequest', jobId: value.jobId, payload: parsedPayload.value })
  }

  if (value._tag === 'ConversationJobRequest') {
    if (!isNonEmptyString(value.jobId, 128))
      return err({ _tag: 'Configuration', message: 'Invalid ConversationJobRequest jobId.' })
    const parsedPayload = parseConversationJobRequestPayload(value.payload)
    if (parsedPayload._tag === 'Err')
      return parsedPayload
    return ok({ _tag: 'ConversationJobRequest', jobId: value.jobId, payload: parsedPayload.value })
  }

  if (value._tag === 'ChatCancel' || value._tag === 'JobCancel') {
    if (!isNonEmptyString(value.jobId, 128))
      return err({ _tag: 'Configuration', message: `Invalid ${value._tag} jobId.` })
    return ok({ _tag: value._tag, jobId: value.jobId })
  }

  if (value._tag === 'Error') {
    if (typeof value.message !== 'string' || value.message.length > 2048)
      return err({ _tag: 'Configuration', message: 'Invalid Error frame payload.' })
    return ok({ _tag: 'Error', message: value.message })
  }

  return err({ _tag: 'Configuration', message: `Unsupported relay frame tag: ${value._tag}.` })
}

export function formatOpenAIChatResponse(input: FormatOpenAIChatResponseInput): OpenAIChatResponse {
  const promptTokens = Math.max(0, Math.trunc(input.usage.inputTokens))
  const completionTokens = Math.max(0, Math.trunc(input.usage.outputTokens))
  const created = input.created ?? Math.floor(Date.now() / 1000)
  return {
    id: input.id,
    object: 'chat.completion',
    created,
    model: input.model,
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        message: {
          role: 'assistant',
          content: input.text,
        },
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  }
}

export function formatOpenAIError(message: string, type: string): { error: { message: string, type: string } } {
  return { error: { message, type } }
}
