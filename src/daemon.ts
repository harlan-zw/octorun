import type { AgentDriver, DriverRunContext, DriverTurnResult, VerifyFeedback } from './drivers/types.ts'
import type { DaemonProfile, PulldPlugin } from './profile.ts'
import type {
  ConcreteAgentBackend,
  DaemonDriverStatus,
  DaemonToRelayFrame,
  JobEventPayload,
  JobSpec,
  RelayToDaemonFrame,
  SafeOutputProposal,
  SafeOutputType,
} from './protocol.ts'
import type { PreparedSandbox } from './sandbox.ts'
import type { ScrubberOptions } from './scrubber.ts'
import type { Result, TaskFailure, Usage } from './types.ts'
import { randomUUID } from 'node:crypto'
import { hostname as osHostname } from 'node:os'
import { dirname } from 'node:path'
import { buildDriverSystemPrompt } from './drivers/proposals.ts'
import { PROVIDER_MODEL_ENV_KEYS, resolveProviderModel } from './model-tier.ts'
import { mergeDaemonProfile } from './profile.ts'
import {
  clampAllowedOutputsForTrustTier,
  MAX_SNAPSHOT_BYTES,
  MAX_VERIFY_OUTPUT_CHARS,
  parseJobSpec,
  PROTOCOL_VERSION,
} from './protocol.ts'
import { prepareJobSandbox } from './sandbox.ts'
import { redactSecrets, scrubProposal, truncateOutput } from './scrubber.ts'
import { err, isPlainObject, ok } from './types.ts'

const RECONNECT_MIN_MS = 1000
const RECONNECT_MAX_MS = 30_000
const STOP_DRAIN_TIMEOUT_MS = 10_000
const MAX_AGENT_LOG_CHARS = 8192

export interface PulldDaemonOptions {
  relayUrl: string
  token: string
  daemonId?: string
  hostname?: string
  pool?: string
  profile: DaemonProfile
  drivers: AgentDriver[]
  plugin?: PulldPlugin
  bwrapAvailable?: boolean
  env?: NodeJS.ProcessEnv
  fetch?: typeof globalThis.fetch
  createWebSocket?: (url: string) => WebSocket
  onLog?: (line: string) => void
}

export interface PulldDaemonHandle {
  stop: (reason?: string) => Promise<void>
  activeJobIds: () => string[]
}

interface ActiveJobEntry {
  jobId: string
  abortController: AbortController
  pids: Set<number>
  workspaceDir?: string
  cancelled: boolean
  cancelReason?: string
  timedOut: boolean
  feedbackQueue: VerifyFeedback[]
  feedbackWaiter: ((feedback: VerifyFeedback | null) => void) | null
  donePromise: Promise<void>
  doneResolve: () => void
}

function buildDaemonWsUrl(relayUrl: string, pool?: string): string {
  const trimmed = relayUrl.trim().replace(/\/+$/, '')
  const wsBase = trimmed
    .replace(/^https:\/\//i, 'wss://')
    .replace(/^http:\/\//i, 'ws://')
  const basePath = wsBase.endsWith('/ws/daemon') ? wsBase : `${wsBase}/ws/daemon`
  if (!pool)
    return basePath
  const sep = basePath.includes('?') ? '&' : '?'
  return `${basePath}${sep}pool=${encodeURIComponent(pool)}`
}

function decodeMessageData(data: unknown): string | null {
  if (typeof data === 'string')
    return data
  if (Buffer.isBuffer(data))
    return data.toString('utf8')
  if (data instanceof ArrayBuffer)
    return Buffer.from(data).toString('utf8')
  if (ArrayBuffer.isView(data))
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  return null
}

function parseRelayToDaemonFrame(raw: unknown): Result<RelayToDaemonFrame, TaskFailure> {
  if (!isPlainObject(raw) || typeof raw._tag !== 'string')
    return err({ _tag: 'Configuration', message: 'Relay frame must be an object with _tag.' })

  switch (raw._tag) {
    case 'RelayWelcome': {
      if (raw.version !== 1 || typeof raw.daemonId !== 'string' || typeof raw.pool !== 'string')
        return err({ _tag: 'Configuration', message: 'Invalid RelayWelcome frame.' })
      return ok({ _tag: 'RelayWelcome', version: 1, daemonId: raw.daemonId, pool: raw.pool })
    }
    case 'JobAssign': {
      const parsedJob = parseJobSpec(raw.job)
      if (parsedJob._tag === 'Err')
        return parsedJob
      return ok({ _tag: 'JobAssign', job: parsedJob.value })
    }
    case 'JobVerifyFeedback': {
      if (
        typeof raw.jobId !== 'string'
        || raw.jobId.length === 0
        || typeof raw.round !== 'number'
        || !Number.isSafeInteger(raw.round)
        || raw.round < 1
        || typeof raw.passed !== 'boolean'
        || typeof raw.outputTail !== 'string'
      ) {
        return err({ _tag: 'Configuration', message: 'Invalid JobVerifyFeedback frame.' })
      }
      return ok({
        _tag: 'JobVerifyFeedback',
        jobId: raw.jobId,
        round: raw.round,
        passed: raw.passed,
        outputTail: truncateOutput(raw.outputTail, MAX_VERIFY_OUTPUT_CHARS),
      })
    }
    case 'JobCancel': {
      if (typeof raw.jobId !== 'string' || raw.jobId.length === 0 || typeof raw.reason !== 'string')
        return err({ _tag: 'Configuration', message: 'Invalid JobCancel frame.' })
      return ok({ _tag: 'JobCancel', jobId: raw.jobId, reason: raw.reason })
    }
    case 'RelayPing': {
      if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts))
        return err({ _tag: 'Configuration', message: 'Invalid RelayPing frame.' })
      return ok({ _tag: 'RelayPing', ts: raw.ts })
    }
    case 'RelayError': {
      if (typeof raw.message !== 'string')
        return err({ _tag: 'Configuration', message: 'Invalid RelayError frame.' })
      if (raw.jobId !== undefined && typeof raw.jobId !== 'string')
        return err({ _tag: 'Configuration', message: 'Invalid RelayError jobId.' })
      return ok({
        _tag: 'RelayError',
        message: raw.message,
        ...(raw.jobId !== undefined ? { jobId: raw.jobId } : {}),
      })
    }
    default:
      return err({ _tag: 'Configuration', message: `Unsupported relay frame: ${raw._tag}.` })
  }
}

function mergeUsage(prev: Usage | undefined, next: Usage | undefined): Usage | undefined {
  if (!next)
    return prev
  if (!prev)
    return next
  const cached = (prev.cachedInputTokens ?? 0) + (next.cachedInputTokens ?? 0)
  const costUsd = prev.costUsd !== null && next.costUsd !== null
    ? prev.costUsd + next.costUsd
    : (prev.costUsd ?? next.costUsd)
  return {
    inputTokens: prev.inputTokens + next.inputTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    costUsd,
  }
}

function killTrackedProcesses(pids: ReadonlySet<number>): void {
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 0)
      continue
    try {
      process.kill(-pid, 'SIGTERM')
    }
    catch {
      // Process group may not exist or already exited; try direct PID fallback.
      try {
        process.kill(pid, 'SIGTERM')
      }
      catch {
        // Process already exited.
      }
    }
  }
}

function computeReconnectDelayMs(attempt: number): number {
  const exponential = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * (2 ** attempt))
  const jittered = Math.floor(exponential * (0.75 + Math.random() * 0.5))
  return Math.max(RECONNECT_MIN_MS, Math.min(RECONNECT_MAX_MS, jittered))
}

function validateSameOriginSnapshotUrl(relayUrl: string, snapshotUrl: string): Result<string, TaskFailure> {
  try {
    const relayOrigin = new URL(relayUrl).origin
    const parsed = new URL(snapshotUrl)
    if (parsed.origin !== relayOrigin || !/^\/v1\/snapshots\/[\w-]{4,128}$/.test(parsed.pathname)) {
      return err({ _tag: 'Authorization', message: 'Refusing snapshot download from untrusted origin or path.' })
    }
    return ok(parsed.toString())
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Invalid snapshotUrl or relayUrl.' })
  }
}

async function downloadSnapshot(
  fetchImpl: typeof globalThis.fetch,
  relayUrl: string,
  snapshotUrl: string,
  token: string,
  signal: AbortSignal,
): Promise<Result<Buffer, TaskFailure>> {
  const validated = validateSameOriginSnapshotUrl(relayUrl, snapshotUrl)
  if (validated._tag === 'Err')
    return validated

  const responseResult = await fetchImpl(validated.value, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
    signal,
  }).then(ok, (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    return err<TaskFailure>({ _tag: 'Transient', message: `Snapshot download failed: ${message}` })
  })
  if (responseResult._tag === 'Err')
    return responseResult

  const response = responseResult.value
  if (!response.ok) {
    return err({
      _tag: 'Transient',
      message: `Snapshot download failed with HTTP ${response.status}.`,
    })
  }

  const contentLengthHeader = response.headers?.get('content-length')
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader)
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_SNAPSHOT_BYTES) {
      return err({
        _tag: 'Permanent',
        message: `Snapshot size (${declaredBytes} bytes) exceeds ${MAX_SNAPSHOT_BYTES} byte limit.`,
      })
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    while (true) {
      const step = await reader.read().then(ok, (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        return err<TaskFailure>({ _tag: 'Transient', message: `Snapshot stream error: ${message}` })
      })
      if (step._tag === 'Err')
        return step
      if (step.value.done)
        break
      const chunk = step.value.value
      totalBytes += chunk.byteLength
      if (totalBytes > MAX_SNAPSHOT_BYTES) {
        await reader.cancel().catch(() => {
          // Stream cancellation failure is safe to ignore after size limit rejection.
        })
        return err({
          _tag: 'Permanent',
          message: `Snapshot exceeds ${MAX_SNAPSHOT_BYTES} byte limit.`,
        })
      }
      chunks.push(chunk)
    }
    return ok(Buffer.concat(chunks, totalBytes))
  }

  const bufResult = await response.arrayBuffer().then(
    ab => ok(Buffer.from(ab)),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({ _tag: 'Transient', message: `Snapshot read error: ${message}` })
    },
  )
  if (bufResult._tag === 'Err')
    return bufResult
  if (bufResult.value.byteLength > MAX_SNAPSHOT_BYTES) {
    return err({
      _tag: 'Permanent',
      message: `Snapshot exceeds ${MAX_SNAPSHOT_BYTES} byte limit.`,
    })
  }
  return bufResult
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Strips job sandbox workspace and root temp directory prefixes from log summaries. */
export function stripSandboxPathsFromSummary(summary: string, workspaceDir: string): string {
  const cleanWorkspace = workspaceDir.replace(/[\\/]+$/, '')
  if (!cleanWorkspace)
    return summary

  let out = summary
    .replaceAll(`${cleanWorkspace}/`, '')
    .replaceAll(`${cleanWorkspace}\\`, '')
    .replace(new RegExp(`${escapeRegexLiteral(cleanWorkspace)}(?![\\w.-])`, 'g'), '.')

  const rootDir = dirname(cleanWorkspace).replace(/[\\/]+$/, '')
  if (rootDir.length > 1 && rootDir !== cleanWorkspace) {
    out = out
      .replaceAll(`${rootDir}/`, '')
      .replaceAll(`${rootDir}\\`, '')
  }

  return out
}

function buildSystemPrompt(job: JobSpec, allowedOutputs: readonly SafeOutputType[]): string {
  return buildDriverSystemPrompt({ ...job, allowedOutputs: [...allowedOutputs] })
}

export function startPulldDaemon(options: PulldDaemonOptions): PulldDaemonHandle {
  const effectiveProfile = mergeDaemonProfile(options.profile, options.plugin?.profileOverride)
  const daemonId = options.daemonId ?? `pulld-${osHostname()}-${randomUUID().slice(0, 8)}`
  const host = options.hostname ?? osHostname()
  const fetchImpl = options.fetch ?? globalThis.fetch
  const env = options.env ?? process.env
  const wsFactory = options.createWebSocket ?? ((url: string) => new WebSocket(url))
  const wsUrl = buildDaemonWsUrl(options.relayUrl, options.pool)
  const scrubberOpts: ScrubberOptions = { privateDetails: effectiveProfile.privateDetails }

  const activeJobs = new Map<string, ActiveJobEntry>()
  const driverStatuses = new Map<ConcreteAgentBackend, DaemonDriverStatus>()

  let currentWs: WebSocket | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectAttempt = 0
  let stopped = false
  let stopPromise: Promise<void> | null = null

  const log = (message: string): void => {
    options.onLog?.(redactSecrets(message, scrubberOpts))
  }

  const sendFrame = (frame: DaemonToRelayFrame): void => {
    if (!currentWs || currentWs.readyState !== 1)
      return
    try {
      currentWs.send(JSON.stringify(frame))
    }
    catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      log(`Failed to send frame ${frame._tag}: ${msg}`)
    }
  }

  const emitJobEvent = (jobId: string, event: JobEventPayload): void => {
    let scrubbed: JobEventPayload = event
    if (event.type === 'agent.log') {
      const workspaceDir = activeJobs.get(jobId)?.workspaceDir
      const relativeSummary = workspaceDir
        ? stripSandboxPathsFromSummary(event.summary, workspaceDir)
        : event.summary
      scrubbed = {
        ...event,
        summary: truncateOutput(redactSecrets(relativeSummary, scrubberOpts), MAX_AGENT_LOG_CHARS),
      }
    }
    else if (event.type === 'job.proposal') {
      scrubbed = {
        ...event,
        proposal: scrubProposal(event.proposal, scrubberOpts),
      }
    }
    else if (event.type === 'job.completed' && event.message !== undefined) {
      scrubbed = {
        ...event,
        message: redactSecrets(event.message, scrubberOpts),
      }
    }
    sendFrame({ _tag: 'DaemonEvent', jobId, event: scrubbed })
  }

  const probeAllDrivers = async (): Promise<DaemonDriverStatus[]> => {
    const statuses = await Promise.all(
      options.drivers.map(async (driver): Promise<DaemonDriverStatus> => {
        return driver.probe().catch((error: unknown): DaemonDriverStatus => {
          const detail = error instanceof Error ? error.message : String(error)
          return { kind: driver.id, id: driver.id, ready: false, detail }
        })
      }),
    )
    driverStatuses.clear()
    for (const status of statuses)
      driverStatuses.set(status.kind, status)
    return statuses
  }

  const selectDriver = async (job: JobSpec): Promise<AgentDriver | null> => {
    if (driverStatuses.size === 0 && options.drivers.length > 0)
      await probeAllDrivers()

    const byId = new Map<ConcreteAgentBackend, AgentDriver>()
    for (const driver of options.drivers)
      byId.set(driver.id, driver)

    const isReady = (id: ConcreteAgentBackend): boolean => driverStatuses.get(id)?.ready === true

    if (job.backend !== 'auto') {
      const exact = byId.get(job.backend)
      return exact && isReady(exact.id) ? exact : null
    }

    const candidates: ConcreteAgentBackend[] = []
    if (effectiveProfile.defaultAgent !== 'auto')
      candidates.push(effectiveProfile.defaultAgent)
    for (const ordered of effectiveProfile.driverOrder) {
      if (!candidates.includes(ordered))
        candidates.push(ordered)
    }
    for (const driver of options.drivers) {
      if (!candidates.includes(driver.id))
        candidates.push(driver.id)
    }

    for (const candidateId of candidates) {
      const driver = byId.get(candidateId)
      if (driver && isReady(candidateId))
        return driver
    }
    return null
  }

  const wakeVerifyWaiter = (entry: ActiveJobEntry, feedback: VerifyFeedback | null): void => {
    if (entry.feedbackWaiter) {
      const resolve = entry.feedbackWaiter
      entry.feedbackWaiter = null
      resolve(feedback)
    }
  }

  const waitForVerifyFeedback = (entry: ActiveJobEntry): Promise<VerifyFeedback | null> => {
    if (entry.cancelled || entry.timedOut)
      return Promise.resolve(null)
    const queued = entry.feedbackQueue.shift()
    if (queued)
      return Promise.resolve(queued)
    return new Promise<VerifyFeedback | null>((resolve) => {
      entry.feedbackWaiter = resolve
    })
  }

  const cancelJob = (jobId: string, reason: string): void => {
    const entry = activeJobs.get(jobId)
    if (!entry || entry.cancelled)
      return
    entry.cancelled = true
    entry.cancelReason = reason
    entry.abortController.abort(new Error(reason))
    killTrackedProcesses(entry.pids)
    wakeVerifyWaiter(entry, null)
  }

  const raceWithAbort = <T>(
    promise: Promise<Result<T, TaskFailure>>,
    entry: ActiveJobEntry,
  ): Promise<Result<T, TaskFailure> | null> => {
    if (entry.abortController.signal.aborted) {
      promise.catch(() => {
        // Underlying driver rejection ignored after job abort.
      })
      return Promise.resolve(null)
    }
    return new Promise((resolve) => {
      const onAbort = (): void => {
        resolve(null)
      }
      entry.abortController.signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (result) => {
          entry.abortController.signal.removeEventListener('abort', onAbort)
          resolve(result)
        },
        (error: unknown) => {
          entry.abortController.signal.removeEventListener('abort', onAbort)
          const message = error instanceof Error ? error.message : String(error)
          resolve(err({ _tag: 'Transient', message: `Driver execution error: ${message}` }))
        },
      )
    })
  }

  const runAssignedJob = async (job: JobSpec): Promise<void> => {
    if (activeJobs.has(job.id)) {
      log(`Ignoring duplicate assignment for active job ${job.id}`)
      return
    }
    if (activeJobs.size >= effectiveProfile.concurrency) {
      emitJobEvent(job.id, {
        type: 'job.completed',
        status: 'failed',
        message: 'Daemon is at maximum concurrency.',
      })
      return
    }

    let doneResolve = (): void => {}
    const donePromise = new Promise<void>((resolve) => {
      doneResolve = resolve
    })

    const entry: ActiveJobEntry = {
      jobId: job.id,
      abortController: new AbortController(),
      pids: new Set<number>(),
      cancelled: false,
      timedOut: false,
      feedbackQueue: [],
      feedbackWaiter: null,
      donePromise,
      doneResolve,
    }
    activeJobs.set(job.id, entry)

    let sandbox: PreparedSandbox | null = null
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null
    let totalUsage: Usage | undefined

    const finishWithStatus = (
      status: 'succeeded' | 'failed' | 'cancelled',
      message?: string,
      usage?: Usage,
    ): void => {
      emitJobEvent(job.id, {
        type: 'job.completed',
        status,
        ...(message !== undefined ? { message } : {}),
        ...(usage !== undefined ? { usage } : {}),
      })
    }

    try {
      if (options.plugin?.authorizeJob) {
        const authResult = await Promise.resolve()
          .then(() => options.plugin!.authorizeJob!(job))
          .catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error)
            return err<TaskFailure>({ _tag: 'Authorization', message: `Plugin authorizeJob failed: ${message}` })
          })
        if (authResult._tag === 'Err') {
          finishWithStatus('failed', authResult.error.message)
          return
        }
      }

      if (entry.cancelled) {
        finishWithStatus('cancelled', entry.cancelReason ?? 'Job cancelled.')
        return
      }

      const driver = await selectDriver(job)
      if (!driver) {
        finishWithStatus('failed', `No ready driver available for backend "${job.backend}".`)
        return
      }

      let snapshotArchive: Buffer | undefined
      if (job.snapshotUrl) {
        const downloadResult = await downloadSnapshot(
          fetchImpl,
          options.relayUrl,
          job.snapshotUrl,
          options.token,
          entry.abortController.signal,
        )
        if (entry.cancelled) {
          finishWithStatus('cancelled', entry.cancelReason ?? 'Job cancelled.')
          return
        }
        if (downloadResult._tag === 'Err') {
          finishWithStatus('failed', downloadResult.error.message)
          return
        }
        snapshotArchive = downloadResult.value
      }

      const sandboxResult = await prepareJobSandbox({
        job,
        profile: effectiveProfile,
        ...(snapshotArchive ? { snapshotArchive } : {}),
        ...(options.bwrapAvailable !== undefined ? { bwrapAvailable: options.bwrapAvailable } : {}),
      })
      if (entry.cancelled) {
        if (sandboxResult._tag === 'Ok')
          sandbox = sandboxResult.value
        finishWithStatus('cancelled', entry.cancelReason ?? 'Job cancelled.')
        return
      }
      if (sandboxResult._tag === 'Err') {
        finishWithStatus('failed', sandboxResult.error.message)
        return
      }
      sandbox = sandboxResult.value
      entry.workspaceDir = sandbox.paths.workspaceDir

      const resolveDriverModel = (): string | undefined => {
        const explicitModel = job.model?.trim()
        if (explicitModel)
          return explicitModel

        const providerEnvModel = env[PROVIDER_MODEL_ENV_KEYS[driver.id]]?.trim()
        if (providerEnvModel)
          return providerEnvModel

        const allowGlobalModelEnv = job.backend !== 'auto'
        const profileModel = effectiveProfile.models[driver.id]?.trim()

        if (job.modelTier !== undefined) {
          const resolved = resolveProviderModel(driver.id, {
            tier: job.modelTier,
            env,
            allowGlobalModelEnv,
          })
          if (resolved._tag === 'Ok')
            return resolved.value
          log(`Failed to resolve model for driver "${driver.id}" with tier "${job.modelTier}": ${resolved.error.message}`)
          return profileModel || undefined
        }

        if (profileModel)
          return profileModel

        const resolved = resolveProviderModel(driver.id, {
          env,
          allowGlobalModelEnv,
        })
        if (resolved._tag === 'Ok')
          return resolved.value
        log(`Failed to resolve default model for driver "${driver.id}": ${resolved.error.message}`)
        return undefined
      }

      const model = resolveDriverModel()
      emitJobEvent(job.id, {
        type: 'job.claimed',
        daemonId,
        backend: driver.id,
        ...(model ? { model } : {}),
      })

      const clampedOutputs = clampAllowedOutputsForTrustTier(job.allowedOutputs, job.trustTier)
      const systemPrompt = buildSystemPrompt(job, clampedOutputs)
      const maxVerifyRounds = job.limits.maxVerifyRounds ?? 0

      timeoutTimer = setTimeout(() => {
        entry.timedOut = true
        entry.abortController.abort(new Error(`Job timed out after ${job.limits.timeoutSec}s`))
        killTrackedProcesses(entry.pids)
        wakeVerifyWaiter(entry, null)
      }, job.limits.timeoutSec * 1000)

      const makeContext = (round: number): DriverRunContext => ({
        job,
        trustTier: job.trustTier,
        round,
        ...(model ? { model } : {}),
        systemPrompt,
        userPrompt: job.prompt,
        sandbox: sandbox!.paths,
        signal: entry.abortController.signal,
        onEvent: (event: JobEventPayload) => {
          if (event.type === 'agent.log')
            emitJobEvent(job.id, event)
        },
        onProcess: (pid: number) => {
          if (Number.isInteger(pid) && pid > 0)
            entry.pids.add(pid)
        },
      })

      const processAndEmitProposals = async (
        proposals: readonly SafeOutputProposal[],
        currentRound: number,
      ): Promise<Result<{ hasPatchProposal: boolean }, TaskFailure>> => {
        let hasPatchProposal = false
        for (const rawProposal of proposals) {
          if (!clampedOutputs.includes(rawProposal.type)) {
            emitJobEvent(job.id, {
              type: 'agent.log',
              stream: 'system',
              summary: `Dropped disallowed proposal type "${rawProposal.type}" for trust tier "${job.trustTier}".`,
            })
            continue
          }
          let candidate = scrubProposal(rawProposal, scrubberOpts)
          if (options.plugin?.filterProposal) {
            const filtered = await Promise.resolve()
              .then(() => options.plugin!.filterProposal!(candidate, job))
              .catch((error: unknown) => {
                const message = error instanceof Error ? error.message : String(error)
                return err<TaskFailure>({ _tag: 'Authorization', message: `Plugin filterProposal failed: ${message}` })
              })
            if (filtered._tag === 'Err')
              return filtered
            if (filtered.value === null)
              continue
            candidate = scrubProposal(filtered.value, scrubberOpts)
          }
          if (candidate.type === 'propose_patch')
            hasPatchProposal = true
          emitJobEvent(job.id, {
            type: 'job.proposal',
            round: currentRound,
            proposal: candidate,
          })
        }
        return ok({ hasPatchProposal })
      }

      let round = 1
      let activeSessionId: string | undefined
      let turnOutcome = await raceWithAbort(driver.run(makeContext(round)), entry)

      while (true) {
        if (entry.cancelled) {
          finishWithStatus('cancelled', entry.cancelReason ?? 'Job cancelled.', totalUsage)
          return
        }
        if (entry.timedOut || turnOutcome === null) {
          finishWithStatus('failed', `Job timed out after ${job.limits.timeoutSec}s.`, totalUsage)
          return
        }
        if (turnOutcome._tag === 'Err') {
          const failureUsage = mergeUsage(totalUsage, turnOutcome.error.usage)
          finishWithStatus('failed', turnOutcome.error.message, failureUsage)
          return
        }

        const turnValue: DriverTurnResult = turnOutcome.value
        totalUsage = mergeUsage(totalUsage, turnValue.usage)
        if (turnValue.sessionId)
          activeSessionId = turnValue.sessionId

        let effectiveProposals = turnValue.proposals
        if (effectiveProposals.length === 0 && turnValue.finalText.trim().length > 0 && clampedOutputs.includes('comment')) {
          if (job.repo.prNumber !== undefined) {
            effectiveProposals = [{
              type: 'comment',
              target: 'pr',
              number: job.repo.prNumber,
              body: turnValue.finalText.trim().slice(0, 65_000),
            }]
          }
          else if (job.repo.issueNumber !== undefined) {
            effectiveProposals = [{
              type: 'comment',
              target: 'issue',
              number: job.repo.issueNumber,
              body: turnValue.finalText.trim().slice(0, 65_000),
            }]
          }
        }

        const proposalResult = await processAndEmitProposals(effectiveProposals, round)
        if (proposalResult._tag === 'Err') {
          finishWithStatus('failed', proposalResult.error.message, totalUsage)
          return
        }

        if (!proposalResult.value.hasPatchProposal || maxVerifyRounds <= 0 || !activeSessionId) {
          finishWithStatus('succeeded', undefined, totalUsage)
          return
        }

        const feedback = await waitForVerifyFeedback(entry)
        if (entry.cancelled) {
          finishWithStatus('cancelled', entry.cancelReason ?? 'Job cancelled.', totalUsage)
          return
        }
        if (entry.timedOut || feedback === null) {
          finishWithStatus('failed', `Timed out waiting for verification feedback on round ${round}.`, totalUsage)
          return
        }

        if (feedback.passed) {
          finishWithStatus('succeeded', undefined, totalUsage)
          return
        }

        if (round < maxVerifyRounds) {
          round += 1
          turnOutcome = await raceWithAbort(
            driver.resume(makeContext(round), activeSessionId, feedback),
            entry,
          )
          continue
        }

        finishWithStatus('succeeded', undefined, totalUsage)
        return
      }
    }
    catch (error: unknown) {
      if (entry.cancelled) {
        finishWithStatus('cancelled', entry.cancelReason ?? 'Job cancelled.', totalUsage)
      }
      else {
        const message = error instanceof Error ? error.message : String(error)
        finishWithStatus('failed', `Unexpected daemon error: ${message}`, totalUsage)
      }
    }
    finally {
      if (timeoutTimer)
        clearTimeout(timeoutTimer)
      if (sandbox) {
        await sandbox.cleanup().catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          log(`Sandbox cleanup failed for job ${job.id}: ${message}`)
        })
      }
      activeJobs.delete(job.id)
      entry.doneResolve()
    }
  }

  const handleRelayFrame = (frame: RelayToDaemonFrame): void => {
    switch (frame._tag) {
      case 'RelayWelcome': {
        log(`Connected to relay pool "${frame.pool}" as daemon "${frame.daemonId}".`)
        return
      }
      case 'RelayPing': {
        sendFrame({ _tag: 'DaemonPong', ts: frame.ts })
        return
      }
      case 'RelayError': {
        log(`Relay error${frame.jobId ? ` (${frame.jobId})` : ''}: ${frame.message}`)
        return
      }
      case 'JobAssign': {
        void runAssignedJob(frame.job)
        return
      }
      case 'JobVerifyFeedback': {
        const entry = activeJobs.get(frame.jobId)
        if (!entry)
          return
        const feedback: VerifyFeedback = {
          round: frame.round,
          passed: frame.passed,
          outputTail: frame.outputTail,
        }
        if (entry.feedbackWaiter)
          wakeVerifyWaiter(entry, feedback)
        else
          entry.feedbackQueue.push(feedback)
        return
      }
      case 'JobCancel': {
        cancelJob(frame.jobId, frame.reason)
      }
    }
  }

  const scheduleReconnect = (): void => {
    if (stopped || reconnectTimer !== null)
      return
    const delayMs = computeReconnectDelayMs(reconnectAttempt)
    reconnectAttempt += 1
    log(`Relay connection closed; reconnecting in ${delayMs}ms.`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (!stopped)
        connect()
    }, delayMs)
  }

  const connect = (): void => {
    if (stopped)
      return
    const ws = wsFactory(wsUrl)
    currentWs = ws

    ws.addEventListener('open', () => {
      if (stopped || currentWs !== ws)
        return
      reconnectAttempt = 0
      void probeAllDrivers().then((statuses) => {
        if (stopped || currentWs !== ws)
          return
        sendFrame({
          _tag: 'DaemonHello',
          version: PROTOCOL_VERSION,
          token: options.token,
          daemonId,
          hostname: host,
          maxConcurrency: effectiveProfile.concurrency,
          drivers: statuses,
        })
      })
    })

    ws.addEventListener('message', (event: MessageEvent) => {
      if (stopped || currentWs !== ws)
        return
      const text = decodeMessageData(event.data)
      if (text === null) {
        log('Ignoring unsupported binary relay message.')
        return
      }
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(text)
      }
      catch {
        log('Ignoring malformed JSON frame from relay.')
        return
      }
      const frameResult = parseRelayToDaemonFrame(parsedJson)
      if (frameResult._tag === 'Err') {
        log(`Ignoring invalid relay frame: ${frameResult.error.message}`)
        return
      }
      handleRelayFrame(frameResult.value)
    })

    ws.addEventListener('error', () => {
      log('Relay WebSocket error encountered.')
    })

    ws.addEventListener('close', () => {
      if (currentWs === ws)
        currentWs = null
      if (!stopped)
        scheduleReconnect()
    })
  }

  connect()

  const stop = (reason?: string): Promise<void> => {
    if (stopPromise)
      return stopPromise
    stopped = true
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }

    stopPromise = (async () => {
      if (activeJobs.size > 0) {
        const drainAll = Promise.all([...activeJobs.values()].map(entry => entry.donePromise))
        let drainTimer: ReturnType<typeof setTimeout> | null = null
        const timeoutPromise = new Promise<'timeout'>((resolve) => {
          drainTimer = setTimeout(resolve, STOP_DRAIN_TIMEOUT_MS, 'timeout')
        })
        const outcome = await Promise.race([
          drainAll.then(() => 'drained' as const),
          timeoutPromise,
        ])
        if (drainTimer !== null)
          clearTimeout(drainTimer)

        if (outcome === 'timeout' && activeJobs.size > 0) {
          const cancelReason = reason ?? 'Daemon shutting down.'
          for (const jobId of [...activeJobs.keys()])
            cancelJob(jobId, cancelReason)
          await Promise.allSettled([...activeJobs.values()].map(entry => entry.donePromise))
        }
      }

      if (currentWs && (currentWs.readyState === 0 || currentWs.readyState === 1)) {
        try {
          currentWs.close(1000, reason ?? 'Daemon stopped')
        }
        catch {
          // Socket may already be closing or closed.
        }
      }
      currentWs = null
    })()

    return stopPromise
  }

  return {
    stop,
    activeJobIds: () => [...activeJobs.keys()],
  }
}
