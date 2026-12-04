import type { ReviewJobRequestPayload } from './bridge-protocol.ts'
import type { ProofMode } from './config.ts'
import type { ProviderDependencies } from './providers.ts'
import type { ReviewFile, ReviewReport } from './review.ts'
import type { WorkflowRunner } from './runner.ts'
import type { Actor, AgentProvider, EventTarget, JsonValue, RepositoryRef, Result, RunRecord, WorkflowDefinition } from './types.ts'
import { Buffer } from 'node:buffer'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { parseRepositoryName } from './github-auth.ts'
import { createGitHubPublisher, overviewMarker, publicationMarker } from './github-publication.ts'
import { createGitHubClient, createGitHubSnapshotReader } from './github.ts'
import { loadTrustedProjectValues } from './project-values.ts'
import { createAcpProvider, createClaudeProvider, createOpenAICompatibleProvider } from './providers.ts'
import { loadTrustedRepoContext } from './repo-config.ts'
import { adversarialReviewPreset, createReviewTaskTypes, gatedReviewPreset, parseReviewReport } from './review.ts'
import { createRunner } from './runner.ts'
import { openStore } from './store.ts'
import { err, ok } from './types.ts'

const ACTION_ARTIFACT_VERSION = 1
const MAX_ACTION_ARTIFACT_BYTES = 2 * 1024 * 1024
const MAX_ACTION_RETRY_WAIT_MS = 90_000
const MAX_JOB_DISPATCH_RETRIES = 2
const MAX_JOB_DISPATCH_BODY_BYTES = 2 * 1024 * 1024
const MAX_JOB_DISPATCH_RETRY_WAIT_MS = 60_000
const DEFAULT_JOB_DISPATCH_RETRY_MS = 2_000
const JOB_DISPATCH_TIMEOUT_MS = 330_000

export type RelayMode = 'job' | 'chat'

async function drainActionRun(runner: WorkflowRunner, runId: string, now: () => Date, maxWaitMs = MAX_ACTION_RETRY_WAIT_MS): Promise<RunRecord | null> {
  const startedAt = Date.now()
  await runner.drain()
  let current = runner.inspect(runId)
  while (current && current.state._tag === 'Waiting') {
    const untilMs = Date.parse(current.state.until)
    const rawWait = Number.isFinite(untilMs) ? untilMs - now().getTime() : 1000
    const waitMs = Math.max(50, Math.min(30_000, rawWait))
    if (Date.now() - startedAt + waitMs > maxWaitMs)
      break
    await new Promise(resolveDelay => setTimeout(resolveDelay, waitMs))
    await runner.drain()
    current = runner.inspect(runId)
  }
  return current
}

function formatIncompleteRunReason(label: string, run: RunRecord | null): string {
  if (!run)
    return `${label} ended in state unknown.`
  if (run.state._tag === 'Failed')
    return run.state.error.message
  if (run.state._tag === 'Waiting')
    return `${label} ended in state Waiting: ${run.state.reason}`
  if (run.state._tag === 'Cancelled' || run.state._tag === 'Skipped')
    return `${label} ended in state ${run.state._tag}: ${run.state.reason}`
  return `${label} ended in state ${run.state._tag}.`
}

export { ACTION_ARTIFACT_VERSION }

export interface GitHubActionOptions {
  repository: string
  pullRequestNumber: number
  token: string
  apiUrl?: string
  workspacePath?: string
  proofMode?: ProofMode
  provider?: AgentProvider
  relayUrl?: string
  relayToken?: string
  relayMode?: RelayMode
  model?: string
  postToGitHub?: boolean
  failOnActionable?: boolean
  useGate?: boolean
  outputFile?: string
  statePath?: string
  fetch?: typeof globalThis.fetch
  now?: () => Date
}

export interface GitHubActionOutcome {
  repository: string
  pullRequestNumber: number
  headSha: string
  baseSha?: string
  report: ReviewReport
  published: boolean
  shouldFail: boolean
  outputFile?: string
}

export interface GitHubActionArtifact {
  version: 1
  repository: string
  pullRequestNumber: number
  headSha: string
  baseSha: string
  report: ReviewReport
}

export type ActionArtifactInput = Pick<GitHubActionOutcome, 'repository' | 'pullRequestNumber' | 'headSha' | 'report'> & {
  baseSha?: string
}

export interface PublishActionArtifactOptions {
  artifactPath: string
  token: string
  expectedRepository?: string
  apiUrl?: string
  failOnActionable?: boolean
  statePath?: string
  fetch?: typeof globalThis.fetch
  now?: () => Date
}

export interface RunActionFromEnvOptions {
  dryRun?: boolean
  failOnActionable?: boolean
  proofMode?: ProofMode
  outputFile?: string
  publishFile?: string
  relayUrl?: string
  relayToken?: string
  relayMode?: RelayMode
  fetch?: typeof globalThis.fetch
  now?: () => Date
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const isCommitSha = (value: unknown): value is string => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value)

function firstNonEmpty(...values: Array<string | undefined>): string {
  for (const value of values) {
    const trimmed = value?.trim()
    if (trimmed)
      return trimmed
  }
  return ''
}

function normalizeRelayBaseUrl(relayUrl: string): string {
  try {
    const parsed = new URL(relayUrl)
    const trimmedPath = parsed.pathname.replace(/\/+$/, '')
    parsed.pathname = trimmedPath === '' ? '/v1' : trimmedPath
    return parsed.toString().replace(/\/+$/, '')
  }
  catch {
    return relayUrl
  }
}

function resolveRelayJobUrl(relayUrl: string): Result<string> {
  let parsed: URL
  try {
    parsed = new URL(relayUrl)
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Relay URL must be a valid http or https URL.' })
  }
  const loopback = parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  if ((parsed.protocol !== 'https:' && !loopback) || parsed.username || parsed.password)
    return err({ _tag: 'Configuration', message: 'Relay URL must use HTTPS or loopback HTTP without URL credentials.' })
  const trimmedPath = parsed.pathname.replace(/\/+$/, '')
  if (trimmedPath.endsWith('/v1/jobs/review'))
    parsed.pathname = trimmedPath
  else if (trimmedPath.endsWith('/v1'))
    parsed.pathname = `${trimmedPath}/jobs/review`
  else
    parsed.pathname = `${trimmedPath}/v1/jobs/review`
  parsed.hash = ''
  return ok(parsed.toString())
}

function parseRetryAfterMs(header: string | null, nowMs: number, attempt: number): number {
  if (!header)
    return DEFAULT_JOB_DISPATCH_RETRY_MS * (attempt + 1)
  const trimmed = header.trim()
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed)
    if (Number.isFinite(seconds) && seconds >= 0)
      return Math.round(seconds * 1000)
  }
  const dateMs = Date.parse(trimmed)
  if (Number.isFinite(dateMs))
    return Math.max(0, dateMs - nowMs)
  return DEFAULT_JOB_DISPATCH_RETRY_MS * (attempt + 1)
}

function extractRelayErrorMessage(body: unknown): string | null {
  if (!isRecord(body))
    return null
  if (isRecord(body.error) && typeof body.error.message === 'string' && body.error.message.trim())
    return body.error.message.trim()
  if (typeof body.error === 'string' && body.error.trim())
    return body.error.trim()
  if (typeof body.message === 'string' && body.message.trim())
    return body.message.trim()
  return null
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<Result<string>> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {
      // Discarding an oversized relay response body; cancel errors do not replace the size error.
    })
    return err({ _tag: 'Permanent', message: 'Octorun relay response exceeded the 2 MiB size limit.' })
  }
  if (!response.body) {
    const text = await response.text().then(ok, () => err({ _tag: 'Transient' as const, message: 'Failed to read response from the Octorun relay.' }))
    if (text._tag === 'Err')
      return text
    if (Buffer.byteLength(text.value, 'utf8') > maxBytes)
      return err({ _tag: 'Permanent', message: 'Octorun relay response exceeded the 2 MiB size limit.' })
    return text
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done)
        break
      totalBytes += next.value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {
          // Stream cancellation after detecting an oversized relay response.
        })
        return err({ _tag: 'Permanent', message: 'Octorun relay response exceeded the 2 MiB size limit.' })
      }
      chunks.push(next.value)
    }
  }
  catch {
    return err({ _tag: 'Transient', message: 'Failed to read response from the Octorun relay.' })
  }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  try {
    return ok(decoder.decode(Buffer.concat(chunks)))
  }
  catch {
    return err({ _tag: 'Permanent', message: 'Octorun relay returned invalid UTF-8.' })
  }
}

async function dispatchReviewJob(options: {
  jobUrl: string
  relayToken: string
  payload: ReviewJobRequestPayload
  fetch: typeof globalThis.fetch
  now: () => Date
}): Promise<Result<ReviewReport>> {
  let totalWaitedMs = 0
  for (let attempt = 0; attempt <= MAX_JOB_DISPATCH_RETRIES; attempt++) {
    const response = await Promise.resolve()
      .then(() => options.fetch(options.jobUrl, {
        method: 'POST',
        headers: {
          'authorization': `Bearer ${options.relayToken}`,
          'content-type': 'application/json',
          'accept': 'application/json',
          'user-agent': 'octorun',
        },
        body: JSON.stringify(options.payload),
        signal: AbortSignal.timeout(JOB_DISPATCH_TIMEOUT_MS),
        redirect: 'error',
      }))
      .then(ok)
      .catch(() => err({ _tag: 'Transient' as const, message: 'Failed to reach the Octorun relay for review job dispatch.' }))

    if (response._tag === 'Err')
      return response

    const res = response.value
    if (res.status === 503 && attempt < MAX_JOB_DISPATCH_RETRIES) {
      const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'), options.now().getTime(), attempt)
      await res.body?.cancel().catch(() => {
        // Discarding a 503 body before retrying; cancellation errors do not replace the retry path.
      })
      const remainingBudgetMs = MAX_JOB_DISPATCH_RETRY_WAIT_MS - totalWaitedMs
      if (remainingBudgetMs <= 0)
        return err({ _tag: 'Transient', message: 'Octorun relay remained unavailable (HTTP 503) after retry budget was exhausted.' })
      const waitMs = Math.min(retryAfterMs, remainingBudgetMs)
      totalWaitedMs += waitMs
      if (waitMs > 0)
        await new Promise(resolveDelay => setTimeout(resolveDelay, waitMs))
      continue
    }

    const rawText = await readBoundedResponseText(res, MAX_ACTION_ARTIFACT_BYTES)
    if (rawText._tag === 'Err')
      return rawText

    const decoded: unknown = (() => {
      try {
        return JSON.parse(rawText.value)
      }
      catch {
        return null
      }
    })()

    if (!res.ok) {
      const detail = extractRelayErrorMessage(decoded)
      if (res.status === 401 || res.status === 403)
        return err({ _tag: 'Authorization', message: detail ?? `Octorun relay rejected the client token (HTTP ${res.status}).` })
      if (res.status === 400 || res.status === 422)
        return err({ _tag: 'Configuration', message: detail ?? `Octorun relay rejected the review job payload (HTTP ${res.status}).` })
      if (res.status === 429)
        return err({ _tag: 'Capacity', message: detail ?? 'Octorun relay reached capacity (HTTP 429).' })
      if (res.status === 502 || res.status === 503 || res.status === 504)
        return err({ _tag: 'Transient', message: detail ?? `Octorun relay could not complete the review job (HTTP ${res.status}).` })
      return err({ _tag: 'Permanent', message: detail ?? `Octorun relay returned HTTP ${res.status}.` })
    }

    if (!isRecord(decoded) || decoded.ok !== true) {
      const detail = extractRelayErrorMessage(decoded)
      return err({ _tag: 'Permanent', message: detail ?? 'Octorun relay returned an invalid review job response.' })
    }

    if (decoded.repository !== undefined) {
      if (typeof decoded.repository !== 'string' || decoded.repository.toLowerCase() !== options.payload.repository.toLowerCase())
        return err({ _tag: 'Authorization', message: `Relay review response repository does not match ${options.payload.repository}.` })
    }
    if (decoded.pullRequestNumber !== undefined && decoded.pullRequestNumber !== options.payload.pullRequestNumber)
      return err({ _tag: 'Authorization', message: `Relay review response pull request number does not match #${options.payload.pullRequestNumber}.` })

    if (isRecord(decoded.report) && decoded.report.repository !== undefined) {
      if (typeof decoded.report.repository !== 'string' || decoded.report.repository.toLowerCase() !== options.payload.repository.toLowerCase())
        return err({ _tag: 'Authorization', message: `Relay review report repository does not match ${options.payload.repository}.` })
    }

    const parsedReport = parseReviewReport(decoded.report)
    if (parsedReport._tag === 'Err')
      return parsedReport

    if (parsedReport.value.headSha !== options.payload.headSha)
      return err({ _tag: 'Authorization', message: 'Relay review report headSha does not match the pull request head commit.' })
    if (parsedReport.value.baseSha !== options.payload.baseSha)
      return err({ _tag: 'Authorization', message: 'Relay review report baseSha does not match the pull request base commit.' })

    return parsedReport
  }

  return err({ _tag: 'Transient', message: 'Octorun relay remained unavailable (HTTP 503) after retries.' })
}

async function publishVerifiedReport(options: {
  client: ReturnType<typeof createStaticTokenGitHubClient>
  statePath?: string
  now: () => Date
  eventId: string
  semanticKey: string
  requestId: string
  configurationSource: string
  configurationSha: string
  configurationDigest: string
  repository: RepositoryRef
  actor: Actor
  pullRequestNumber: number
  headSha: string
  baseSha: string
  report: ReviewReport
  label: string
}): Promise<Result<void>> {
  const store = openStore({ path: options.statePath ?? ':memory:', now: options.now })
  try {
    const disabledProvider: AgentProvider = {
      id: 'publish-only',
      async generate() {
        return err({ _tag: 'Authorization', message: 'Agent invocation is disabled during report publication.' })
      },
    }
    const taskTypes = createReviewTaskTypes({
      provider: disabledProvider,
      snapshots: createGitHubSnapshotReader(options.client),
    })
    const runner = createRunner({
      store,
      taskTypes,
      publisher: createGitHubPublisher({ client: options.client }),
      now: options.now,
      concurrency: 1,
    })

    const preset = adversarialReviewPreset()
    const workflow: WorkflowDefinition = {
      ...preset,
      tasks: [
        { id: 'publish', uses: 'review.publish', with: { report: { $ref: 'event.data.report' } } },
      ],
    }
    const started = runner.start({
      event: {
        id: options.eventId,
        source: 'manual',
        name: 'pull_request',
        action: 'publish',
        repository: options.repository,
        actor: options.actor,
        target: {
          _tag: 'PullRequest',
          number: options.pullRequestNumber,
          headSha: options.headSha,
          baseSha: options.baseSha,
        },
        occurredAt: options.now().toISOString(),
        receivedAt: options.now().toISOString(),
        semanticKey: options.semanticKey,
        data: { report: options.report as unknown as JsonValue },
      },
      workflow,
      policy: { enabled: true, capabilities: ['github:comment', 'github:review'], maxConcurrency: 1 },
      configuration: { source: options.configurationSource, sha: options.configurationSha, digest: options.configurationDigest },
      requestId: options.requestId,
    })
    if (started._tag === 'Err')
      return started
    const finished = await drainActionRun(runner, started.value.id, options.now)
    if (!finished || finished.state._tag !== 'Succeeded')
      return err({ _tag: 'Permanent', message: formatIncompleteRunReason(options.label, finished) })
    return ok(undefined)
  }
  finally {
    store.close()
  }
}

/**
 * Builds a static-token GitHubClient suitable for stateless GitHub Actions (`GITHUB_TOKEN`).
 */
export function createStaticTokenGitHubClient(options: {
  token: string
  apiUrl?: string
  fetch?: typeof globalThis.fetch
  now?: () => number
}) {
  const auth = {
    appId: 0,
    async identity() {
      return ok({ id: 0, slug: 'github-actions' })
    },
    async token() {
      return ok({ token: options.token, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), installationId: 1 })
    },
    invalidate() {},
  }
  const client = createGitHubClient({
    auth,
    ...(options.apiUrl ? { apiUrl: options.apiUrl } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.now ? { now: options.now } : {}),
  })
  return {
    ...client,
    async botIdentity() {
      return ok({ id: 41898282, login: 'github-actions[bot]', kind: 'Bot' as const })
    },
  }
}

/**
 * Parses pull request number and repository from a GitHub Actions event JSON file.
 */
export async function readGitHubActionEvent(eventPath: string, fallbackRepository?: string, explicitPullRequestNumber?: string): Promise<Result<{ repository: string, pullRequestNumber: number }>> {
  const raw = await readFile(eventPath, 'utf8').then(ok, () => err({ _tag: 'Configuration', message: `Cannot read GITHUB_EVENT_PATH: ${eventPath}.` }))
  if (raw._tag === 'Err')
    return raw
  const parsed: unknown = (() => {
    try {
      return JSON.parse(raw.value)
    }
    catch {
      return null
    }
  })()
  if (!isRecord(parsed))
    return err({ _tag: 'Configuration', message: 'GitHub Actions event payload is invalid JSON.' })
  const pr = isRecord(parsed.pull_request) ? parsed.pull_request : isRecord(parsed.issue) ? parsed.issue : null
  const repoObj = isRecord(parsed.repository) ? parsed.repository : null
  const repository = typeof repoObj?.full_name === 'string' ? repoObj.full_name : fallbackRepository
  const selectedNumber = explicitPullRequestNumber === undefined ? pr?.number : /^\d+$/.test(explicitPullRequestNumber) ? Number(explicitPullRequestNumber) : null
  const number = typeof selectedNumber === 'number' && Number.isSafeInteger(selectedNumber) && selectedNumber > 0 ? selectedNumber : null
  if (!repository || number === null)
    return err({ _tag: 'Configuration', message: 'The GitHub Actions event does not identify a repository and pull request number.' })
  return ok({ repository, pullRequestNumber: number })
}

/**
 * Strictly parses an untrusted fork-safe GitHub Action review artifact payload.
 */
export function parseActionArtifact(value: unknown): Result<GitHubActionArtifact> {
  if (!isRecord(value) || value.version !== ACTION_ARTIFACT_VERSION)
    return err({ _tag: 'Configuration', message: 'Review artifact must be a version 1 JSON object.' })
  if (typeof value.repository !== 'string')
    return err({ _tag: 'Configuration', message: 'Review artifact requires a repository name.' })
  const repository = parseRepositoryName(value.repository)
  if (repository._tag === 'Err')
    return repository
  if (typeof value.pullRequestNumber !== 'number' || !Number.isSafeInteger(value.pullRequestNumber) || value.pullRequestNumber <= 0)
    return err({ _tag: 'Configuration', message: 'Review artifact requires a positive pull request number.' })
  if (!isCommitSha(value.headSha) || !isCommitSha(value.baseSha))
    return err({ _tag: 'Configuration', message: 'Review artifact requires pinned headSha and baseSha commit SHAs.' })
  const report = parseReviewReport(value.report)
  if (report._tag === 'Err')
    return report
  if (report.value.headSha !== value.headSha || report.value.baseSha !== value.baseSha)
    return err({ _tag: 'Configuration', message: 'Review artifact commits do not match its verified report.' })
  return ok({
    version: ACTION_ARTIFACT_VERSION,
    repository: value.repository,
    pullRequestNumber: value.pullRequestNumber,
    headSha: value.headSha,
    baseSha: value.baseSha,
    report: report.value,
  })
}

/**
 * Writes a verified review outcome as a strict versioned artifact JSON file for fork-safe publishing.
 */
export async function writeActionArtifact(artifactPath: string, outcome: ActionArtifactInput): Promise<Result<GitHubActionArtifact>> {
  const parsed = parseActionArtifact({
    version: ACTION_ARTIFACT_VERSION,
    repository: outcome.repository,
    pullRequestNumber: outcome.pullRequestNumber,
    headSha: outcome.headSha,
    baseSha: outcome.baseSha ?? outcome.report.baseSha,
    report: outcome.report,
  })
  if (parsed._tag === 'Err')
    return parsed
  const resolvedPath = resolve(artifactPath)
  const written = await mkdir(dirname(resolvedPath), { recursive: true })
    .then(() => writeFile(resolvedPath, `${JSON.stringify(parsed.value, null, 2)}\n`, 'utf8'))
    .then(() => ok(parsed.value))
    .catch(() => err({ _tag: 'Permanent', message: `Cannot write review artifact to ${resolvedPath}.` }))
  return written
}

/**
 * Publishes a previously generated review artifact inside a trusted `workflow_run` job.
 *
 * Strictly parses the untrusted JSON artifact, verifies repository identity and live pull request
 * commits on GitHub, and delegates comment/review rendering to `review.publish` with zero agent execution.
 */
export async function publishActionArtifact(options: PublishActionArtifactOptions): Promise<Result<GitHubActionOutcome>> {
  const resolvedPath = resolve(options.artifactPath)
  const info = await stat(resolvedPath).then(ok, () => err({ _tag: 'Configuration', message: `Cannot read review artifact: ${resolvedPath}.` }))
  if (info._tag === 'Err')
    return info
  if (!info.value.isFile() || info.value.size > MAX_ACTION_ARTIFACT_BYTES)
    return err({ _tag: 'Configuration', message: 'Review artifact is missing or exceeds the 2 MiB size limit.' })
  const raw = await readFile(resolvedPath, 'utf8').then(ok, () => err({ _tag: 'Configuration', message: `Cannot read review artifact: ${resolvedPath}.` }))
  if (raw._tag === 'Err')
    return raw
  const decoded: unknown = (() => {
    try {
      return JSON.parse(raw.value)
    }
    catch {
      return null
    }
  })()
  const artifactResult = parseActionArtifact(decoded)
  if (artifactResult._tag === 'Err')
    return artifactResult
  const artifact = artifactResult.value

  if (options.expectedRepository) {
    const expected = parseRepositoryName(options.expectedRepository.trim())
    if (expected._tag === 'Err')
      return expected
    if (artifact.repository.toLowerCase() !== options.expectedRepository.trim().toLowerCase())
      return err({ _tag: 'Authorization', message: `Review artifact repository ${artifact.repository} does not match expected repository ${options.expectedRepository.trim()}.` })
  }

  const now = options.now ?? (() => new Date())
  const client = createStaticTokenGitHubClient({
    token: options.token,
    ...(options.apiUrl ? { apiUrl: options.apiUrl } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    now: () => now().getTime(),
  })
  const snapshot = await client.snapshot(artifact.repository, artifact.pullRequestNumber)
  if (snapshot._tag === 'Err')
    return snapshot
  if (snapshot.value.state !== 'open')
    return err({ _tag: 'Authorization', message: 'Pull request is closed; refusing to publish review artifact.' })
  if (snapshot.value.headSha !== artifact.headSha)
    return err({ _tag: 'Authorization', message: 'Pull request head commit changed after the review artifact was created.' })
  if (snapshot.value.baseSha !== artifact.baseSha)
    return err({ _tag: 'Authorization', message: 'Pull request base commit changed after the review artifact was created.' })

  const published = await publishVerifiedReport({
    client,
    ...(options.statePath ? { statePath: options.statePath } : {}),
    now,
    eventId: `action-publish:${artifact.headSha}`,
    semanticKey: `action-publish:${artifact.repository}:${artifact.pullRequestNumber}:${artifact.headSha}`,
    requestId: `action-publish-${artifact.headSha}`,
    configurationSource: 'github-action-publish',
    configurationSha: artifact.baseSha,
    configurationDigest: 'github-action-publish-v1',
    repository: snapshot.value.repository,
    actor: snapshot.value.author,
    pullRequestNumber: artifact.pullRequestNumber,
    headSha: artifact.headSha,
    baseSha: artifact.baseSha,
    report: artifact.report,
    label: 'Artifact publication',
  })
  if (published._tag === 'Err')
    return published
  return ok({
    repository: artifact.repository,
    pullRequestNumber: artifact.pullRequestNumber,
    headSha: artifact.headSha,
    baseSha: artifact.baseSha,
    report: artifact.report,
    published: true,
    shouldFail: options.failOnActionable === true && artifact.report.outcome === 'actionable',
  })
}

/**
 * Stateless single-shot GitHub Action runner.
 *
 * Uses the checked-out workspace on disk for Tier 1 read/search tools and optional Tier 2 proof,
 * runs the full adversarial review preset (or dispatches one verified review job over an Octorun relay),
 * and optionally publishes comments via GITHUB_TOKEN.
 */
export async function runGitHubAction(options: GitHubActionOptions): Promise<Result<GitHubActionOutcome>> {
  const effectiveRelayMode: RelayMode | undefined = options.relayUrl
    ? (options.relayMode ?? (options.provider ? 'chat' : 'job'))
    : options.relayMode
  const isJobDispatch = Boolean(options.relayUrl && effectiveRelayMode === 'job')
  let jobUrl: string | undefined
  let relayToken: string | undefined
  if (isJobDispatch) {
    relayToken = options.relayToken?.trim()
    if (!relayToken)
      return err({ _tag: 'Configuration', message: 'Octorun relay job dispatch requires a client token (relayToken).' })
    const resolvedUrl = resolveRelayJobUrl(options.relayUrl!)
    if (resolvedUrl._tag === 'Err')
      return resolvedUrl
    jobUrl = resolvedUrl.value
  }
  else if (!options.provider) {
    return err({ _tag: 'Configuration', message: 'GitHub Action requires either an agent provider or a relayUrl with relayMode "job".' })
  }

  const now = options.now ?? (() => new Date())
  const fetchFn = options.fetch ?? globalThis.fetch
  const client = createStaticTokenGitHubClient({
    token: options.token,
    ...(options.apiUrl ? { apiUrl: options.apiUrl } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    now: () => now().getTime(),
  })
  const snapshot = await client.snapshot(options.repository, options.pullRequestNumber)
  if (snapshot._tag === 'Err')
    return snapshot
  if (snapshot.value.state === 'closed')
    return err({ _tag: 'Configuration', message: 'Pull request is closed; skipping review.' })

  const repoMetadata = await client.repository(options.repository)
  const defaultSha = repoMetadata._tag === 'Ok'
    ? await client.readWorkflow(options.repository, '.octorun.yaml').then(res => res._tag === 'Ok' ? res.value.sha : snapshot.value.baseSha)
    : snapshot.value.baseSha
  const loadedRepo = await loadTrustedRepoContext(path => client.readFile(options.repository, path, defaultSha))
  if (loadedRepo._tag === 'Err')
    return loadedRepo
  const useGate = options.useGate === true
    || loadedRepo.value.config.gate?.enabled === true
    || (loadedRepo.value.config.checks?.length ?? 0) > 0
  const postToGitHub = options.postToGitHub !== false

  if (isJobDispatch && jobUrl && relayToken) {
    const snapshotReader = createGitHubSnapshotReader(client)
    const prTarget: Extract<EventTarget, { _tag: 'PullRequest' }> = {
      _tag: 'PullRequest',
      number: options.pullRequestNumber,
      headSha: snapshot.value.headSha,
      baseSha: snapshot.value.baseSha,
    }
    const reviewSnapshot = await snapshotReader.read(options.repository, prTarget, AbortSignal.timeout(30_000))
    if (reviewSnapshot._tag === 'Err')
      return reviewSnapshot
    const projectValues = await loadTrustedProjectValues(path => client.readFile(options.repository, path, defaultSha))
    if (projectValues._tag === 'Err')
      return projectValues

    const boundedSnapshot = { ...reviewSnapshot.value, files: [] as ReviewFile[], omittedFiles: reviewSnapshot.value.files.length }
    const payload: ReviewJobRequestPayload = {
      repository: options.repository,
      pullRequestNumber: options.pullRequestNumber,
      headSha: snapshot.value.headSha,
      baseSha: snapshot.value.baseSha,
      snapshot: boundedSnapshot as unknown as JsonValue,
      repoContext: loadedRepo.value as unknown as JsonValue,
      projectValues: projectValues.value as unknown as JsonValue,
      useGate,
      ...(options.model?.trim() ? { model: options.model.trim() } : {}),
    }

    // Account for JSON escaping, UTF-8, and all context in the relay's request cap.
    let remainingBytes = MAX_JOB_DISPATCH_BODY_BYTES - Buffer.byteLength(JSON.stringify(payload))
    if (remainingBytes < 0)
      return err({ _tag: 'Configuration', message: 'Trusted review context exceeds the relay request size limit.' })
    for (const file of reviewSnapshot.value.files) {
      const bytes = Buffer.byteLength(JSON.stringify(file)) + (boundedSnapshot.files.length > 0 ? 1 : 0)
      if (bytes > remainingBytes)
        continue
      boundedSnapshot.files.push(file)
      boundedSnapshot.omittedFiles--
      remainingBytes -= bytes
    }

    const dispatched = await dispatchReviewJob({
      jobUrl,
      relayToken,
      payload,
      fetch: fetchFn,
      now,
    })
    if (dispatched._tag === 'Err')
      return dispatched

    const report: ReviewReport = boundedSnapshot.omittedFiles > 0
      ? {
          ...dispatched.value,
          coverage: 'incomplete',
          outcome: dispatched.value.outcome === 'clean' ? 'incomplete' : dispatched.value.outcome,
          omittedFiles: Math.max(dispatched.value.omittedFiles, boundedSnapshot.omittedFiles),
        }
      : dispatched.value

    if (postToGitHub) {
      const published = await publishVerifiedReport({
        client,
        ...(options.statePath ? { statePath: options.statePath } : {}),
        now,
        eventId: `action:${snapshot.value.headSha}`,
        semanticKey: `action:${options.repository}:${options.pullRequestNumber}:${snapshot.value.headSha}`,
        requestId: `action-${snapshot.value.headSha}`,
        configurationSource: 'github-action-job-dispatch',
        configurationSha: defaultSha,
        configurationDigest: 'github-action-job-dispatch-v1',
        repository: snapshot.value.repository,
        actor: snapshot.value.author,
        pullRequestNumber: options.pullRequestNumber,
        headSha: snapshot.value.headSha,
        baseSha: snapshot.value.baseSha,
        report,
        label: 'Review publication',
      })
      if (published._tag === 'Err')
        return published
    }

    const resolvedOutputFile = options.outputFile ? resolve(options.outputFile) : undefined
    const outcome: GitHubActionOutcome = {
      repository: options.repository,
      pullRequestNumber: options.pullRequestNumber,
      headSha: snapshot.value.headSha,
      baseSha: snapshot.value.baseSha,
      report,
      published: postToGitHub,
      shouldFail: options.failOnActionable === true && report.outcome === 'actionable',
      ...(resolvedOutputFile ? { outputFile: resolvedOutputFile } : {}),
    }
    if (resolvedOutputFile) {
      const written = await writeActionArtifact(resolvedOutputFile, outcome)
      if (written._tag === 'Err')
        return written
    }
    return ok(outcome)
  }

  const store = openStore({ path: options.statePath ?? ':memory:', now })
  try {
    const workspacePath = options.workspacePath ? resolve(options.workspacePath) : undefined
    const proofMode: ProofMode = options.proofMode ?? 'off'
    const taskTypes = createReviewTaskTypes({
      provider: options.provider!,
      snapshots: createGitHubSnapshotReader(client),
      loadRepoContext: async () => loadedRepo,
      loadProjectValues: repository => loadTrustedProjectValues(path => client.readFile(repository, path, defaultSha)),
      ...(workspacePath
        ? {
            prepareWorkspace: async () => ok({
              path: workspacePath,
              proofMode,
              async cleanup() {},
            }),
          }
        : {}),
    })

    const publisher = createGitHubPublisher({ client })
    const noopPublisher = {
      authorize: async () => ok(undefined),
      reconcile: async () => ok(null),
      publish: async () => ok({ id: 'dry-run', url: null, data: { markers: [overviewMarker('review'), publicationMarker('dry-run')] } }),
    }
    const runner = createRunner({
      store,
      taskTypes,
      publisher: postToGitHub ? publisher : noopPublisher,
      now,
      concurrency: 1,
    })

    const workflow = useGate ? gatedReviewPreset() : adversarialReviewPreset()
    const capabilities: ('repository:read' | 'agent:invoke' | 'github:comment' | 'github:review' | 'github:check')[] = ['repository:read', 'agent:invoke', 'github:comment', 'github:review']
    const started = runner.start({
      event: {
        id: `action:${snapshot.value.headSha}`,
        source: 'manual',
        name: 'pull_request',
        action: 'action',
        repository: snapshot.value.repository,
        actor: snapshot.value.author,
        target: { _tag: 'PullRequest', number: options.pullRequestNumber, headSha: snapshot.value.headSha, baseSha: snapshot.value.baseSha },
        occurredAt: now().toISOString(),
        receivedAt: now().toISOString(),
        semanticKey: `action:${options.repository}:${options.pullRequestNumber}:${snapshot.value.headSha}`,
        data: { draft: snapshot.value.draft, state: snapshot.value.state },
      },
      workflow,
      policy: { enabled: true, capabilities, maxConcurrency: 1 },
      configuration: { source: 'github-action', sha: defaultSha, digest: 'github-action-v1' },
      requestId: `action-${snapshot.value.headSha}`,
    })
    if (started._tag === 'Err')
      return started
    const finished = await drainActionRun(runner, started.value.id, now)
    if (!finished || finished.state._tag !== 'Succeeded')
      return err({ _tag: 'Permanent', message: formatIncompleteRunReason('Review', finished) })
    const verifyOutput = finished.tasks.find(task => task.definition.uses === 'review.verify')?.output
    const parsed = parseReviewReport(verifyOutput)
    if (parsed._tag === 'Err')
      return parsed

    const resolvedOutputFile = options.outputFile ? resolve(options.outputFile) : undefined
    const outcome: GitHubActionOutcome = {
      repository: options.repository,
      pullRequestNumber: options.pullRequestNumber,
      headSha: snapshot.value.headSha,
      baseSha: snapshot.value.baseSha,
      report: parsed.value,
      published: postToGitHub,
      shouldFail: options.failOnActionable === true && parsed.value.outcome === 'actionable',
      ...(resolvedOutputFile ? { outputFile: resolvedOutputFile } : {}),
    }
    if (resolvedOutputFile) {
      const written = await writeActionArtifact(resolvedOutputFile, outcome)
      if (written._tag === 'Err')
        return written
    }
    return ok(outcome)
  }
  finally {
    store.close()
  }
}

/** Resolves an AgentProvider directly from GitHub Action environment variables. */
export function providerFromActionEnv(env: NodeJS.ProcessEnv = process.env, dependencies?: ProviderDependencies): Result<AgentProvider> {
  const kind = firstNonEmpty(env.INPUT_PROVIDER, env.OCTORUN_PROVIDER, 'http').toLowerCase()
  const model = firstNonEmpty(env.INPUT_MODEL, env.OCTORUN_MODEL)
  if (kind === 'claude') {
    const claudeEnv: NodeJS.ProcessEnv = { ...env }
    const oauthToken = firstNonEmpty(env.CLAUDE_CODE_OAUTH_TOKEN)
    if (oauthToken)
      claudeEnv.CLAUDE_CODE_OAUTH_TOKEN = oauthToken
    else
      delete claudeEnv.CLAUDE_CODE_OAUTH_TOKEN
    return ok(createClaudeProvider({
      command: firstNonEmpty(env.INPUT_COMMAND, 'claude'),
      model: model || 'claude-opus-5-5',
      stateDir: firstNonEmpty(env.RUNNER_TEMP, '/tmp'),
      env: claudeEnv,
      allowOAuthToken: Boolean(oauthToken),
    }))
  }
  if (kind === 'acp') {
    const command = firstNonEmpty(env.INPUT_COMMAND, env.OCTORUN_ACP_COMMAND)
    if (!command)
      return err({ _tag: 'Configuration', message: 'ACP provider in GitHub Action requires INPUT_COMMAND or OCTORUN_ACP_COMMAND.' })
    const rawArgs = firstNonEmpty(env.INPUT_ARGS)
    const args = rawArgs ? rawArgs.split(/\s+/) : []
    return ok(createAcpProvider({ command, args, ...(model ? { model } : {}), allowTools: true, readOnly: true, env }))
  }
  const relayUrl = firstNonEmpty(env.INPUT_RELAY_URL, env.OCTORUN_RELAY_URL)
  const baseUrl = relayUrl
    ? normalizeRelayBaseUrl(relayUrl)
    : firstNonEmpty(env.INPUT_BASE_URL, env.OCTORUN_BASE_URL, 'https://api.openai.com/v1')
  const apiKey = relayUrl
    ? firstNonEmpty(env.OCTORUN_CLIENT_TOKEN)
    : firstNonEmpty(env.INPUT_API_KEY, env.OCTORUN_API_KEY, env.OPENAI_API_KEY)
  const effectiveModel = model || (relayUrl ? 'default' : '')
  if (!effectiveModel || !apiKey) {
    return err({
      _tag: 'Configuration',
      message: relayUrl
        ? 'Octorun relay provider requires OCTORUN_CLIENT_TOKEN.'
        : 'HTTP provider requires model (INPUT_MODEL) and API key (INPUT_API_KEY or OCTORUN_API_KEY).',
    })
  }
  return createOpenAICompatibleProvider({ baseUrl, model: effectiveModel, apiKey }, dependencies)
}

/**
 * Executes either normal GitHub Action review mode or trusted `publish-file` mode from environment variables.
 */
export async function runActionFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: RunActionFromEnvOptions = {},
): Promise<Result<GitHubActionOutcome>> {
  const token = firstNonEmpty(env.GITHUB_TOKEN, env.INPUT_GITHUB_TOKEN)
  if (!token)
    return err({ _tag: 'Configuration', message: 'octorun action requires GITHUB_TOKEN.' })

  const apiUrl = firstNonEmpty(env.GITHUB_API_URL) || undefined
  const publishFile = firstNonEmpty(overrides.publishFile, env.INPUT_PUBLISH_FILE) || undefined
  const failOnActionable = overrides.failOnActionable ?? (env.INPUT_FAIL_ON_ACTIONABLE?.trim().toLowerCase() === 'true')

  if (publishFile) {
    const expectedRepository = firstNonEmpty(env.GITHUB_REPOSITORY) || undefined
    return publishActionArtifact({
      artifactPath: publishFile,
      token,
      ...(expectedRepository ? { expectedRepository } : {}),
      ...(apiUrl ? { apiUrl } : {}),
      failOnActionable,
      ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
      ...(overrides.now ? { now: overrides.now } : {}),
    })
  }

  const eventPath = firstNonEmpty(env.GITHUB_EVENT_PATH)
  if (!eventPath)
    return err({ _tag: 'Configuration', message: 'octorun action requires GITHUB_TOKEN and GITHUB_EVENT_PATH.' })

  const eventInfo = await readGitHubActionEvent(eventPath, firstNonEmpty(env.GITHUB_REPOSITORY) || undefined, firstNonEmpty(env.INPUT_PULL_REQUEST_NUMBER) || undefined)
  if (eventInfo._tag === 'Err')
    return eventInfo

  const rawProofMode = overrides.proofMode ?? firstNonEmpty(env.INPUT_PROOF_MODE, 'off')
  if (!['off', 'node-permission', 'bwrap'].includes(rawProofMode))
    return err({ _tag: 'Configuration', message: 'action --proof-mode must be off, node-permission, or bwrap.' })

  const outputFile = firstNonEmpty(overrides.outputFile, env.INPUT_OUTPUT_FILE) || undefined
  const dryRun = overrides.dryRun ?? (env.INPUT_DRY_RUN?.trim().toLowerCase() === 'true')
  const workspacePath = firstNonEmpty(env.GITHUB_WORKSPACE) || undefined

  const relayUrl = firstNonEmpty(overrides.relayUrl, env.INPUT_RELAY_URL, env.OCTORUN_RELAY_URL) || undefined
  const rawRelayMode = firstNonEmpty(overrides.relayMode, env.INPUT_RELAY_MODE, env.OCTORUN_RELAY_MODE).toLowerCase()
  let relayMode: RelayMode | undefined
  if (rawRelayMode) {
    if (rawRelayMode !== 'job' && rawRelayMode !== 'chat')
      return err({ _tag: 'Configuration', message: 'Relay mode must be job or chat.' })
    relayMode = rawRelayMode
  }
  else if (relayUrl) {
    relayMode = 'job'
  }

  if (relayUrl && relayMode === 'job') {
    const relayToken = firstNonEmpty(overrides.relayToken, env.OCTORUN_CLIENT_TOKEN)
    if (!relayToken)
      return err({ _tag: 'Configuration', message: 'Octorun relay job dispatch requires OCTORUN_CLIENT_TOKEN.' })
    const model = firstNonEmpty(env.INPUT_MODEL, env.OCTORUN_MODEL) || undefined
    return runGitHubAction({
      repository: eventInfo.value.repository,
      pullRequestNumber: eventInfo.value.pullRequestNumber,
      token,
      ...(apiUrl ? { apiUrl } : {}),
      ...(workspacePath ? { workspacePath } : {}),
      proofMode: rawProofMode as ProofMode,
      relayUrl,
      relayToken,
      relayMode: 'job',
      ...(model ? { model } : {}),
      postToGitHub: !dryRun,
      failOnActionable,
      ...(outputFile ? { outputFile } : {}),
      ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
      ...(overrides.now ? { now: overrides.now } : {}),
    })
  }

  const providerEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(overrides.relayUrl ? { INPUT_RELAY_URL: overrides.relayUrl } : {}),
    ...(overrides.relayToken ? { OCTORUN_CLIENT_TOKEN: overrides.relayToken } : {}),
  }
  const provider = providerFromActionEnv(providerEnv, overrides.fetch ? { fetch: overrides.fetch } : undefined)
  if (provider._tag === 'Err')
    return provider

  return runGitHubAction({
    repository: eventInfo.value.repository,
    pullRequestNumber: eventInfo.value.pullRequestNumber,
    token,
    ...(apiUrl ? { apiUrl } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    proofMode: rawProofMode as ProofMode,
    provider: provider.value,
    ...(relayUrl ? { relayUrl } : {}),
    ...(relayMode ? { relayMode } : {}),
    postToGitHub: !dryRun,
    failOnActionable,
    ...(outputFile ? { outputFile } : {}),
    ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
  })
}

export type { ReviewFile }
