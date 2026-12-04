import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { BridgeCapability, BridgeProviderStatus, ConversationJobRequestPayload, OpenAIChatRequest, RelayFrame, ReviewJobRequestPayload } from './bridge-protocol.ts'
import type { JsonValue } from './types.ts'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { formatOpenAIError, parseConversationJobRequestPayload, parseOpenAIChatRequest, parseReviewJobRequestPayload, parseWorkerFrame } from './bridge-protocol.ts'

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024
const DEFAULT_WAIT_FOR_WORKER_MS = 15_000
const DEFAULT_JOB_TIMEOUT_MS = 300_000
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000
const DEFAULT_AUTH_TIMEOUT_MS = 5_000

export interface BridgeRelayFallback {
  baseUrl: string
  apiKey: string
  model?: string
}

export interface BridgeRelayOptions {
  workerToken: string
  clientToken: string
  host?: string
  port?: number
  maxBodyBytes?: number
  waitForWorkerMs?: number
  jobTimeoutMs?: number
  heartbeatIntervalMs?: number
  authTimeoutMs?: number
  fallback?: BridgeRelayFallback
  fetch?: typeof fetch
  onError?: (error: unknown) => void
}

export interface BridgeRelayStats {
  connectedWorkers: number
  activeJobs: number
  queuedJobs: number
}

export interface BridgeRelay {
  url: string
  wsUrl: string
  stats: () => BridgeRelayStats
  close: () => Promise<void>
}

interface WsConnection {
  sendText: (text: string) => void
  sendPing: (payload?: Buffer) => void
  close: (code?: number, reason?: string) => void
  destroy: () => void
  isOpen: () => boolean
}

interface WsHandlers {
  onText: (text: string) => void
  onPong?: () => void
  onClose: () => void
  onError?: (error: unknown) => void
}

interface ConnectedWorker {
  connId: string
  workerId: string
  providerId: string
  maxConcurrency: number
  capabilities: ReadonlySet<BridgeCapability>
  providers?: BridgeProviderStatus[]
  reservedSlots: number
  activeJobs: Set<string>
  ws: WsConnection
  heartbeatTimer: ReturnType<typeof setInterval>
}

type DispatchRequest
  = | { _tag: 'Chat', body: OpenAIChatRequest }
    | { _tag: 'ReviewJob', payload: ReviewJobRequestPayload }
    | { _tag: 'ConversationJob', payload: ConversationJobRequestPayload }

interface InFlightJob {
  jobId: string
  kind: DispatchRequest['_tag']
  worker: ConnectedWorker
  resolve: (result: JobResult) => void
  timer: ReturnType<typeof setTimeout>
}

type JobResult
  = | { _tag: 'Response', status: number, body: JsonValue }
    | { _tag: 'Timeout' }
    | { _tag: 'WorkerDisconnected' }
    | { _tag: 'Cancelled' }
    | { _tag: 'RelayClosing' }

interface QueuedWaiter {
  capability: BridgeCapability
  resolve: (worker: ConnectedWorker | null) => void
  timer: ReturnType<typeof setTimeout>
}

function aggregateProviders(lists: Iterable<readonly BridgeProviderStatus[] | undefined>): BridgeProviderStatus[] {
  const byKey = new Map<string, BridgeProviderStatus>()
  for (const list of lists) {
    if (!list)
      continue
    for (const provider of list) {
      const key = `${provider.kind}:${provider.id}`
      const existing = byKey.get(key)
      if (!existing || (!existing.ready && provider.ready))
        byKey.set(key, provider)
    }
  }
  return [...byKey.values()]
}

function timingSafeTokenEqual(provided: string, expected: string): boolean {
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest()
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest()
  return timingSafeEqual(providedDigest, expectedDigest)
}

function extractBearerToken(authorization: string | undefined): string | null {
  if (typeof authorization !== 'string')
    return null
  const match = /^Bearer (.+)$/i.exec(authorization)
  return match?.[1] ?? null
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length
  let header: Buffer
  if (length < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | opcode
    header[1] = length
  }
  else if (length < 65_536) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(length, 2)
  }
  else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, payload])
}

function encodeCloseFrame(code: number, reason = ''): Buffer {
  const reasonBytes = Buffer.from(reason, 'utf8').subarray(0, 123)
  const payload = Buffer.allocUnsafe(2 + reasonBytes.length)
  payload.writeUInt16BE(code, 0)
  reasonBytes.copy(payload, 2)
  return encodeWsFrame(0x8, payload)
}

function createWsConnection(socket: Duplex, head: Buffer, maxFrameBytes: number, handlers: WsHandlers): WsConnection {
  let buffer: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)
  let fragmentChunks: Buffer[] | null = null
  let fragmentBytes = 0
  let closing = false
  let closed = false

  const emitClose = () => {
    if (closed)
      return
    closed = true
    closing = true
    handlers.onClose()
  }

  const writeFrame = (frame: Buffer) => {
    if (closed || !socket.writable)
      return
    socket.write(frame)
  }

  const closeConnection = (code = 1000, reason = '') => {
    if (closed || closing)
      return
    closing = true
    if (socket.writable) {
      socket.write(encodeCloseFrame(code, reason))
      socket.end()
    }
    const destroyTimer = setTimeout(() => {
      if (!closed)
        socket.destroy()
    }, 1000)
    destroyTimer.unref()
  }

  const failClose = (code: number, reason: string) => {
    closeConnection(code, reason)
    socket.destroy()
  }

  const consume = () => {
    if (closed)
      return
    while (!closing && buffer.length >= 2) {
      const b0 = buffer[0]!
      const b1 = buffer[1]!
      const fin = (b0 & 0x80) !== 0
      const rsv = b0 & 0x70
      const opcode = b0 & 0x0F
      const masked = (b1 & 0x80) !== 0
      let payloadLength = b1 & 0x7F
      let offset = 2

      if (rsv !== 0 || !masked) {
        failClose(1002, 'Protocol error.')
        return
      }

      if (payloadLength === 126) {
        if (buffer.length < offset + 2)
          return
        payloadLength = buffer.readUInt16BE(offset)
        offset += 2
      }
      else if (payloadLength === 127) {
        if (buffer.length < offset + 8)
          return
        const extended = buffer.readBigUInt64BE(offset)
        if (extended > BigInt(maxFrameBytes)) {
          failClose(1009, 'Frame exceeds size limit.')
          return
        }
        payloadLength = Number(extended)
        offset += 8
      }

      if (payloadLength > maxFrameBytes) {
        failClose(1009, 'Frame exceeds size limit.')
        return
      }

      const isControl = (opcode & 0x08) !== 0
      if (isControl && (!fin || payloadLength > 125)) {
        failClose(1002, 'Invalid control frame.')
        return
      }

      const totalLength = offset + 4 + payloadLength
      if (buffer.length < totalLength)
        return

      const maskKey = buffer.subarray(offset, offset + 4)
      const dataStart = offset + 4
      const payload = Buffer.allocUnsafe(payloadLength)
      for (let i = 0; i < payloadLength; i++)
        payload[i] = buffer[dataStart + i]! ^ maskKey[i & 3]!

      buffer = totalLength === buffer.length ? Buffer.alloc(0) : buffer.subarray(totalLength)

      if (opcode === 0x8) {
        if (!closing) {
          closing = true
          if (socket.writable) {
            socket.write(encodeCloseFrame(1000))
            socket.end()
          }
        }
        return
      }

      if (opcode === 0x9) {
        writeFrame(encodeWsFrame(0xA, payload))
        continue
      }

      if (opcode === 0xA) {
        handlers.onPong?.()
        continue
      }

      if (opcode === 0x1) {
        if (fragmentChunks !== null) {
          failClose(1002, 'Unexpected text frame during fragmentation.')
          return
        }
        if (fin) {
          handlers.onText(payload.toString('utf8'))
        }
        else {
          fragmentChunks = [payload]
          fragmentBytes = payload.length
        }
        continue
      }

      if (opcode === 0x0) {
        if (fragmentChunks === null) {
          failClose(1002, 'Unexpected continuation frame.')
          return
        }
        fragmentBytes += payload.length
        if (fragmentBytes > maxFrameBytes) {
          failClose(1009, 'Fragmented message exceeds size limit.')
          return
        }
        fragmentChunks.push(payload)
        if (fin) {
          const message = Buffer.concat(fragmentChunks, fragmentBytes)
          fragmentChunks = null
          fragmentBytes = 0
          handlers.onText(message.toString('utf8'))
        }
        continue
      }

      failClose(1003, 'Unsupported WebSocket frame opcode.')
      return
    }
  }

  socket.on('data', (chunk: Buffer | string) => {
    if (closed || closing)
      return
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    buffer = buffer.length === 0 ? bytes : Buffer.concat([buffer, bytes])
    consume()
  })

  socket.on('error', (error) => {
    handlers.onError?.(error)
    emitClose()
  })

  socket.on('close', () => {
    emitClose()
  })

  if (buffer.length > 0)
    queueMicrotask(consume)

  return {
    sendText(text: string) {
      if (closed || closing)
        return
      writeFrame(encodeWsFrame(0x1, Buffer.from(text, 'utf8')))
    },
    sendPing(payload = Buffer.alloc(0)) {
      if (closed || closing)
        return
      writeFrame(encodeWsFrame(0x9, payload.subarray(0, 125)))
    },
    close: closeConnection,
    destroy() {
      closing = true
      socket.destroy()
      emitClose()
    },
    isOpen: () => !closed && !closing && socket.writable,
  }
}

function safePathname(rawUrl: string | undefined): string | null {
  try {
    return new URL(rawUrl ?? '/', 'http://localhost').pathname
  }
  catch {
    return null
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  if (response.headersSent || response.writableEnded)
    return
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  })
  response.end(JSON.stringify(body))
}

async function readBoundedBody(request: IncomingMessage, maxBytes: number): Promise<{ _tag: 'Ok', value: string } | { _tag: 'TooLarge' }> {
  const declared = request.headers['content-length']
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    request.resume()
    return { _tag: 'TooLarge' }
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += bytes.length
    if (total > maxBytes)
      return { _tag: 'TooLarge' }
    chunks.push(bytes)
  }
  return { _tag: 'Ok', value: Buffer.concat(chunks, total).toString('utf8') }
}

async function readBoundedResponse(response: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel()
    return null
  }
  if (!response.body)
    return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  while (true) {
    const step = await reader.read()
    if (step.done)
      break
    bytes += step.value.byteLength
    if (bytes > maxBytes) {
      await reader.cancel()
      return null
    }
    chunks.push(step.value)
  }
  return Buffer.concat(chunks, bytes).toString('utf8')
}

function validateFallback(fallback: BridgeRelayFallback): string {
  if (typeof fallback.baseUrl !== 'string' || typeof fallback.apiKey !== 'string' || !fallback.apiKey.trim() || /[\r\n]/.test(fallback.apiKey))
    throw new Error('Configure a valid fallback baseUrl and apiKey.')
  let parsed: URL
  try {
    parsed = new URL(fallback.baseUrl)
  }
  catch {
    throw new Error('Configure a valid fallback baseUrl.')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    throw new Error('Fallback baseUrl must use http or https.')
  return `${parsed.toString().replace(/\/$/, '')}/chat/completions`
}

export async function startBridgeRelay(options: BridgeRelayOptions): Promise<BridgeRelay> {
  if (typeof options.workerToken !== 'string' || !options.workerToken.trim())
    throw new Error('Configure a non-empty workerToken for the bridge relay.')
  if (typeof options.clientToken !== 'string' || !options.clientToken.trim())
    throw new Error('Configure a non-empty clientToken for the bridge relay.')

  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 8787
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const waitForWorkerMs = options.waitForWorkerMs ?? DEFAULT_WAIT_FOR_WORKER_MS
  const jobTimeoutMs = options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
  const authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS
  const maxFrameBytes = Math.max(maxBodyBytes * 2, 4 * 1024 * 1024)
  const fetchImpl = options.fetch ?? fetch
  const fallbackUrl = options.fallback ? validateFallback(options.fallback) : null

  const workers = new Map<string, ConnectedWorker>()
  const unauthenticatedSockets = new Set<WsConnection>()
  const inFlightJobs = new Map<string, InFlightJob>()
  const waitQueue: QueuedWaiter[] = []
  let closingRelay = false

  const sendFrame = (ws: WsConnection, frame: RelayFrame) => {
    ws.sendText(JSON.stringify(frame))
  }

  const pickIdleWorker = (capability: BridgeCapability): ConnectedWorker | null => {
    let best: ConnectedWorker | null = null
    let bestRatio = Number.POSITIVE_INFINITY
    for (const worker of workers.values()) {
      if (!worker.ws.isOpen() || !worker.capabilities.has(capability))
        continue
      const load = worker.activeJobs.size + worker.reservedSlots
      if (load >= worker.maxConcurrency)
        continue
      const ratio = load / worker.maxConcurrency
      if (ratio < bestRatio) {
        best = worker
        bestRatio = ratio
      }
    }
    if (best)
      best.reservedSlots++
    return best
  }

  const drainWaitQueue = () => {
    let index = 0
    while (index < waitQueue.length) {
      const waiter = waitQueue[index]!
      const worker = pickIdleWorker(waiter.capability)
      if (!worker) {
        index++
        continue
      }
      waitQueue.splice(index, 1)
      clearTimeout(waiter.timer)
      waiter.resolve(worker)
    }
  }

  const waitForIdleWorker = (capability: BridgeCapability, signal: AbortSignal): Promise<ConnectedWorker | null> => {
    const immediate = pickIdleWorker(capability)
    if (immediate)
      return Promise.resolve(immediate)
    if (closingRelay || waitForWorkerMs <= 0 || signal.aborted)
      return Promise.resolve(null)

    return new Promise<ConnectedWorker | null>((resolve) => {
      let settled = false
      const settle = (worker: ConnectedWorker | null) => {
        if (settled)
          return
        settled = true
        clearTimeout(waiter.timer)
        signal.removeEventListener('abort', onAbort)
        const index = waitQueue.indexOf(waiter)
        if (index !== -1)
          waitQueue.splice(index, 1)
        resolve(worker)
      }
      const onAbort = () => settle(null)
      const waiter: QueuedWaiter = {
        capability,
        resolve: settle,
        timer: setTimeout(settle, waitForWorkerMs, null),
      }
      waiter.timer.unref()
      waitQueue.push(waiter)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  const releaseReservedSlot = (worker: ConnectedWorker) => {
    if (worker.reservedSlots > 0)
      worker.reservedSlots--
    drainWaitQueue()
  }

  const dispatchToWorker = (worker: ConnectedWorker, dispatchRequest: DispatchRequest, clientSignal: AbortSignal): Promise<JobResult> => {
    if (clientSignal.aborted || !worker.ws.isOpen()) {
      releaseReservedSlot(worker)
      return Promise.resolve(clientSignal.aborted ? { _tag: 'Cancelled' } : { _tag: 'WorkerDisconnected' })
    }

    const jobId = randomUUID()
    const cancelFrame: RelayFrame = dispatchRequest._tag === 'Chat'
      ? { _tag: 'ChatCancel', jobId }
      : { _tag: 'JobCancel', jobId }
    const requestFrame: RelayFrame = dispatchRequest._tag === 'Chat'
      ? { _tag: 'ChatRequest', jobId, body: dispatchRequest.body }
      : dispatchRequest._tag === 'ReviewJob'
        ? { _tag: 'ReviewJobRequest', jobId, payload: dispatchRequest.payload }
        : { _tag: 'ConversationJobRequest', jobId, payload: dispatchRequest.payload }

    worker.activeJobs.add(jobId)
    if (worker.reservedSlots > 0)
      worker.reservedSlots--

    return new Promise<JobResult>((resolve) => {
      let settled = false
      const finish = (result: JobResult) => {
        if (settled)
          return
        settled = true
        clearTimeout(job.timer)
        clientSignal.removeEventListener('abort', onAbort)
        inFlightJobs.delete(jobId)
        worker.activeJobs.delete(jobId)
        drainWaitQueue()
        resolve(result)
      }

      const onAbort = () => {
        if (settled)
          return
        sendFrame(worker.ws, cancelFrame)
        finish({ _tag: 'Cancelled' })
      }

      const job: InFlightJob = {
        jobId,
        kind: dispatchRequest._tag,
        worker,
        resolve: finish,
        timer: setTimeout(() => {
          sendFrame(worker.ws, cancelFrame)
          finish({ _tag: 'Timeout' })
        }, jobTimeoutMs),
      }
      job.timer.unref()

      inFlightJobs.set(jobId, job)
      clientSignal.addEventListener('abort', onAbort, { once: true })
      sendFrame(worker.ws, requestFrame)
    })
  }

  const handleFallback = async (chatRequest: OpenAIChatRequest, response: ServerResponse, clientSignal: AbortSignal): Promise<void> => {
    const fallback = options.fallback!
    const controller = new AbortController()
    let timedOut = false
    const onClientAbort = () => controller.abort(clientSignal.reason)
    clientSignal.addEventListener('abort', onClientAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('Fallback provider timeout'))
    }, jobTimeoutMs)
    timer.unref()

    const forwardedPayload = fallback.model ? { ...chatRequest, model: fallback.model } : chatRequest
    try {
      const upstream = await fetchImpl(fallbackUrl!, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${fallback.apiKey}`,
        },
        body: JSON.stringify(forwardedPayload),
        redirect: 'error',
        credentials: 'omit',
        signal: controller.signal,
      })
      const text = await readBoundedResponse(upstream, Math.max(maxBodyBytes, 4 * 1024 * 1024))
      if (clientSignal.aborted || response.writableEnded)
        return
      if (text === null) {
        sendJson(response, 502, formatOpenAIError('Fallback provider response exceeded size limit.', 'fallback_error'))
        return
      }
      const contentType = upstream.headers.get('content-type') ?? 'application/json; charset=utf-8'
      const headers: Record<string, string> = {
        'content-type': contentType,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      }
      const retryAfter = upstream.headers.get('retry-after')
      if (retryAfter)
        headers['retry-after'] = retryAfter
      response.writeHead(upstream.status, headers)
      response.end(text)
    }
    catch (error) {
      if (clientSignal.aborted || response.writableEnded)
        return
      options.onError?.(error)
      if (timedOut)
        sendJson(response, 504, formatOpenAIError('Fallback provider timed out.', 'timeout_error'))
      else
        sendJson(response, 502, formatOpenAIError('Fallback provider request failed.', 'fallback_error'))
    }
    finally {
      clearTimeout(timer)
      clientSignal.removeEventListener('abort', onClientAbort)
    }
  }

  const handleHttpRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const pathname = safePathname(request.url)
    if (pathname === null) {
      sendJson(response, 400, formatOpenAIError('Malformed request URL.', 'invalid_request_error'))
      return
    }

    if (pathname === '/health') {
      if (request.method !== 'GET') {
        sendJson(response, 405, formatOpenAIError('Use GET for health checks.', 'invalid_request_error'), { allow: 'GET' })
        return
      }
      const connected = Array.from(workers.values())
      const includeProviders = connected.length === 0 || connected.some(worker => worker.providers !== undefined)
      sendJson(response, 200, {
        ok: true,
        connectedWorkers: workers.size,
        activeJobs: inFlightJobs.size,
        queuedJobs: waitQueue.length,
        ...(includeProviders ? { providers: aggregateProviders(connected.map(worker => worker.providers)) } : {}),
      })
      return
    }

    const isChatRoute = pathname === '/v1/chat/completions'
    const isReviewJobRoute = pathname === '/v1/jobs/review'
    const isConversationJobRoute = pathname === '/v1/jobs/conversation'
    if (!isChatRoute && !isReviewJobRoute && !isConversationJobRoute) {
      sendJson(response, 404, formatOpenAIError('Route not found.', 'not_found_error'))
      return
    }

    if (request.method !== 'POST') {
      sendJson(
        response,
        405,
        formatOpenAIError(
          isChatRoute
            ? 'Use POST for chat completions.'
            : isReviewJobRoute
              ? 'Use POST for review jobs.'
              : 'Use POST for conversation jobs.',
          'invalid_request_error',
        ),
        { allow: 'POST' },
      )
      return
    }

    const token = extractBearerToken(request.headers.authorization)
    if (!token || !timingSafeTokenEqual(token, options.clientToken)) {
      sendJson(response, 401, formatOpenAIError('Unauthorized.', 'authentication_error'))
      return
    }

    const clientAbort = new AbortController()
    const onResponseClose = () => {
      if (!response.writableEnded)
        clientAbort.abort(new Error('HTTP client disconnected'))
    }
    const onRequestAborted = () => {
      if (!response.writableEnded)
        clientAbort.abort(new Error('HTTP client aborted request'))
    }
    response.once('close', onResponseClose)
    request.once('aborted', onRequestAborted)

    try {
      const bodyResult = await readBoundedBody(request, maxBodyBytes)
      if (clientAbort.signal.aborted)
        return
      if (bodyResult._tag === 'TooLarge') {
        sendJson(response, 413, formatOpenAIError('Request body exceeds the configured limit.', 'invalid_request_error'))
        return
      }

      let rawJson: unknown
      try {
        rawJson = JSON.parse(bodyResult.value) as unknown
      }
      catch {
        sendJson(response, 400, formatOpenAIError('Request body must be valid JSON.', 'invalid_request_error'))
        return
      }

      let dispatchRequest: DispatchRequest
      let requiredCapability: BridgeCapability
      if (isChatRoute) {
        const parsedRequest = parseOpenAIChatRequest(rawJson)
        if (parsedRequest._tag === 'Err') {
          sendJson(response, 400, formatOpenAIError(parsedRequest.error.message, 'invalid_request_error'))
          return
        }
        dispatchRequest = { _tag: 'Chat', body: parsedRequest.value }
        requiredCapability = 'chat'
      }
      else if (isReviewJobRoute) {
        const parsedPayload = parseReviewJobRequestPayload(rawJson)
        if (parsedPayload._tag === 'Err') {
          sendJson(response, 400, formatOpenAIError(parsedPayload.error.message, 'invalid_request_error'))
          return
        }
        dispatchRequest = { _tag: 'ReviewJob', payload: parsedPayload.value }
        requiredCapability = 'review-job'
      }
      else {
        const parsedPayload = parseConversationJobRequestPayload(rawJson)
        if (parsedPayload._tag === 'Err') {
          sendJson(response, 400, formatOpenAIError(parsedPayload.error.message, 'invalid_request_error'))
          return
        }
        dispatchRequest = { _tag: 'ConversationJob', payload: parsedPayload.value }
        requiredCapability = 'review-job'
      }

      const worker = await waitForIdleWorker(requiredCapability, clientAbort.signal)
      if (clientAbort.signal.aborted) {
        if (worker)
          releaseReservedSlot(worker)
        return
      }

      if (!worker) {
        if (dispatchRequest._tag === 'Chat' && options.fallback && fallbackUrl) {
          await handleFallback(dispatchRequest.body, response, clientAbort.signal)
          return
        }
        sendJson(
          response,
          503,
          formatOpenAIError(
            dispatchRequest._tag === 'Chat'
              ? 'No local Octorun bridge worker is online.'
              : 'No local Octorun review worker is online.',
            'worker_unavailable',
          ),
          { 'retry-after': '30' },
        )
        return
      }

      const jobResult = await dispatchToWorker(worker, dispatchRequest, clientAbort.signal)
      if (clientAbort.signal.aborted || response.writableEnded)
        return

      if (jobResult._tag === 'Response') {
        sendJson(response, jobResult.status, jobResult.body)
        return
      }
      if (jobResult._tag === 'Timeout') {
        sendJson(response, 504, formatOpenAIError('Bridge worker timed out.', 'timeout_error'))
        return
      }
      if (jobResult._tag === 'WorkerDisconnected') {
        sendJson(response, 502, formatOpenAIError('Bridge worker disconnected during request.', 'worker_disconnected'))
        return
      }
      if (jobResult._tag === 'RelayClosing')
        sendJson(response, 503, formatOpenAIError('Bridge relay is shutting down.', 'worker_unavailable'))
    }
    finally {
      response.removeListener('close', onResponseClose)
      request.removeListener('aborted', onRequestAborted)
    }
  }

  const server = createServer({
    maxHeaderSize: 16_384,
    headersTimeout: 10_000,
    requestTimeout: 0,
    keepAliveTimeout: 5_000,
  }, (request, response) => {
    void handleHttpRequest(request, response).catch((error: unknown) => {
      options.onError?.(error)
      if (!response.headersSent)
        sendJson(response, 500, formatOpenAIError('Bridge relay failed to process the request.', 'server_error'))
      else if (!response.writableEnded)
        response.end()
    })
  })

  server.on('upgrade', (request, socket, head) => {
    const pathname = safePathname(request.url)
    if (closingRelay) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    if (pathname !== '/worker/connect') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }

    const upgrade = request.headers.upgrade?.toLowerCase()
    const connection = request.headers.connection?.toLowerCase() ?? ''
    const version = request.headers['sec-websocket-version']
    const key = request.headers['sec-websocket-key']
    if (request.method !== 'GET'
      || upgrade !== 'websocket'
      || !connection.includes('upgrade')
      || version !== '13'
      || typeof key !== 'string'
      || key.trim().length === 0) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }

    const accept = createHash('sha1').update(`${key.trim()}${WS_MAGIC_GUID}`).digest('base64')
    if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function')
      socket.setNoDelay(true)
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n`
      + '\r\n',
    )

    let authenticatedWorker: ConnectedWorker | null = null
    const connId = randomUUID()

    const ws = createWsConnection(socket, head, maxFrameBytes, {
      onText(text) {
        const parsed = parseWorkerFrame(text)
        if (parsed._tag === 'Err') {
          sendFrame(ws, { _tag: 'Error', message: parsed.error.message })
          if (!authenticatedWorker)
            ws.close(4001, 'Invalid handshake frame.')
          return
        }

        const frame = parsed.value
        if (!authenticatedWorker) {
          if (frame._tag !== 'Hello') {
            sendFrame(ws, { _tag: 'Error', message: 'First worker frame must be Hello.' })
            ws.close(4001, 'Authentication required.')
            return
          }
          if (!timingSafeTokenEqual(frame.token, options.workerToken)) {
            sendFrame(ws, { _tag: 'Error', message: 'Unauthorized bridge worker.' })
            ws.close(4001, 'Unauthorized.')
            return
          }

          clearTimeout(authTimer)
          unauthenticatedSockets.delete(ws)

          const heartbeatTimer = setInterval(() => {
            if (ws.isOpen())
              sendFrame(ws, { _tag: 'Ping', at: Date.now() })
          }, heartbeatIntervalMs)
          heartbeatTimer.unref()

          authenticatedWorker = {
            connId,
            workerId: frame.workerId,
            providerId: frame.providerId,
            maxConcurrency: frame.maxConcurrency,
            capabilities: new Set<BridgeCapability>(frame.capabilities ?? ['chat']),
            ...(frame.providers !== undefined ? { providers: frame.providers } : {}),
            reservedSlots: 0,
            activeJobs: new Set(),
            ws,
            heartbeatTimer,
          }
          workers.set(connId, authenticatedWorker)
          sendFrame(ws, { _tag: 'Welcome', workerId: frame.workerId })
          drainWaitQueue()
          return
        }

        if (frame._tag === 'Hello') {
          sendFrame(ws, { _tag: 'Error', message: 'Worker already authenticated.' })
          return
        }

        if (frame._tag === 'Pong')
          return

        if (frame._tag === 'ChatResponse' || frame._tag === 'ReviewJobResponse' || frame._tag === 'ConversationJobResponse') {
          const job = inFlightJobs.get(frame.jobId)
          const expectedKind: DispatchRequest['_tag'] = frame._tag === 'ChatResponse'
            ? 'Chat'
            : frame._tag === 'ReviewJobResponse'
              ? 'ReviewJob'
              : 'ConversationJob'
          if (!job || job.kind !== expectedKind || job.worker.connId !== authenticatedWorker.connId)
            return
          job.resolve({ _tag: 'Response', status: frame.status, body: frame.body })
        }
      },
      onError(error) {
        options.onError?.(error)
      },
      onClose() {
        clearTimeout(authTimer)
        unauthenticatedSockets.delete(ws)
        if (!authenticatedWorker)
          return
        clearInterval(authenticatedWorker.heartbeatTimer)
        workers.delete(authenticatedWorker.connId)
        for (const jobId of Array.from(authenticatedWorker.activeJobs)) {
          const job = inFlightJobs.get(jobId)
          job?.resolve({ _tag: 'WorkerDisconnected' })
        }
        authenticatedWorker.activeJobs.clear()
        authenticatedWorker = null
      },
    })

    unauthenticatedSockets.add(ws)
    const authTimer = setTimeout(() => {
      if (!authenticatedWorker) {
        sendFrame(ws, { _tag: 'Error', message: 'Authentication timeout.' })
        ws.close(4001, 'Authentication timeout.')
      }
    }, authTimeoutMs)
    authTimer.unref()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Could not read the bridge relay server address.')
  const hostname = address.family === 'IPv6' ? `[${address.address}]` : address.address
  const url = `http://${hostname}:${address.port}`
  const wsUrl = `ws://${hostname}:${address.port}/worker/connect`

  return {
    url,
    wsUrl,
    stats: () => ({
      connectedWorkers: workers.size,
      activeJobs: inFlightJobs.size,
      queuedJobs: waitQueue.length,
    }),
    close: async () => {
      closingRelay = true
      while (waitQueue.length > 0) {
        const waiter = waitQueue.shift()!
        clearTimeout(waiter.timer)
        waiter.resolve(null)
      }
      for (const job of Array.from(inFlightJobs.values()))
        job.resolve({ _tag: 'RelayClosing' })
      for (const worker of Array.from(workers.values())) {
        clearInterval(worker.heartbeatTimer)
        worker.ws.close(1001, 'Relay shutting down.')
        worker.ws.destroy()
      }
      workers.clear()
      for (const socket of Array.from(unauthenticatedSockets))
        socket.destroy()
      unauthenticatedSockets.clear()

      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
  }
}
