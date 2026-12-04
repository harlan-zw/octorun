import { DurableObject } from 'cloudflare:workers'

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export interface JsonObject { [key: string]: JsonValue }

export type Result<T, E>
  = | { _tag: 'Ok', value: T }
    | { _tag: 'Err', error: E }

const ok = <T>(value: T): Result<T, never> => ({ _tag: 'Ok', value })
const err = <E>(error: E): Result<never, E> => ({ _tag: 'Err', error })

export interface Env {
  BRIDGE_RELAY: DurableObjectNamespace<BridgeRelay>
  OCTORUN_CLIENT_TOKEN?: string
  OCTORUN_BRIDGE_SECRET?: string
  WAIT_FOR_WORKER_MS?: string
  JOB_TIMEOUT_MS?: string
  FALLBACK_BASE_URL?: string
  FALLBACK_API_KEY?: string
  FALLBACK_MODEL?: string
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

type WorkerAttachment
  = | { authenticated: false }
    | {
      authenticated: true
      workerId: string
      providerId: string
      maxConcurrency: number
      capabilities: BridgeCapability[]
      providers: BridgeProviderStatus[]
    }

type AuthenticatedAttachment = Extract<WorkerAttachment, { authenticated: true }>

type WorkerToRelayMessage
  = | {
    _tag: 'Hello'
    token: string
    workerId: string
    providerId: string
    maxConcurrency: number
    capabilities?: BridgeCapability[]
    providers?: BridgeProviderStatus[]
  }
  | { _tag: 'Ping' }
  | { _tag: 'Pong' }
  | { _tag: 'ChatResponse', jobId: string, status: number, body: JsonValue }
  | { _tag: 'ReviewJobResponse', jobId: string, status: number, body: JsonValue }
  | { _tag: 'ConversationJobResponse', jobId: string, status: number, body: JsonValue }

type RelayToWorkerMessage
  = | { _tag: 'Welcome', workerId: string }
    | { _tag: 'Pong' }
    | { _tag: 'ChatRequest', jobId: string, body: JsonObject }
    | { _tag: 'ChatCancel', jobId: string }
    | { _tag: 'ReviewJobRequest', jobId: string, payload: ReviewJobRequestPayload }
    | { _tag: 'ConversationJobRequest', jobId: string, payload: ConversationJobRequestPayload }
    | { _tag: 'JobCancel', jobId: string }
    | { _tag: 'Error', message: string }

type DispatchRequest
  = | { _tag: 'Chat', body: JsonObject }
    | { _tag: 'ReviewJob', payload: ReviewJobRequestPayload }
    | { _tag: 'ConversationJob', payload: ConversationJobRequestPayload }

type JobOutcome
  = | { _tag: 'Completed', status: number, body: JsonValue }
    | { _tag: 'TimedOut' }
    | { _tag: 'ClientAborted' }
    | { _tag: 'WorkerDisconnected', reason: string }

type ReadBodyError
  = | { _tag: 'PayloadTooLarge' }
    | { _tag: 'InvalidJson', message: string }
    | { _tag: 'ReadFailed', message: string }

interface PendingJob {
  readonly jobId: string
  readonly kind: DispatchRequest['_tag']
  readonly worker: WebSocket
  readonly resolve: (outcome: JobOutcome) => void
  readonly cleanup: () => void
}

interface WorkerCandidate {
  readonly socket: WebSocket
  readonly attachment: AuthenticatedAttachment
  readonly active: number
}

const MAX_BODY_BYTES = 2 * 1024 * 1024
const DEFAULT_WAIT_FOR_WORKER_MS = 15_000
const DEFAULT_JOB_TIMEOUT_MS = 300_000
const DEFAULT_POOL_NAME = 'default'
const POOL_NAME_PATTERN = /^[\w.-]{1,64}$/
const UNAUTHORIZED_CLOSE_CODE = 4001
const RETRY_AFTER_SECONDS = '30'

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw)
    return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 1)
    return fallback
  return Math.floor(parsed)
}

function parsePoolName(header: string | null): Result<string, string> {
  if (header === null)
    return ok(DEFAULT_POOL_NAME)
  const trimmed = header.trim()
  if (trimmed.length === 0)
    return ok(DEFAULT_POOL_NAME)
  if (!POOL_NAME_PATTERN.test(trimmed))
    return err('Invalid X-Octorun-Pool header. Use 1 to 64 letters, digits, dots, underscores, or hyphens.')
  return ok(trimmed)
}

function parseBearerToken(header: string | null): string | null {
  if (!header)
    return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1] ?? null
}

const BRIDGE_PROVIDER_KINDS = new Set<BridgeProviderKind>(['claude', 'codex', 'agy', 'acp', 'ollama', 'http'])
const BRIDGE_CAPABILITIES = new Set<BridgeCapability>(['chat', 'review-job'])
const COMMIT_SHA_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i

function parseCapabilities(raw: unknown): Result<BridgeCapability[], string> {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8)
    return err('Hello capabilities must be an array of 1 to 8 entries.')
  const result: BridgeCapability[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !BRIDGE_CAPABILITIES.has(item as BridgeCapability))
      return err('Invalid Hello capabilities list.')
    if (!result.includes(item as BridgeCapability))
      result.push(item as BridgeCapability)
  }
  return ok(result)
}

function parseBridgeProviderStatuses(raw: unknown): Result<BridgeProviderStatus[], string> {
  if (!Array.isArray(raw) || raw.length > 16)
    return err('Bridge providers must be an array of at most 16 entries.')
  const parsed: BridgeProviderStatus[] = []
  for (const item of raw) {
    if (!isPlainObject(item)
      || typeof item.kind !== 'string'
      || !BRIDGE_PROVIDER_KINDS.has(item.kind as BridgeProviderKind)
      || !isNonEmptyString(item.id)
      || item.id.length > 128
      || typeof item.ready !== 'boolean'
      || (item.detail !== undefined && (typeof item.detail !== 'string' || item.detail.length > 512))) {
      return err('Invalid bridge provider status entry.')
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

function parseReviewJobRequestPayload(raw: JsonObject): Result<ReviewJobRequestPayload, string> {
  if (!isNonEmptyString(raw.repository) || raw.repository.length > 200 || !/^[^/\s]+\/[^/\s]+$/.test(raw.repository))
    return err('Review job requires a valid owner/repository.')
  if (typeof raw.pullRequestNumber !== 'number' || !Number.isSafeInteger(raw.pullRequestNumber) || raw.pullRequestNumber < 1 || raw.pullRequestNumber > 10_000_000)
    return err('Review job requires a positive pullRequestNumber.')
  if (typeof raw.headSha !== 'string' || !COMMIT_SHA_PATTERN.test(raw.headSha) || typeof raw.baseSha !== 'string' || !COMMIT_SHA_PATTERN.test(raw.baseSha))
    return err('Review job requires valid headSha and baseSha commit digests.')
  if (raw.snapshot === undefined)
    return err('Review job requires a JSON snapshot.')
  if (raw.useGate !== undefined && typeof raw.useGate !== 'boolean')
    return err('Review job useGate must be a boolean.')
  if (raw.full !== undefined && typeof raw.full !== 'boolean')
    return err('Review job full must be a boolean.')
  if (raw.model !== undefined && (!isNonEmptyString(raw.model) || raw.model.length > 200))
    return err('Review job model must be a non-empty string.')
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
    ...(raw.model !== undefined ? { model: raw.model } : {}),
  })
}

function parseConversationJobRequestPayload(raw: JsonObject): Result<ConversationJobRequestPayload, string> {
  if (!isNonEmptyString(raw.repository) || raw.repository.length > 200 || !/^[^/\s]+\/[^/\s]+$/.test(raw.repository))
    return err('Conversation job requires a valid owner/repository.')
  if (typeof raw.pullRequestNumber !== 'number' || !Number.isSafeInteger(raw.pullRequestNumber) || raw.pullRequestNumber < 1 || raw.pullRequestNumber > 10_000_000)
    return err('Conversation job requires a positive pullRequestNumber.')
  if (typeof raw.headSha !== 'string' || !COMMIT_SHA_PATTERN.test(raw.headSha) || typeof raw.baseSha !== 'string' || !COMMIT_SHA_PATTERN.test(raw.baseSha))
    return err('Conversation job requires valid headSha and baseSha commit digests.')
  if (raw.snapshot === undefined)
    return err('Conversation job requires a JSON snapshot.')
  if (!isPlainObject(raw.conversation)
    || typeof raw.conversation.commentId !== 'number'
    || !Number.isSafeInteger(raw.conversation.commentId)
    || raw.conversation.commentId < 1
    || !isNonEmptyString(raw.conversation.question)
    || raw.conversation.question.length > 8000) {
    return err('Conversation job requires a conversation object with commentId and question.')
  }
  if (raw.model !== undefined && (!isNonEmptyString(raw.model) || raw.model.length > 200))
    return err('Conversation job model must be a non-empty string.')
  return ok({
    repository: raw.repository,
    pullRequestNumber: raw.pullRequestNumber,
    headSha: raw.headSha,
    baseSha: raw.baseSha,
    snapshot: raw.snapshot,
    conversation: raw.conversation as JsonObject,
    ...(raw.repoContext !== undefined ? { repoContext: raw.repoContext } : {}),
    ...(raw.model !== undefined ? { model: raw.model } : {}),
  })
}

function aggregateProviders(lists: Iterable<readonly BridgeProviderStatus[]>): BridgeProviderStatus[] {
  const byKey = new Map<string, BridgeProviderStatus>()
  for (const list of lists) {
    for (const provider of list) {
      const key = `${provider.kind}:${provider.id}`
      const existing = byKey.get(key)
      if (!existing || (!existing.ready && provider.ready))
        byKey.set(key, provider)
    }
  }
  return [...byKey.values()]
}

function providerStatusToJson(provider: BridgeProviderStatus): JsonObject {
  return {
    kind: provider.kind,
    id: provider.id,
    ready: provider.ready,
    ...(provider.detail !== undefined ? { detail: provider.detail } : {}),
  }
}

function parseWorkerAttachment(raw: unknown): WorkerAttachment {
  if (!isPlainObject(raw) || raw.authenticated !== true)
    return { authenticated: false }
  if (!isNonEmptyString(raw.workerId) || !isNonEmptyString(raw.providerId) || !isPositiveInteger(raw.maxConcurrency))
    return { authenticated: false }
  const parsedCaps = raw.capabilities !== undefined ? parseCapabilities(raw.capabilities) : null
  const capabilities: BridgeCapability[] = parsedCaps && parsedCaps._tag === 'Ok' ? parsedCaps.value : ['chat']
  const parsedProviders = raw.providers !== undefined ? parseBridgeProviderStatuses(raw.providers) : null
  const providers: BridgeProviderStatus[] = parsedProviders && parsedProviders._tag === 'Ok' ? parsedProviders.value : []
  return {
    authenticated: true,
    workerId: raw.workerId,
    providerId: raw.providerId,
    maxConcurrency: raw.maxConcurrency,
    capabilities,
    providers,
  }
}

function parseWorkerMessage(raw: string): Result<WorkerToRelayMessage, string> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    return err('Message must be valid JSON.')
  }

  if (!isPlainObject(parsed) || typeof parsed._tag !== 'string')
    return err('Message must be a JSON object with a _tag field.')

  switch (parsed._tag) {
    case 'Hello': {
      if (typeof parsed.token !== 'string' || parsed.token.length === 0)
        return err('Hello requires a non-empty token.')
      if (!isNonEmptyString(parsed.workerId))
        return err('Hello requires a non-empty workerId.')
      if (!isNonEmptyString(parsed.providerId))
        return err('Hello requires a non-empty providerId.')
      if (!isPositiveInteger(parsed.maxConcurrency))
        return err('Hello requires a positive integer maxConcurrency.')
      let capabilities: BridgeCapability[] | undefined
      if (parsed.capabilities !== undefined) {
        const parsedCaps = parseCapabilities(parsed.capabilities)
        if (parsedCaps._tag === 'Err')
          return parsedCaps
        capabilities = parsedCaps.value
      }
      let providers: BridgeProviderStatus[] | undefined
      if (parsed.providers !== undefined) {
        const parsedProviders = parseBridgeProviderStatuses(parsed.providers)
        if (parsedProviders._tag === 'Err')
          return parsedProviders
        providers = parsedProviders.value
      }
      return ok({
        _tag: 'Hello',
        token: parsed.token,
        workerId: parsed.workerId,
        providerId: parsed.providerId,
        maxConcurrency: parsed.maxConcurrency,
        ...(capabilities !== undefined ? { capabilities } : {}),
        ...(providers !== undefined ? { providers } : {}),
      })
    }
    case 'Ping':
      return ok({ _tag: 'Ping' })
    case 'Pong':
      return ok({ _tag: 'Pong' })
    case 'ChatResponse':
    case 'ReviewJobResponse':
    case 'ConversationJobResponse': {
      if (!isNonEmptyString(parsed.jobId))
        return err(`${parsed._tag} requires a non-empty jobId.`)
      if (typeof parsed.status !== 'number' || !Number.isInteger(parsed.status) || parsed.status < 100 || parsed.status > 599)
        return err(`${parsed._tag} requires a valid HTTP status code.`)
      if (parsed.body === undefined)
        return err(`${parsed._tag} requires a body field.`)
      return ok({
        _tag: parsed._tag,
        jobId: parsed.jobId,
        status: parsed.status,
        body: parsed.body as JsonValue,
      })
    }
    default:
      return err(`Unknown message tag: ${parsed._tag}`)
  }
}

function selectIdleWorker(candidates: readonly WorkerCandidate[], capability: BridgeCapability): WorkerCandidate | null {
  let selected: WorkerCandidate | null = null
  let selectedLoad = Number.POSITIVE_INFINITY

  for (const candidate of candidates) {
    if (!candidate.attachment.capabilities.includes(capability))
      continue
    if (candidate.active >= candidate.attachment.maxConcurrency)
      continue
    const load = candidate.active / candidate.attachment.maxConcurrency
    if (load < selectedLoad) {
      selected = candidate
      selectedLoad = load
    }
  }

  return selected
}

async function timingSafeTokenEqual(provided: string, expected: string): Promise<boolean> {
  if (expected.length === 0)
    return false
  const [aBuf, bBuf] = await Promise.all([
    crypto.subtle.digest('SHA-256', textEncoder.encode(provided)),
    crypto.subtle.digest('SHA-256', textEncoder.encode(expected)),
  ])
  const a = new Uint8Array(aBuf)
  const b = new Uint8Array(bBuf)
  let diff = a.length ^ b.length
  for (let i = 0; i < a.length; i++)
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  return diff === 0
}

async function readBoundedJsonObject(request: Request, maxBytes: number): Promise<Result<JsonObject, ReadBodyError>> {
  const contentLengthHeader = request.headers.get('content-length')
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes)
      return err({ _tag: 'PayloadTooLarge' })
  }

  if (!request.body)
    return err({ _tag: 'InvalidJson', message: 'Request body is required.' })

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        // Cancel remaining body stream when payload exceeds limit; cancel errors are ignorable.
        await reader.cancel().catch(() => {})
        return err({ _tag: 'PayloadTooLarge' })
      }
      chunks.push(value)
    }
  }
  catch (cause) {
    return err({
      _tag: 'ReadFailed',
      message: cause instanceof Error ? cause.message : 'Failed to read request body.',
    })
  }
  finally {
    reader.releaseLock()
  }

  const combined = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(textDecoder.decode(combined))
  }
  catch {
    return err({ _tag: 'InvalidJson', message: 'Request body must be valid JSON.' })
  }

  if (!isPlainObject(parsed))
    return err({ _tag: 'InvalidJson', message: 'Request body must be a JSON object.' })

  return ok(parsed as JsonObject)
}

function validateChatRequestBody(body: JsonObject): Result<JsonObject, string> {
  if (!isNonEmptyString(body.model))
    return err('Chat request requires a non-empty model name.')
  if (!Array.isArray(body.messages) || body.messages.length === 0)
    return err('Chat request requires a non-empty messages array.')
  if (body.stream !== undefined && body.stream !== false)
    return err('Streaming chat completions are not supported by the relay.')
  return ok(body)
}

function jsonResponse(body: JsonValue, status: number, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers(extraHeaders)
  headers.set('content-type', 'application/json; charset=utf-8')
  return new Response(JSON.stringify(body), { status, headers })
}

function errorResponse(status: number, type: string, message: string, extraHeaders?: Record<string, string>): Response {
  return jsonResponse({ error: { message, type } }, status, extraHeaders)
}

function chatResultToResponse(status: number, body: JsonValue): Response {
  if (status === 204 || status === 304)
    return new Response(null, { status })
  const serialized = typeof body === 'string' ? body : JSON.stringify(body)
  return new Response(serialized, {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

function normalizeCloseCode(code: number): number {
  if (code === 1000 || (code >= 3000 && code <= 4999))
    return code
  return 1000
}

function safeClose(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(normalizeCloseCode(code), reason.slice(0, 120))
  }
  catch {
    // Socket is already closing or closed; close cleanup error is ignorable.
  }
}

function sendMessage(ws: WebSocket, message: RelayToWorkerMessage): boolean {
  try {
    ws.send(JSON.stringify(message))
    return true
  }
  catch {
    return false
  }
}

export class BridgeRelay extends DurableObject<Env> {
  private readonly pendingJobs = new Map<string, PendingJob>()
  private readonly activeJobsBySocket = new Map<WebSocket, Set<string>>()
  private readonly workerWaiters = new Set<() => void>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    // Reply to exact Ping frames without waking the Durable Object from hibernation.
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('{"_tag":"Ping"}', '{"_tag":"Pong"}'),
    )
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === '/health') {
      if (request.method !== 'GET')
        return errorResponse(405, 'invalid_request_error', 'Method not allowed.', { allow: 'GET' })
      const workers = this.listAuthenticatedWorkers()
      return jsonResponse({
        ok: true,
        connectedWorkers: workers.length,
        activeJobs: this.pendingJobs.size,
        providers: aggregateProviders(workers.map(worker => worker.attachment.providers)).map(providerStatusToJson),
      }, 200)
    }

    if (url.pathname === '/worker/connect') {
      if (request.method !== 'GET')
        return errorResponse(405, 'invalid_request_error', 'Method not allowed.', { allow: 'GET' })
      return this.handleWorkerConnect(request)
    }

    if (url.pathname === '/v1/chat/completions') {
      if (request.method !== 'POST')
        return errorResponse(405, 'invalid_request_error', 'Method not allowed.', { allow: 'POST' })
      return this.handleChatCompletions(request)
    }

    if (url.pathname === '/v1/jobs/review') {
      if (request.method !== 'POST')
        return errorResponse(405, 'invalid_request_error', 'Method not allowed.', { allow: 'POST' })
      return this.handleReviewJob(request)
    }

    if (url.pathname === '/v1/jobs/conversation') {
      if (request.method !== 'POST')
        return errorResponse(405, 'invalid_request_error', 'Method not allowed.', { allow: 'POST' })
      return this.handleConversationJob(request)
    }

    return errorResponse(404, 'not_found', 'Not found.')
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const raw = typeof message === 'string' ? message : textDecoder.decode(message)
    const attachment = parseWorkerAttachment(ws.deserializeAttachment())
    const parsed = parseWorkerMessage(raw)

    if (!attachment.authenticated) {
      if (parsed._tag === 'Err' || parsed.value._tag !== 'Hello') {
        const reason = parsed._tag === 'Err' ? parsed.error : 'Expected Hello handshake.'
        sendMessage(ws, { _tag: 'Error', message: reason })
        safeClose(ws, UNAUTHORIZED_CLOSE_CODE, reason)
        return
      }

      const secret = this.env.OCTORUN_BRIDGE_SECRET ?? ''
      const valid = await timingSafeTokenEqual(parsed.value.token, secret)
      if (!valid) {
        sendMessage(ws, { _tag: 'Error', message: 'Invalid bridge secret.' })
        safeClose(ws, UNAUTHORIZED_CLOSE_CODE, 'Invalid bridge secret.')
        return
      }

      const authenticatedAttachment: WorkerAttachment = {
        authenticated: true,
        workerId: parsed.value.workerId,
        providerId: parsed.value.providerId,
        maxConcurrency: parsed.value.maxConcurrency,
        capabilities: parsed.value.capabilities ?? ['chat'],
        providers: parsed.value.providers ?? [],
      }
      ws.serializeAttachment(authenticatedAttachment)

      if (!sendMessage(ws, { _tag: 'Welcome', workerId: parsed.value.workerId })) {
        safeClose(ws, 1011, 'Failed to send Welcome.')
        return
      }

      this.notifyWorkerWaiters()
      return
    }

    if (parsed._tag === 'Err')
      return

    switch (parsed.value._tag) {
      case 'Ping':
        sendMessage(ws, { _tag: 'Pong' })
        return
      case 'Pong':
      case 'Hello':
        return
      case 'ChatResponse':
      case 'ReviewJobResponse':
      case 'ConversationJobResponse': {
        const pending = this.pendingJobs.get(parsed.value.jobId)
        const expectedKind: DispatchRequest['_tag'] = parsed.value._tag === 'ChatResponse'
          ? 'Chat'
          : parsed.value._tag === 'ReviewJobResponse'
            ? 'ReviewJob'
            : 'ConversationJob'
        if (!pending || pending.kind !== expectedKind || pending.worker !== ws)
          return
        this.unregisterJob(pending.jobId, ws)
        pending.cleanup()
        pending.resolve({
          _tag: 'Completed',
          status: parsed.value.status,
          body: parsed.value.body,
        })
        this.notifyWorkerWaiters()
      }
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.failJobsForSocket(ws, reason || 'Worker WebSocket closed.', false)
    safeClose(ws, code, reason)
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.failJobsForSocket(ws, 'Worker WebSocket error.', true)
    safeClose(ws, 1011, 'WebSocket error.')
  }

  private handleWorkerConnect(request: Request): Response {
    const upgrade = request.headers.get('upgrade')
    if (upgrade?.toLowerCase() !== 'websocket')
      return errorResponse(426, 'invalid_request_error', 'Expected WebSocket upgrade.')

    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]

    this.ctx.acceptWebSocket(server)
    server.serializeAttachment({ authenticated: false } satisfies WorkerAttachment)

    return new Response(null, { status: 101, webSocket: client })
  }

  private async handleChatCompletions(request: Request): Promise<Response> {
    const bearer = parseBearerToken(request.headers.get('authorization'))
    const expectedToken = this.env.OCTORUN_CLIENT_TOKEN ?? ''
    if (!bearer || !(await timingSafeTokenEqual(bearer, expectedToken)))
      return errorResponse(401, 'authentication_error', 'Invalid or missing bearer token.')

    const bodyResult = await readBoundedJsonObject(request, MAX_BODY_BYTES)
    if (bodyResult._tag === 'Err') {
      switch (bodyResult.error._tag) {
        case 'PayloadTooLarge':
          return errorResponse(413, 'invalid_request_error', 'Request body exceeds 2 MiB limit.')
        case 'InvalidJson':
          return errorResponse(400, 'invalid_request_error', bodyResult.error.message)
        case 'ReadFailed':
          return errorResponse(400, 'invalid_request_error', bodyResult.error.message)
      }
    }

    const validatedBody = validateChatRequestBody(bodyResult.value)
    if (validatedBody._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', validatedBody.error)

    const waitMs = parsePositiveInt(this.env.WAIT_FOR_WORKER_MS, DEFAULT_WAIT_FOR_WORKER_MS)
    const jobTimeoutMs = parsePositiveInt(this.env.JOB_TIMEOUT_MS, DEFAULT_JOB_TIMEOUT_MS)
    const waitDeadline = Date.now() + waitMs

    const dispatched = await this.acquireAndDispatch({ _tag: 'Chat', body: validatedBody.value }, 'chat', waitDeadline, jobTimeoutMs, request.signal)

    if (dispatched === null) {
      if (request.signal.aborted)
        return errorResponse(499, 'client_closed_request', 'Client closed the request before dispatch.')
      return this.handleNoWorkerAvailable(validatedBody.value, jobTimeoutMs, request.signal)
    }

    const outcome = await dispatched
    switch (outcome._tag) {
      case 'Completed':
        return chatResultToResponse(outcome.status, outcome.body)
      case 'TimedOut':
        return errorResponse(504, 'timeout_error', 'Bridge worker timed out before responding.')
      case 'ClientAborted':
        return errorResponse(499, 'client_closed_request', 'Client closed the request.')
      case 'WorkerDisconnected':
        return errorResponse(502, 'bad_gateway', `Bridge worker disconnected: ${outcome.reason}`)
    }
  }

  private async handleReviewJob(request: Request): Promise<Response> {
    const bearer = parseBearerToken(request.headers.get('authorization'))
    const expectedToken = this.env.OCTORUN_CLIENT_TOKEN ?? ''
    if (!bearer || !(await timingSafeTokenEqual(bearer, expectedToken)))
      return errorResponse(401, 'authentication_error', 'Invalid or missing bearer token.')

    const bodyResult = await readBoundedJsonObject(request, MAX_BODY_BYTES)
    if (bodyResult._tag === 'Err') {
      switch (bodyResult.error._tag) {
        case 'PayloadTooLarge':
          return errorResponse(413, 'invalid_request_error', 'Request body exceeds 2 MiB limit.')
        case 'InvalidJson':
          return errorResponse(400, 'invalid_request_error', bodyResult.error.message)
        case 'ReadFailed':
          return errorResponse(400, 'invalid_request_error', bodyResult.error.message)
      }
    }

    const validatedPayload = parseReviewJobRequestPayload(bodyResult.value)
    if (validatedPayload._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', validatedPayload.error)

    const waitMs = parsePositiveInt(this.env.WAIT_FOR_WORKER_MS, DEFAULT_WAIT_FOR_WORKER_MS)
    const jobTimeoutMs = parsePositiveInt(this.env.JOB_TIMEOUT_MS, DEFAULT_JOB_TIMEOUT_MS)
    const waitDeadline = Date.now() + waitMs

    const dispatched = await this.acquireAndDispatch({ _tag: 'ReviewJob', payload: validatedPayload.value }, 'review-job', waitDeadline, jobTimeoutMs, request.signal)

    if (dispatched === null) {
      if (request.signal.aborted)
        return errorResponse(499, 'client_closed_request', 'Client closed the request before dispatch.')
      return errorResponse(
        503,
        'worker_unavailable',
        'No local Octorun review worker is online.',
        { 'retry-after': RETRY_AFTER_SECONDS },
      )
    }

    const outcome = await dispatched
    switch (outcome._tag) {
      case 'Completed':
        return chatResultToResponse(outcome.status, outcome.body)
      case 'TimedOut':
        return errorResponse(504, 'timeout_error', 'Bridge worker timed out before responding.')
      case 'ClientAborted':
        return errorResponse(499, 'client_closed_request', 'Client closed the request.')
      case 'WorkerDisconnected':
        return errorResponse(502, 'bad_gateway', `Bridge worker disconnected: ${outcome.reason}`)
    }
  }

  private async handleConversationJob(request: Request): Promise<Response> {
    const bearer = parseBearerToken(request.headers.get('authorization'))
    const expectedToken = this.env.OCTORUN_CLIENT_TOKEN ?? ''
    if (!bearer || !(await timingSafeTokenEqual(bearer, expectedToken)))
      return errorResponse(401, 'authentication_error', 'Invalid or missing bearer token.')

    const bodyResult = await readBoundedJsonObject(request, MAX_BODY_BYTES)
    if (bodyResult._tag === 'Err') {
      switch (bodyResult.error._tag) {
        case 'PayloadTooLarge':
          return errorResponse(413, 'invalid_request_error', 'Request body exceeds 2 MiB limit.')
        case 'InvalidJson':
          return errorResponse(400, 'invalid_request_error', bodyResult.error.message)
        case 'ReadFailed':
          return errorResponse(400, 'invalid_request_error', bodyResult.error.message)
      }
    }

    const validatedPayload = parseConversationJobRequestPayload(bodyResult.value)
    if (validatedPayload._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', validatedPayload.error)

    const waitMs = parsePositiveInt(this.env.WAIT_FOR_WORKER_MS, DEFAULT_WAIT_FOR_WORKER_MS)
    const jobTimeoutMs = parsePositiveInt(this.env.JOB_TIMEOUT_MS, DEFAULT_JOB_TIMEOUT_MS)
    const waitDeadline = Date.now() + waitMs

    const dispatched = await this.acquireAndDispatch({ _tag: 'ConversationJob', payload: validatedPayload.value }, 'review-job', waitDeadline, jobTimeoutMs, request.signal)

    if (dispatched === null) {
      if (request.signal.aborted)
        return errorResponse(499, 'client_closed_request', 'Client closed the request before dispatch.')
      return errorResponse(
        503,
        'worker_unavailable',
        'No local Octorun review worker is online.',
        { 'retry-after': RETRY_AFTER_SECONDS },
      )
    }

    const outcome = await dispatched
    switch (outcome._tag) {
      case 'Completed':
        return chatResultToResponse(outcome.status, outcome.body)
      case 'TimedOut':
        return errorResponse(504, 'timeout_error', 'Bridge worker timed out before responding.')
      case 'ClientAborted':
        return errorResponse(499, 'client_closed_request', 'Client closed the request.')
      case 'WorkerDisconnected':
        return errorResponse(502, 'bad_gateway', `Bridge worker disconnected: ${outcome.reason}`)
    }
  }

  private async acquireAndDispatch(
    dispatchRequest: DispatchRequest,
    capability: BridgeCapability,
    waitDeadline: number,
    jobTimeoutMs: number,
    signal: AbortSignal,
  ): Promise<Promise<JobOutcome> | null> {
    while (!signal.aborted) {
      const candidate = selectIdleWorker(this.listAuthenticatedWorkers(), capability)
      if (candidate !== null) {
        // Reserve the slot synchronously before sending so concurrent requests cannot oversubscribe.
        const dispatched = this.tryDispatchToWorker(candidate.socket, dispatchRequest, jobTimeoutMs, signal)
        if (dispatched !== null)
          return dispatched
        // Socket failed synchronously on send; close it and try another worker immediately.
        const frameName = dispatchRequest._tag === 'Chat'
          ? 'ChatRequest'
          : dispatchRequest._tag === 'ReviewJob'
            ? 'ReviewJobRequest'
            : 'ConversationJobRequest'
        safeClose(candidate.socket, 1011, `Failed to send ${frameName}.`)
        continue
      }

      const remainingMs = waitDeadline - Date.now()
      if (remainingMs <= 0)
        return null

      await this.waitForWorkerSignal(remainingMs, signal)
    }

    return null
  }

  private tryDispatchToWorker(
    worker: WebSocket,
    dispatchRequest: DispatchRequest,
    jobTimeoutMs: number,
    signal: AbortSignal,
  ): Promise<JobOutcome> | null {
    const jobId = crypto.randomUUID()
    const cancelMessage: RelayToWorkerMessage = dispatchRequest._tag === 'Chat'
      ? { _tag: 'ChatCancel', jobId }
      : { _tag: 'JobCancel', jobId }
    const requestMessage: RelayToWorkerMessage = dispatchRequest._tag === 'Chat'
      ? { _tag: 'ChatRequest', jobId, body: dispatchRequest.body }
      : dispatchRequest._tag === 'ReviewJob'
        ? { _tag: 'ReviewJobRequest', jobId, payload: dispatchRequest.payload }
        : { _tag: 'ConversationJobRequest', jobId, payload: dispatchRequest.payload }
    let settled = false
    let resolveOutcome!: (outcome: JobOutcome) => void

    const promise = new Promise<JobOutcome>((resolve) => {
      resolveOutcome = (outcome) => {
        if (settled)
          return
        settled = true
        resolve(outcome)
      }
    })

    const onAbort = (): void => {
      this.unregisterJob(jobId, worker)
      cleanup()
      sendMessage(worker, cancelMessage)
      resolveOutcome({ _tag: 'ClientAborted' })
      this.notifyWorkerWaiters()
    }

    const timer = setTimeout(() => {
      this.unregisterJob(jobId, worker)
      cleanup()
      sendMessage(worker, cancelMessage)
      resolveOutcome({ _tag: 'TimedOut' })
      this.notifyWorkerWaiters()
    }, jobTimeoutMs)

    const cleanup = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }

    signal.addEventListener('abort', onAbort, { once: true })
    this.registerJob({ jobId, kind: dispatchRequest._tag, worker, resolve: resolveOutcome, cleanup })

    if (!sendMessage(worker, requestMessage)) {
      this.unregisterJob(jobId, worker)
      cleanup()
      return null
    }

    return promise
  }

  private async handleNoWorkerAvailable(
    body: JsonObject,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<Response> {
    const fallbackBaseUrl = this.env.FALLBACK_BASE_URL?.trim() ?? ''
    const fallbackApiKey = this.env.FALLBACK_API_KEY?.trim() ?? ''

    if (!fallbackBaseUrl || !fallbackApiKey) {
      return errorResponse(
        503,
        'service_unavailable',
        'No bridge worker is currently available.',
        { 'retry-after': RETRY_AFTER_SECONDS },
      )
    }

    const endpoint = `${fallbackBaseUrl.replace(/\/+$/, '')}/chat/completions`
    const fallbackModel = this.env.FALLBACK_MODEL?.trim() ?? ''
    const forwardedBody: JsonObject = fallbackModel ? { ...body, model: fallbackModel } : body

    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)

    const onClientAbort = (): void => {
      controller.abort()
    }
    signal.addEventListener('abort', onClientAbort, { once: true })

    try {
      const upstream = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'authorization': `Bearer ${fallbackApiKey}`,
          'content-type': 'application/json',
          'accept': 'application/json',
        },
        body: JSON.stringify(forwardedBody),
        signal: controller.signal,
      })

      const headers = new Headers()
      headers.set('content-type', upstream.headers.get('content-type') ?? 'application/json; charset=utf-8')
      return new Response(upstream.body, {
        status: upstream.status,
        headers,
      })
    }
    catch (cause) {
      if (timedOut)
        return errorResponse(504, 'timeout_error', 'Fallback upstream timed out.')
      if (signal.aborted)
        return errorResponse(499, 'client_closed_request', 'Client closed the request.')
      const message = cause instanceof Error ? cause.message : 'Fallback request failed.'
      return errorResponse(502, 'bad_gateway', `Fallback upstream failed: ${message}`)
    }
    finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onClientAbort)
    }
  }

  private listAuthenticatedWorkers(): WorkerCandidate[] {
    const candidates: WorkerCandidate[] = []
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN)
        continue
      const attachment = parseWorkerAttachment(socket.deserializeAttachment())
      if (!attachment.authenticated)
        continue
      candidates.push({
        socket,
        attachment,
        active: this.activeJobsBySocket.get(socket)?.size ?? 0,
      })
    }
    return candidates
  }

  private registerJob(job: PendingJob): void {
    this.pendingJobs.set(job.jobId, job)
    let active = this.activeJobsBySocket.get(job.worker)
    if (!active) {
      active = new Set<string>()
      this.activeJobsBySocket.set(job.worker, active)
    }
    active.add(job.jobId)
  }

  private unregisterJob(jobId: string, worker: WebSocket): void {
    this.pendingJobs.delete(jobId)
    const active = this.activeJobsBySocket.get(worker)
    if (!active)
      return
    active.delete(jobId)
    if (active.size === 0)
      this.activeJobsBySocket.delete(worker)
  }

  private failJobsForSocket(ws: WebSocket, reason: string, sendCancel: boolean): void {
    const active = this.activeJobsBySocket.get(ws)
    if (!active)
      return

    const jobIds = [...active]
    this.activeJobsBySocket.delete(ws)

    for (const jobId of jobIds) {
      const pending = this.pendingJobs.get(jobId)
      if (!pending)
        continue
      this.pendingJobs.delete(jobId)
      pending.cleanup()
      if (sendCancel && ws.readyState === WebSocket.OPEN) {
        sendMessage(ws, pending.kind === 'Chat'
          ? { _tag: 'ChatCancel', jobId }
          : { _tag: 'JobCancel', jobId })
      }
      pending.resolve({ _tag: 'WorkerDisconnected', reason })
    }
  }

  private notifyWorkerWaiters(): void {
    if (this.workerWaiters.size === 0)
      return
    const waiters = [...this.workerWaiters]
    this.workerWaiters.clear()
    for (const wake of waiters)
      wake()
  }

  private waitForWorkerSignal(timeoutMs: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted)
      return Promise.resolve()

    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        this.workerWaiters.delete(done)
        resolve()
      }

      const timer = setTimeout(done, timeoutMs)
      signal.addEventListener('abort', done, { once: true })
      this.workerWaiters.add(done)
    })
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname !== '/health' && url.pathname !== '/worker/connect' && url.pathname !== '/v1/chat/completions' && url.pathname !== '/v1/jobs/review' && url.pathname !== '/v1/jobs/conversation')
      return errorResponse(404, 'not_found', 'Not found.')

    const pool = parsePoolName(request.headers.get('x-octorun-pool'))
    if (pool._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', pool.error)

    const stub = env.BRIDGE_RELAY.getByName(pool.value)
    return stub.fetch(request)
  },
} satisfies ExportedHandler<Env>
