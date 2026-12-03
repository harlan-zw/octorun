import type { OpenAIChatMessage, OpenAIChatRequest, WorkerFrame } from './bridge-protocol.ts'
import type { AgentMessage, AgentProvider, AgentRequest, TaskFailure } from './types.ts'
import { randomUUID } from 'node:crypto'
import { formatOpenAIChatResponse, formatOpenAIError, parseRelayFrame } from './bridge-protocol.ts'

const DEFAULT_MAX_CONCURRENCY = 2
const DEFAULT_INITIAL_RECONNECT_MS = 500
const DEFAULT_MAX_RECONNECT_MS = 30_000
const DEFAULT_MAX_OUTPUT_TOKENS = 4096
const AUTH_REJECTED_CLOSE_CODE = 4001

export type BridgeEvent
  = | { _tag: 'Connected', workerId: string, url: string }
    | { _tag: 'Disconnected', workerId: string, code: number, reason: string }
    | { _tag: 'Reconnecting', workerId: string, delayMs: number }
    | { _tag: 'AuthRejected', workerId: string, message: string }
    | { _tag: 'JobStarted', jobId: string, model: string }
    | { _tag: 'JobFinished', jobId: string, status: number, error?: string }
    | { _tag: 'JobCancelled', jobId: string }
    | { _tag: 'ProtocolError', message: string }

export interface LocalBridgeOptions {
  relayUrl: string
  token: string
  provider: AgentProvider
  workerId?: string
  maxConcurrency?: number
  workspace?: string
  initialReconnectMs?: number
  maxReconnectMs?: number
  WebSocket?: typeof WebSocket
  onEvent?: (event: BridgeEvent) => void
}

export interface LocalBridgeCloseOptions {
  force?: boolean
}

export interface LocalBridge {
  workerId: string
  waitUntilConnected: (timeoutMs?: number) => Promise<void>
  close: (options?: LocalBridgeCloseOptions) => Promise<void>
}

interface InFlightTask {
  controller: AbortController
  promise: Promise<void>
  cancelledByRelay: boolean
}

interface ConnectWaiter {
  resolve: () => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

type ConnectionState
  = | { _tag: 'Connecting' }
    | { _tag: 'Connected' }
    | { _tag: 'Reconnecting' }
    | { _tag: 'AuthRejected', message: string }
    | { _tag: 'Closed' }

export function toWorkerWebSocketUrl(relayUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(relayUrl)
  }
  catch {
    throw new Error('Configure a valid bridge relay URL.')
  }
  if (parsed.protocol === 'https:')
    parsed.protocol = 'wss:'
  else if (parsed.protocol === 'http:')
    parsed.protocol = 'ws:'
  else if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:')
    throw new Error('Bridge relay URL must use http, https, ws, or wss.')

  const trimmedPath = parsed.pathname.replace(/\/+$/, '')
  if (!trimmedPath.endsWith('/worker/connect'))
    parsed.pathname = `${trimmedPath}/worker/connect`
  return parsed.toString()
}

function convertOpenAIMessages(messages: OpenAIChatMessage[]): AgentMessage[] {
  const converted: AgentMessage[] = []
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'user') {
      converted.push({ role: message.role, content: message.content })
      continue
    }
    if (message.role === 'assistant') {
      const parts: string[] = []
      if (message.content)
        parts.push(message.content)
      if (message.tool_calls && message.tool_calls.length > 0) {
        for (const call of message.tool_calls)
          parts.push(`[Tool call ${call.id}: ${call.function.name}(${call.function.arguments})]`)
      }
      converted.push({ role: 'assistant', content: parts.join('\n') })
      continue
    }
    const label = message.name ? `${message.name} (${message.tool_call_id})` : message.tool_call_id
    converted.push({
      role: 'user',
      content: `[Tool result ${label}]:\n${message.content}`,
    })
  }
  return converted
}

export function openAIChatRequestToAgentRequest(body: OpenAIChatRequest, signal: AbortSignal, workspace?: string): AgentRequest {
  const maxOutputTokens = body.max_completion_tokens ?? body.max_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS
  return {
    messages: convertOpenAIMessages(body.messages),
    maxOutputTokens,
    signal,
    ...(workspace !== undefined ? { workspace } : {}),
  }
}

function failureStatus(failure: TaskFailure): number {
  if (failure._tag === 'Authorization')
    return 401
  if (failure._tag === 'Configuration')
    return 400
  if (failure._tag === 'Capacity')
    return 429
  if (failure._tag === 'Transient')
    return 503
  return 500
}

async function decodeMessageData(data: unknown): Promise<string | null> {
  if (typeof data === 'string')
    return data
  if (data instanceof ArrayBuffer)
    return Buffer.from(data).toString('utf8')
  if (ArrayBuffer.isView(data))
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  if (typeof Blob !== 'undefined' && data instanceof Blob)
    return await data.text()
  return null
}

export function startLocalBridge(options: LocalBridgeOptions): LocalBridge {
  if (typeof options.token !== 'string' || !options.token.trim())
    throw new Error('Configure a non-empty token for the local bridge.')
  const wsUrl = toWorkerWebSocketUrl(options.relayUrl)
  const workerId = options.workerId?.trim() || `octorun-worker-${randomUUID().slice(0, 8)}`
  const maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 64)
    throw new Error('maxConcurrency must be an integer between 1 and 64.')
  const initialReconnectMs = options.initialReconnectMs ?? DEFAULT_INITIAL_RECONNECT_MS
  const maxReconnectMs = options.maxReconnectMs ?? DEFAULT_MAX_RECONNECT_MS
  if (!Number.isSafeInteger(initialReconnectMs) || initialReconnectMs < 1 || !Number.isSafeInteger(maxReconnectMs) || maxReconnectMs < initialReconnectMs)
    throw new Error('Reconnect backoff bounds must be valid positive integers.')

  const WebSocketCtor = options.WebSocket ?? globalThis.WebSocket
  if (typeof WebSocketCtor !== 'function')
    throw new Error('Global WebSocket is unavailable in this runtime.')

  let state: ConnectionState = { _tag: 'Connecting' }
  let activeSocket: WebSocket | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectDelayMs = initialReconnectMs
  let lastRelayError: string | null = null
  let closing = false
  const inFlight = new Map<string, InFlightTask>()
  const connectWaiters: ConnectWaiter[] = []

  const emit = (event: BridgeEvent) => {
    options.onEvent?.(event)
  }

  const resolveConnectWaiters = () => {
    while (connectWaiters.length > 0) {
      const waiter = connectWaiters.shift()!
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
  }

  const rejectConnectWaiters = (error: Error) => {
    while (connectWaiters.length > 0) {
      const waiter = connectWaiters.shift()!
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }

  const sendFrame = (socket: WebSocket, frame: WorkerFrame): boolean => {
    if (socket !== activeSocket || socket.readyState !== WebSocketCtor.OPEN)
      return false
    socket.send(JSON.stringify(frame))
    return true
  }

  const abortAllInFlight = (reason: string) => {
    for (const [jobId, task] of inFlight.entries()) {
      task.cancelledByRelay = true
      task.controller.abort(new Error(reason))
      inFlight.delete(jobId)
    }
  }

  const runChatJob = (socket: WebSocket, jobId: string, body: OpenAIChatRequest) => {
    const controller = new AbortController()
    const task: InFlightTask = {
      controller,
      cancelledByRelay: false,
      promise: Promise.resolve(),
    }

    emit({ _tag: 'JobStarted', jobId, model: body.model })
    const agentRequest = openAIChatRequestToAgentRequest(body, controller.signal, options.workspace)

    task.promise = options.provider.generate(agentRequest)
      .then((result) => {
        if (task.cancelledByRelay || controller.signal.aborted)
          return
        if (result._tag === 'Ok') {
          const responseBody = formatOpenAIChatResponse({
            id: `chatcmpl-${jobId}`,
            model: body.model,
            text: result.value.text,
            usage: result.value.usage,
          })
          sendFrame(socket, { _tag: 'ChatResponse', jobId, status: 200, body: responseBody })
          emit({ _tag: 'JobFinished', jobId, status: 200 })
          return
        }
        const status = failureStatus(result.error)
        sendFrame(socket, {
          _tag: 'ChatResponse',
          jobId,
          status,
          body: formatOpenAIError(result.error.message, result.error._tag.toLowerCase()),
        })
        emit({ _tag: 'JobFinished', jobId, status, error: result.error.message })
      })
      .catch((error: unknown) => {
        if (task.cancelledByRelay || controller.signal.aborted)
          return
        const message = error instanceof Error ? error.message : 'Local agent provider failed unexpectedly.'
        sendFrame(socket, {
          _tag: 'ChatResponse',
          jobId,
          status: 500,
          body: formatOpenAIError(message, 'provider_error'),
        })
        emit({ _tag: 'JobFinished', jobId, status: 500, error: message })
      })
      .finally(() => {
        if (inFlight.get(jobId) === task)
          inFlight.delete(jobId)
      })

    inFlight.set(jobId, task)
  }

  const scheduleReconnect = () => {
    if (closing || state._tag === 'AuthRejected' || state._tag === 'Closed')
      return
    const delayMs = reconnectDelayMs
    reconnectDelayMs = Math.min(maxReconnectMs, reconnectDelayMs * 2)
    state = { _tag: 'Reconnecting' }
    emit({ _tag: 'Reconnecting', workerId, delayMs })
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, delayMs)
    reconnectTimer.unref()
  }

  const connect = () => {
    if (closing || state._tag === 'AuthRejected' || state._tag === 'Closed')
      return
    state = { _tag: 'Connecting' }
    lastRelayError = null

    const socket = new WebSocketCtor(wsUrl)
    activeSocket = socket

    socket.addEventListener('open', () => {
      if (socket !== activeSocket || closing) {
        socket.close(1000, 'Bridge closing.')
        return
      }
      sendFrame(socket, {
        _tag: 'Hello',
        token: options.token,
        workerId,
        providerId: options.provider.id,
        maxConcurrency,
      })
    })

    socket.addEventListener('message', (event) => {
      if (socket !== activeSocket)
        return
      void decodeMessageData(event.data).then((raw) => {
        if (raw === null) {
          emit({ _tag: 'ProtocolError', message: 'Received unsupported binary WebSocket frame from relay.' })
          return
        }
        const parsed = parseRelayFrame(raw)
        if (parsed._tag === 'Err') {
          emit({ _tag: 'ProtocolError', message: parsed.error.message })
          return
        }
        const frame = parsed.value
        if (frame._tag === 'Welcome') {
          state = { _tag: 'Connected' }
          reconnectDelayMs = initialReconnectMs
          emit({ _tag: 'Connected', workerId: frame.workerId, url: wsUrl })
          resolveConnectWaiters()
          return
        }
        if (frame._tag === 'Ping') {
          sendFrame(socket, { _tag: 'Pong', at: frame.at })
          return
        }
        if (frame._tag === 'ChatRequest') {
          if (closing) {
            sendFrame(socket, {
              _tag: 'ChatResponse',
              jobId: frame.jobId,
              status: 503,
              body: formatOpenAIError('Local bridge worker is shutting down.', 'worker_unavailable'),
            })
            return
          }
          runChatJob(socket, frame.jobId, frame.body)
          return
        }
        if (frame._tag === 'ChatCancel') {
          const task = inFlight.get(frame.jobId)
          if (task) {
            task.cancelledByRelay = true
            task.controller.abort(new Error('Job cancelled by relay.'))
            inFlight.delete(frame.jobId)
            emit({ _tag: 'JobCancelled', jobId: frame.jobId })
          }
          return
        }
        lastRelayError = frame.message
        emit({ _tag: 'ProtocolError', message: frame.message })
      }).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : 'Failed to decode relay frame.'
        emit({ _tag: 'ProtocolError', message })
      })
    })

    socket.addEventListener('error', () => {
      // Node 24 WebSocket emits 'close' immediately after connection/transport errors.
    })

    socket.addEventListener('close', (event) => {
      if (socket !== activeSocket)
        return
      activeSocket = null
      const code = event.code
      const reason = event.reason || ''
      emit({ _tag: 'Disconnected', workerId, code, reason })
      abortAllInFlight('Bridge relay connection closed.')

      if (closing) {
        state = { _tag: 'Closed' }
        return
      }
      if (code === AUTH_REJECTED_CLOSE_CODE) {
        const message = lastRelayError || reason || 'Unauthorized bridge worker.'
        state = { _tag: 'AuthRejected', message }
        emit({ _tag: 'AuthRejected', workerId, message })
        rejectConnectWaiters(new Error(message))
        return
      }
      scheduleReconnect()
    })
  }

  connect()

  return {
    workerId,
    waitUntilConnected(timeoutMs = 10_000) {
      if (state._tag === 'Connected')
        return Promise.resolve()
      if (state._tag === 'Closed')
        return Promise.reject(new Error('Local bridge is closed.'))
      if (state._tag === 'AuthRejected')
        return Promise.reject(new Error(state.message))

      return new Promise<void>((resolve, reject) => {
        const waiter: ConnectWaiter = {
          resolve,
          reject,
          timer: setTimeout(() => {
            const index = connectWaiters.indexOf(waiter)
            if (index !== -1)
              connectWaiters.splice(index, 1)
            reject(new Error('Timed out waiting for bridge relay connection.'))
          }, timeoutMs),
        }
        waiter.timer.unref()
        connectWaiters.push(waiter)
      })
    },
    async close(closeOptions) {
      if (closing)
        return
      closing = true
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      rejectConnectWaiters(new Error('Local bridge closed before connecting.'))

      const pendingPromises = Array.from(inFlight.values(), task => task.promise)
      if (closeOptions?.force || !activeSocket || activeSocket.readyState !== WebSocketCtor.OPEN) {
        abortAllInFlight('Local bridge closing.')
      }
      await Promise.allSettled(pendingPromises)

      state = { _tag: 'Closed' }
      const socket = activeSocket
      activeSocket = null
      if (socket && (socket.readyState === WebSocketCtor.OPEN || socket.readyState === WebSocketCtor.CONNECTING)) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1000)
          timer.unref()
          socket.addEventListener('close', () => {
            clearTimeout(timer)
            resolve()
          }, { once: true })
          socket.close(1000, 'Bridge closing.')
        })
      }
    },
  }
}
