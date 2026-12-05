import type { BridgeCapability, BridgeProviderStatus, ConversationJobRequestPayload, OpenAIChatMessage, OpenAIChatRequest, ReviewJobRequestPayload, WorkerFrame } from './bridge-protocol.ts'
import type { ValuesSource } from './direction.ts'
import type { ProjectValuesContext } from './project-values.ts'
import type { LoadedRepoContext } from './repo-config.ts'
import type { AgentMessage, AgentProvider, AgentRequest, JsonValue, PublicationPublisher, Result, TaskFailure, Usage } from './types.ts'
import { randomUUID } from 'node:crypto'
import { formatOpenAIChatResponse, formatOpenAIError, parseRelayFrame } from './bridge-protocol.ts'
import { DEFAULT_REPO_CONFIG, parseRepoConfig } from './repo-config.ts'
import { adversarialReviewPreset, conversationPreset, createReviewTaskTypes, gatedReviewPreset, parseReviewReport, parseReviewSnapshot } from './review.ts'
import { createRunner } from './runner.ts'
import { openStore } from './store.ts'
import { err, ok } from './types.ts'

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
  capabilities?: BridgeCapability[]
  providers?: BridgeProviderStatus[]
  allowChatProxy?: boolean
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype
}

const VALID_VALUES_SOURCES = new Set<ValuesSource>(['vision', 'agents_only', 'none'])

function parseRepoContextPayload(raw: unknown): Result<LoadedRepoContext> {
  if (raw === undefined || raw === null)
    return ok({ config: DEFAULT_REPO_CONFIG, learnings: null, agentsInstructions: null })
  if (!isPlainRecord(raw))
    return err({ _tag: 'Configuration', message: 'Review job repoContext must be a JSON object.' })

  let config = DEFAULT_REPO_CONFIG
  if (raw.config !== undefined) {
    const parsedConfig = typeof raw.config === 'string'
      ? parseRepoConfig(raw.config)
      : isPlainRecord(raw.config)
        ? parseRepoConfig(JSON.stringify(raw.config))
        : err({ _tag: 'Configuration' as const, message: 'Review job repoContext.config must be a RepoConfig object or YAML string.' })
    if (parsedConfig._tag === 'Err')
      return parsedConfig
    config = parsedConfig.value
  }

  let learnings: string | null = null
  if (raw.learnings !== undefined && raw.learnings !== null) {
    if (typeof raw.learnings !== 'string')
      return err({ _tag: 'Configuration', message: 'Review job repoContext.learnings must be a string or null.' })
    const trimmed = raw.learnings.trim().slice(0, 8_000)
    learnings = trimmed.length > 0 ? trimmed : null
  }

  let agentsInstructions: string | null = null
  if (raw.agentsInstructions !== undefined && raw.agentsInstructions !== null) {
    if (typeof raw.agentsInstructions !== 'string')
      return err({ _tag: 'Configuration', message: 'Review job repoContext.agentsInstructions must be a string or null.' })
    const trimmed = raw.agentsInstructions.trim().slice(0, 8_000)
    agentsInstructions = trimmed.length > 0 ? trimmed : null
  }

  return ok({ config, learnings, agentsInstructions })
}

function parseProjectValuesPayload(raw: unknown): Result<ProjectValuesContext | undefined> {
  if (raw === undefined || raw === null)
    return ok(undefined)
  if (!isPlainRecord(raw))
    return err({ _tag: 'Configuration', message: 'Review job projectValues must be a JSON object.' })

  const parseBounded = (value: unknown, limit: number, field: string): Result<string | null> => {
    if (value === undefined || value === null)
      return ok(null)
    if (typeof value !== 'string')
      return err({ _tag: 'Configuration', message: `Review job projectValues.${field} must be a string or null.` })
    const trimmed = value.trim()
    if (trimmed.length === 0)
      return ok(null)
    return ok(trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit).trimEnd()}\n[... truncated ...]`)
  }

  const vision = parseBounded(raw.vision, 12_000, 'vision')
  if (vision._tag === 'Err')
    return vision
  const agents = parseBounded(raw.agents, 6_000, 'agents')
  if (agents._tag === 'Err')
    return agents
  const glossaryBanned = parseBounded(raw.glossaryBanned, 2_500, 'glossaryBanned')
  if (glossaryBanned._tag === 'Err')
    return glossaryBanned

  let adrTitles: string[] = []
  if (raw.adrTitles !== undefined) {
    if (!Array.isArray(raw.adrTitles) || raw.adrTitles.length > 40
      || raw.adrTitles.some(item => typeof item !== 'string' || item.trim().length === 0 || item.length > 256)) {
      return err({ _tag: 'Configuration', message: 'Review job projectValues.adrTitles must be a bounded list of strings.' })
    }
    adrTitles = raw.adrTitles.map(item => (item as string).trim())
  }

  let valuesSource: ValuesSource
  if (raw.valuesSource !== undefined) {
    if (typeof raw.valuesSource !== 'string' || !VALID_VALUES_SOURCES.has(raw.valuesSource as ValuesSource))
      return err({ _tag: 'Configuration', message: 'Review job projectValues.valuesSource must be vision, agents_only, or none.' })
    valuesSource = raw.valuesSource as ValuesSource
  }
  else {
    valuesSource = vision.value !== null ? 'vision' : agents.value !== null ? 'agents_only' : 'none'
  }

  return ok({
    valuesSource,
    vision: vision.value,
    agents: agents.value,
    glossaryBanned: glossaryBanned.value,
    adrTitles,
  })
}

async function executeReviewJob(
  payload: ReviewJobRequestPayload,
  provider: AgentProvider,
  jobId: string,
  signal: AbortSignal,
): Promise<Result<{ report: JsonValue, proofScript?: string }>> {
  if (signal.aborted)
    return err({ _tag: 'Permanent', message: 'Review job was cancelled.' })

  const parsedSnapshot = parseReviewSnapshot(payload.snapshot)
  if (parsedSnapshot._tag === 'Err')
    return parsedSnapshot
  if (parsedSnapshot.value.headSha !== payload.headSha || parsedSnapshot.value.baseSha !== payload.baseSha)
    return err({ _tag: 'Configuration', message: 'Review snapshot commits do not match headSha and baseSha.' })

  const parsedRepoContext = parseRepoContextPayload(payload.repoContext)
  if (parsedRepoContext._tag === 'Err')
    return parsedRepoContext

  const parsedProjectValues = parseProjectValuesPayload(payload.projectValues)
  if (parsedProjectValues._tag === 'Err')
    return parsedProjectValues

  const repoContext = parsedRepoContext.value
  const projectValues = parsedProjectValues.value
  const useGate = payload.useGate === true
    || repoContext.config.gate?.enabled === true
    || (repoContext.config.checks?.length ?? 0) > 0

  const now = () => new Date()
  const store = openStore({ path: ':memory:', now })
  let onAbort: (() => void) | null = null

  try {
    const cancellableProvider: AgentProvider = {
      id: provider.id,
      ...(provider.inputTokenOverhead !== undefined ? { inputTokenOverhead: provider.inputTokenOverhead } : {}),
      generate(request) {
        return provider.generate({
          ...request,
          signal: AbortSignal.any([request.signal, signal]),
        })
      },
    }

    const taskTypes = createReviewTaskTypes({
      provider: cancellableProvider,
      snapshots: {
        read: async () => ok(parsedSnapshot.value),
      },
      ...(payload.proofEnabled ? { deferredProof: true } : {}),
      loadRepoContext: async () => ok(repoContext),
      ...(projectValues !== undefined ? { loadProjectValues: async () => ok(projectValues) } : {}),
    })

    const noopPublisher: PublicationPublisher = {
      authorize: async () => ok(undefined),
      reconcile: async () => ok(null),
      publish: async () => ok({ id: 'bridge-review-job', url: null, data: {} }),
    }

    const runner = createRunner({
      store,
      taskTypes,
      publisher: noopPublisher,
      now,
      concurrency: 1,
    })

    const baseWorkflow = useGate ? gatedReviewPreset() : adversarialReviewPreset()
    const workflow = {
      ...baseWorkflow,
      limits: {
        ...baseWorkflow.limits,
        maxAttempts: 1,
      },
    }

    const startedAt = now().toISOString()
    const started = runner.start({
      event: {
        id: `bridge-review:${jobId}`,
        source: 'manual',
        name: 'pull_request',
        action: 'opened',
        repository: { id: 1, fullName: payload.repository, installationId: 1 },
        actor: null,
        target: {
          _tag: 'PullRequest',
          number: payload.pullRequestNumber,
          headSha: payload.headSha,
          baseSha: payload.baseSha,
        },
        occurredAt: startedAt,
        receivedAt: startedAt,
        semanticKey: `bridge-review:${jobId}:${payload.repository}:${payload.pullRequestNumber}:${payload.headSha}`,
        data: { full: payload.full === true },
      },
      workflow,
      policy: {
        enabled: true,
        capabilities: ['repository:read', 'agent:invoke', 'github:comment', 'github:review'],
        maxConcurrency: 1,
      },
      configuration: {
        source: 'bridge-review-job',
        sha: payload.baseSha,
        digest: 'bridge-review-job-v1',
      },
      requestId: `bridge-review-${jobId}`,
    })
    if (started._tag === 'Err')
      return started

    const runId = started.value.id
    onAbort = () => {
      runner.cancel(runId, 'Review job cancelled by relay.')
    }
    if (signal.aborted) {
      onAbort()
      return err({ _tag: 'Permanent', message: 'Review job was cancelled.' })
    }
    signal.addEventListener('abort', onAbort, { once: true })

    await runner.drain()
    if (signal.aborted)
      return err({ _tag: 'Permanent', message: 'Review job was cancelled.' })

    const finished = runner.inspect(runId)
    if (!finished)
      return err({ _tag: 'Permanent', message: 'Review pipeline did not record a run result.' })
    if (finished.state._tag === 'Failed')
      return err(finished.state.error)
    if (finished.state._tag === 'Waiting')
      return err({ _tag: 'Capacity', message: finished.state.reason })
    if (finished.state._tag !== 'Succeeded')
      return err({ _tag: 'Permanent', message: `Review pipeline ended in state ${finished.state._tag}.` })

    const verifyOutput = finished.tasks.find(task => task.definition.uses === 'review.verify')?.output ?? null
    const parsedReport = parseReviewReport(verifyOutput)
    if (parsedReport._tag === 'Err' || verifyOutput === null) {
      return err({
        _tag: 'Permanent',
        message: parsedReport._tag === 'Err' ? parsedReport.error.message : 'Review pipeline did not produce a verified report.',
      })
    }
    let proofScript: string | undefined
    if (payload.proofEnabled && parsedReport.value.findings.length > 0) {
      const reviewTask = finished.tasks.find(task => task.definition.uses === 'review.adversarial' || task.definition.uses === 'review.planned')
      if (isPlainRecord(reviewTask?.output) && typeof reviewTask.output.proofScript === 'string' && reviewTask.output.proofScript.trim().length > 0)
        proofScript = reviewTask.output.proofScript
    }
    return ok({
      report: verifyOutput,
      ...(proofScript !== undefined ? { proofScript } : {}),
    })
  }
  finally {
    if (onAbort)
      signal.removeEventListener('abort', onAbort)
    store.close()
  }
}

async function executeConversationJob(
  payload: ConversationJobRequestPayload,
  provider: AgentProvider,
  jobId: string,
  signal: AbortSignal,
): Promise<Result<{ reply: string, usage: Usage }>> {
  if (signal.aborted)
    return err({ _tag: 'Permanent', message: 'Conversation job was cancelled.' })

  const parsedSnapshot = parseReviewSnapshot(payload.snapshot)
  if (parsedSnapshot._tag === 'Err')
    return parsedSnapshot
  if (parsedSnapshot.value.headSha !== payload.headSha || parsedSnapshot.value.baseSha !== payload.baseSha)
    return err({ _tag: 'Configuration', message: 'Conversation snapshot commits do not match headSha and baseSha.' })

  const parsedRepoContext = parseRepoContextPayload(payload.repoContext)
  if (parsedRepoContext._tag === 'Err')
    return parsedRepoContext

  const repoContext = parsedRepoContext.value
  const now = () => new Date()
  const store = openStore({ path: ':memory:', now })
  let onAbort: (() => void) | null = null

  try {
    const cancellableProvider: AgentProvider = {
      id: provider.id,
      ...(provider.inputTokenOverhead !== undefined ? { inputTokenOverhead: provider.inputTokenOverhead } : {}),
      generate(request) {
        return provider.generate({
          ...request,
          signal: AbortSignal.any([request.signal, signal]),
        })
      },
    }

    const taskTypes = createReviewTaskTypes({
      provider: cancellableProvider,
      snapshots: {
        read: async () => ok(parsedSnapshot.value),
      },
      loadRepoContext: async () => ok(repoContext),
    })

    const captured: { reply: string | null } = { reply: null }
    const noopPublisher: PublicationPublisher = {
      authorize: async () => ok(undefined),
      reconcile: async () => ok(null),
      publish: async (context) => {
        if (context.publication.effect._tag === 'Reply')
          captured.reply = context.publication.effect.body
        return ok({ id: 'bridge-conversation-job', url: null, data: {} })
      },
    }

    const runner = createRunner({
      store,
      taskTypes,
      publisher: noopPublisher,
      now,
      concurrency: 1,
    })

    const baseWorkflow = conversationPreset()
    const workflow = {
      ...baseWorkflow,
      limits: {
        ...baseWorkflow.limits,
        maxAttempts: 1,
      },
    }

    const startedAt = now().toISOString()
    const started = runner.start({
      event: {
        id: `bridge-conversation:${jobId}`,
        source: 'manual',
        name: 'octorun.conversation',
        action: 'created',
        repository: { id: 1, fullName: payload.repository, installationId: 1 },
        actor: null,
        target: {
          _tag: 'PullRequest',
          number: payload.pullRequestNumber,
          headSha: payload.headSha,
          baseSha: payload.baseSha,
        },
        occurredAt: startedAt,
        receivedAt: startedAt,
        semanticKey: `bridge-conversation:${jobId}:${payload.repository}:${payload.pullRequestNumber}:${payload.headSha}`,
        data: payload.conversation,
      },
      workflow,
      policy: {
        enabled: true,
        capabilities: ['repository:read', 'agent:invoke', 'github:comment', 'github:review'],
        maxConcurrency: 1,
      },
      configuration: {
        source: 'bridge-conversation-job',
        sha: payload.baseSha,
        digest: 'bridge-conversation-job-v1',
      },
      requestId: `bridge-conversation-${jobId}`,
    })
    if (started._tag === 'Err')
      return started

    const runId = started.value.id
    onAbort = () => {
      runner.cancel(runId, 'Conversation job cancelled by relay.')
    }
    if (signal.aborted) {
      onAbort()
      return err({ _tag: 'Permanent', message: 'Conversation job was cancelled.' })
    }
    signal.addEventListener('abort', onAbort, { once: true })

    await runner.drain()
    if (signal.aborted)
      return err({ _tag: 'Permanent', message: 'Conversation job was cancelled.' })

    const finished = runner.inspect(runId)
    if (!finished)
      return err({ _tag: 'Permanent', message: 'Conversation workflow did not record a run result.' })
    if (finished.state._tag === 'Failed')
      return err(finished.state.error)
    if (finished.state._tag === 'Waiting')
      return err({ _tag: 'Capacity', message: finished.state.reason })
    if (finished.state._tag !== 'Succeeded')
      return err({ _tag: 'Permanent', message: `Conversation workflow ended in state ${finished.state._tag}.` })

    if (captured.reply === null || !captured.reply.trim() || captured.reply.length > 12_000)
      return err({ _tag: 'Permanent', message: 'Conversation workflow returned an empty or excessive thread reply.' })

    return ok({ reply: captured.reply, usage: finished.usage })
  }
  finally {
    if (onAbort)
      signal.removeEventListener('abort', onAbort)
    store.close()
  }
}

export function startLocalBridge(options: LocalBridgeOptions): LocalBridge {
  if (typeof options.token !== 'string' || !options.token.trim())
    throw new Error('Configure a non-empty token for the local bridge.')
  const wsUrl = toWorkerWebSocketUrl(options.relayUrl)
  const workerId = options.workerId?.trim() || `octorun-worker-${randomUUID().slice(0, 8)}`
  const maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 64)
    throw new Error('maxConcurrency must be an integer between 1 and 64.')
  const capabilities: BridgeCapability[] = options.capabilities !== undefined
    ? [...new Set(options.capabilities)]
    : ['chat', 'review-job']
  if (capabilities.length === 0 || capabilities.length > 8)
    throw new Error('capabilities must contain between 1 and 8 supported bridge capabilities.')
  const providers = options.providers
  const allowChatProxy = options.allowChatProxy !== false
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

  const runReviewJob = (socket: WebSocket, jobId: string, payload: ReviewJobRequestPayload) => {
    const controller = new AbortController()
    const task: InFlightTask = {
      controller,
      cancelledByRelay: false,
      promise: Promise.resolve(),
    }

    emit({ _tag: 'JobStarted', jobId, model: payload.model ?? options.provider.id })

    task.promise = executeReviewJob(payload, options.provider, jobId, controller.signal)
      .then((result) => {
        if (task.cancelledByRelay || controller.signal.aborted)
          return
        if (result._tag === 'Ok') {
          sendFrame(socket, {
            _tag: 'ReviewJobResponse',
            jobId,
            status: 200,
            body: {
              ok: true,
              report: result.value.report,
              ...(result.value.proofScript !== undefined ? { proofScript: result.value.proofScript } : {}),
              providerId: options.provider.id,
            },
          })
          emit({ _tag: 'JobFinished', jobId, status: 200 })
          return
        }
        const status = failureStatus(result.error)
        sendFrame(socket, {
          _tag: 'ReviewJobResponse',
          jobId,
          status,
          body: formatOpenAIError(result.error.message, result.error._tag.toLowerCase()),
        })
        emit({ _tag: 'JobFinished', jobId, status, error: result.error.message })
      })
      .catch((error: unknown) => {
        if (task.cancelledByRelay || controller.signal.aborted)
          return
        const message = error instanceof Error ? error.message : 'Local review pipeline failed unexpectedly.'
        sendFrame(socket, {
          _tag: 'ReviewJobResponse',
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

  const runConversationJob = (socket: WebSocket, jobId: string, payload: ConversationJobRequestPayload) => {
    const controller = new AbortController()
    const task: InFlightTask = {
      controller,
      cancelledByRelay: false,
      promise: Promise.resolve(),
    }

    emit({ _tag: 'JobStarted', jobId, model: payload.model ?? options.provider.id })

    task.promise = executeConversationJob(payload, options.provider, jobId, controller.signal)
      .then((result) => {
        if (task.cancelledByRelay || controller.signal.aborted)
          return
        if (result._tag === 'Ok') {
          sendFrame(socket, {
            _tag: 'ConversationJobResponse',
            jobId,
            status: 200,
            body: {
              ok: true,
              repository: payload.repository,
              pullRequestNumber: payload.pullRequestNumber,
              headSha: payload.headSha,
              baseSha: payload.baseSha,
              reply: result.value.reply,
              providerId: options.provider.id,
              usage: {
                inputTokens: result.value.usage.inputTokens,
                outputTokens: result.value.usage.outputTokens,
                costUsd: result.value.usage.costUsd,
              },
            },
          })
          emit({ _tag: 'JobFinished', jobId, status: 200 })
          return
        }
        const status = failureStatus(result.error)
        sendFrame(socket, {
          _tag: 'ConversationJobResponse',
          jobId,
          status,
          body: formatOpenAIError(result.error.message, result.error._tag.toLowerCase()),
        })
        emit({ _tag: 'JobFinished', jobId, status, error: result.error.message })
      })
      .catch((error: unknown) => {
        if (task.cancelledByRelay || controller.signal.aborted)
          return
        const message = error instanceof Error ? error.message : 'Local conversation workflow failed unexpectedly.'
        sendFrame(socket, {
          _tag: 'ConversationJobResponse',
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
    // Keep the timer ref'd so a long-running bridge process stays alive between
    // socket close and reconnect; close() clears reconnectTimer explicitly.
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, delayMs)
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
        capabilities,
        ...(providers !== undefined ? { providers } : {}),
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
          sendFrame(socket, { _tag: 'Pong', ...(frame.at !== undefined ? { at: frame.at } : {}) })
          return
        }
        if (frame._tag === 'Pong')
          return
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
          if (!allowChatProxy) {
            const message = 'Raw chat proxying is disabled on this bridge; use POST /v1/jobs/review.'
            sendFrame(socket, {
              _tag: 'ChatResponse',
              jobId: frame.jobId,
              status: 403,
              body: formatOpenAIError(message, 'authorization_error'),
            })
            emit({ _tag: 'JobFinished', jobId: frame.jobId, status: 403, error: message })
            return
          }
          runChatJob(socket, frame.jobId, frame.body)
          return
        }
        if (frame._tag === 'ReviewJobRequest') {
          if (closing) {
            sendFrame(socket, {
              _tag: 'ReviewJobResponse',
              jobId: frame.jobId,
              status: 503,
              body: formatOpenAIError('Local bridge worker is shutting down.', 'worker_unavailable'),
            })
            return
          }
          runReviewJob(socket, frame.jobId, frame.payload)
          return
        }
        if (frame._tag === 'ConversationJobRequest') {
          if (closing) {
            sendFrame(socket, {
              _tag: 'ConversationJobResponse',
              jobId: frame.jobId,
              status: 503,
              body: formatOpenAIError('Local bridge worker is shutting down.', 'worker_unavailable'),
            })
            return
          }
          runConversationJob(socket, frame.jobId, frame.payload)
          return
        }
        if (frame._tag === 'ChatCancel' || frame._tag === 'JobCancel') {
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
