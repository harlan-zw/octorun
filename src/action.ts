import type { ConversationJobRequestPayload, ReviewJobRequestPayload } from './bridge-protocol.ts'
import type { ProofMode } from './config.ts'
import type { ProviderDependencies } from './providers.ts'
import type { ReviewFile, ReviewReport } from './review.ts'
import type { WorkflowRunner } from './runner.ts'
import type { Actor, AgentProvider, EventTarget, JsonObject, JsonValue, PublicationPublisher, RepositoryRef, Result, RunRecord, TaskType, WorkflowDefinition } from './types.ts'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { githubId, githubObject, parseRepositoryName } from './github-auth.ts'
import { authorizeGitHubCommand, parseGitHubCommand } from './github-commands.ts'
import { createGitHubPublisher, isPulldFinding, overviewMarker, publicationMarker } from './github-publication.ts'
import { createGitHubClient, createGitHubSnapshotReader, githubRepositoryPath, parseGitHubActor } from './github.ts'
import { loadTrustedProjectValues } from './project-values.ts'
import { createAcpProvider, createClaudeProvider, createOpenAICompatibleProvider, resolveProviderModel } from './providers.ts'
import { loadTrustedRepoContext } from './repo-config.ts'
import { createReviewProofRunner, REVIEW_PROOF_MAX_SOURCE_BYTES } from './review-proof.ts'
import { adversarialReviewPreset, conversationPreset, createReviewTaskTypes, gatedReviewPreset, isIgnoredReviewFile, parseReviewReport } from './review.ts'
import { createRunner } from './runner.ts'
import { openStore } from './store.ts'
import { err, isJsonValue, ok } from './types.ts'

const ACTION_ARTIFACT_VERSION = 1
const MAX_ACTION_ARTIFACT_BYTES = 2 * 1024 * 1024
const MAX_ACTION_RETRY_WAIT_MS = 90_000
const MAX_JOB_DISPATCH_RETRIES = 2
const MAX_JOB_DISPATCH_BODY_BYTES = 2 * 1024 * 1024
const MAX_JOB_DISPATCH_RETRY_WAIT_MS = 60_000
const DEFAULT_JOB_DISPATCH_RETRY_MS = 2_000
const JOB_DISPATCH_TIMEOUT_MS = 330_000
const OIDC_REQUEST_TIMEOUT_MS = 15_000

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
  full?: boolean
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
  report?: ReviewReport
  published: boolean
  shouldFail: boolean
  outputFile?: string
  skipped?: boolean
  reply?: string
}

export interface GitHubActionReviewOutcome extends GitHubActionOutcome {
  report: ReviewReport
}

export interface GitHubActionArtifact {
  version: 1
  repository: string
  pullRequestNumber: number
  headSha: string
  baseSha: string
  report: ReviewReport
}

export type ActionArtifactInput = Pick<GitHubActionReviewOutcome, 'repository' | 'pullRequestNumber' | 'headSha' | 'report'> & {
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
  handle?: string
  triggerLabel?: string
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

function resolveRelayJobUrl(relayUrl: string, kind: 'review' | 'conversation' = 'review'): Result<string> {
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
  if (trimmedPath.endsWith('/v1/jobs/review') || trimmedPath.endsWith('/v1/jobs/conversation'))
    parsed.pathname = trimmedPath.replace(/\/(?:review|conversation)$/, `/${kind}`)
  else if (trimmedPath.endsWith('/v1'))
    parsed.pathname = `${trimmedPath}/jobs/${kind}`
  else
    parsed.pathname = `${trimmedPath}/v1/jobs/${kind}`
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
    return err({ _tag: 'Permanent', message: 'Pulld relay response exceeded the 2 MiB size limit.' })
  }
  if (!response.body) {
    const text = await response.text().then(ok, () => err({ _tag: 'Transient' as const, message: 'Failed to read response from the Pulld relay.' }))
    if (text._tag === 'Err')
      return text
    if (Buffer.byteLength(text.value, 'utf8') > maxBytes)
      return err({ _tag: 'Permanent', message: 'Pulld relay response exceeded the 2 MiB size limit.' })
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
        return err({ _tag: 'Permanent', message: 'Pulld relay response exceeded the 2 MiB size limit.' })
      }
      chunks.push(next.value)
    }
  }
  catch {
    return err({ _tag: 'Transient', message: 'Failed to read response from the Pulld relay.' })
  }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  try {
    return ok(decoder.decode(Buffer.concat(chunks)))
  }
  catch {
    return err({ _tag: 'Permanent', message: 'Pulld relay returned invalid UTF-8.' })
  }
}

function resolveOidcAudience(relayUrl: string, explicitAudience?: string): Result<string> {
  const trimmed = explicitAudience?.trim()
  if (trimmed)
    return ok(trimmed)
  try {
    return ok(new URL(relayUrl).origin)
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Relay URL must be a valid http or https URL.' })
  }
}

/** Requests a short-lived GitHub Actions OIDC JWT bound to the relay audience. */
export async function requestGitHubOidcToken(options: {
  requestUrl: string
  requestToken: string
  audience: string
  fetch?: typeof globalThis.fetch
}): Promise<Result<string>> {
  let targetUrl: URL
  try {
    targetUrl = new URL(options.requestUrl)
  }
  catch {
    return err({ _tag: 'Configuration', message: 'ACTIONS_ID_TOKEN_REQUEST_URL must be a valid URL.' })
  }
  const loopback = targetUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(targetUrl.hostname)
  if (targetUrl.protocol !== 'https:' && !loopback)
    return err({ _tag: 'Configuration', message: 'ACTIONS_ID_TOKEN_REQUEST_URL must use HTTPS or loopback HTTP.' })
  targetUrl.searchParams.set('audience', options.audience)

  const fetchFn = options.fetch ?? globalThis.fetch
  const response = await Promise.resolve()
    .then(() => fetchFn(targetUrl.toString(), {
      method: 'GET',
      headers: {
        'authorization': `Bearer ${options.requestToken}`,
        'accept': 'application/json',
        'user-agent': 'pulld',
      },
      signal: AbortSignal.timeout(OIDC_REQUEST_TIMEOUT_MS),
      redirect: 'error',
    }))
    .then(ok)
    .catch(() => err({ _tag: 'Transient' as const, message: 'Failed to request a GitHub Actions OIDC token.' }))

  if (response._tag === 'Err')
    return response

  const res = response.value
  const rawText = await readBoundedResponseText(res, 64 * 1024)
  if (rawText._tag === 'Err')
    return rawText

  if (!res.ok) {
    return err({
      _tag: 'Authorization',
      message: `GitHub Actions OIDC token request failed (HTTP ${res.status}). Ensure workflow permissions include id-token: write.`,
    })
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText.value)
  }
  catch {
    return err({ _tag: 'Permanent', message: 'GitHub Actions OIDC endpoint returned invalid JSON.' })
  }

  if (!isRecord(parsed) || typeof parsed.value !== 'string' || !parsed.value.trim())
    return err({ _tag: 'Permanent', message: 'GitHub Actions OIDC endpoint did not return a token value.' })

  return ok(parsed.value.trim())
}

async function resolveRelayJobToken(options: {
  relayUrl: string
  explicitToken?: string
  env: NodeJS.ProcessEnv
  fetch: typeof globalThis.fetch
}): Promise<Result<string>> {
  const staticToken = firstNonEmpty(options.explicitToken, options.env.PULLD_CLIENT_TOKEN)
  if (staticToken)
    return ok(staticToken)

  const oidcRequestUrl = firstNonEmpty(options.env.ACTIONS_ID_TOKEN_REQUEST_URL)
  const oidcRequestToken = firstNonEmpty(options.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)
  if (oidcRequestUrl && oidcRequestToken) {
    const audience = resolveOidcAudience(options.relayUrl, firstNonEmpty(options.env.INPUT_OIDC_AUDIENCE, options.env.PULLD_OIDC_AUDIENCE) || undefined)
    if (audience._tag === 'Err')
      return audience
    return requestGitHubOidcToken({
      requestUrl: oidcRequestUrl,
      requestToken: oidcRequestToken,
      audience: audience.value,
      fetch: options.fetch,
    })
  }

  return err({
    _tag: 'Configuration',
    message: 'Pulld relay job dispatch requires GitHub Actions OIDC (permissions: id-token: write) or PULLD_CLIENT_TOKEN.',
  })
}

async function dispatchReviewJob(options: {
  jobUrl: string
  relayToken: string
  payload: ReviewJobRequestPayload
  fetch: typeof globalThis.fetch
  now: () => Date
}): Promise<Result<{ report: ReviewReport, proofScript?: string }>> {
  let totalWaitedMs = 0
  for (let attempt = 0; attempt <= MAX_JOB_DISPATCH_RETRIES; attempt++) {
    const response = await Promise.resolve()
      .then(() => options.fetch(options.jobUrl, {
        method: 'POST',
        headers: {
          'authorization': `Bearer ${options.relayToken}`,
          'content-type': 'application/json',
          'accept': 'application/json',
          'user-agent': 'pulld',
        },
        body: JSON.stringify(options.payload),
        signal: AbortSignal.timeout(JOB_DISPATCH_TIMEOUT_MS),
        redirect: 'error',
      }))
      .then(ok)
      .catch(() => err({ _tag: 'Transient' as const, message: 'Failed to reach the Pulld relay for review job dispatch.' }))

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
        return err({ _tag: 'Transient', message: 'Pulld relay remained unavailable (HTTP 503) after retry budget was exhausted.' })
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
        return err({ _tag: 'Authorization', message: detail ?? `Pulld relay rejected the client token (HTTP ${res.status}).` })
      if (res.status === 400 || res.status === 422)
        return err({ _tag: 'Configuration', message: detail ?? `Pulld relay rejected the review job payload (HTTP ${res.status}).` })
      if (res.status === 429)
        return err({ _tag: 'Capacity', message: detail ?? 'Pulld relay reached capacity (HTTP 429).' })
      if (res.status === 502 || res.status === 503 || res.status === 504)
        return err({ _tag: 'Transient', message: detail ?? `Pulld relay could not complete the review job (HTTP ${res.status}).` })
      return err({ _tag: 'Permanent', message: detail ?? `Pulld relay returned HTTP ${res.status}.` })
    }

    if (!isRecord(decoded) || decoded.ok !== true) {
      const detail = extractRelayErrorMessage(decoded)
      return err({ _tag: 'Permanent', message: detail ?? 'Pulld relay returned an invalid review job response.' })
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

    const rawProofScript = typeof decoded.proofScript === 'string' ? decoded.proofScript.trim() : ''
    const proofScript = rawProofScript.length > 0 && Buffer.byteLength(rawProofScript, 'utf8') <= REVIEW_PROOF_MAX_SOURCE_BYTES
      ? rawProofScript
      : undefined

    return ok({
      report: parsedReport.value,
      ...(proofScript !== undefined ? { proofScript } : {}),
    })
  }

  return err({ _tag: 'Transient', message: 'Pulld relay remained unavailable (HTTP 503) after retries.' })
}

async function dispatchConversationJob(options: {
  jobUrl: string
  relayToken: string
  payload: ConversationJobRequestPayload
  fetch: typeof globalThis.fetch
  now: () => Date
}): Promise<Result<string>> {
  let totalWaitedMs = 0
  for (let attempt = 0; attempt <= MAX_JOB_DISPATCH_RETRIES; attempt++) {
    const response = await Promise.resolve()
      .then(() => options.fetch(options.jobUrl, {
        method: 'POST',
        headers: {
          'authorization': `Bearer ${options.relayToken}`,
          'content-type': 'application/json',
          'accept': 'application/json',
          'user-agent': 'pulld',
        },
        body: JSON.stringify(options.payload),
        signal: AbortSignal.timeout(JOB_DISPATCH_TIMEOUT_MS),
        redirect: 'error',
      }))
      .then(ok)
      .catch(() => err({ _tag: 'Transient' as const, message: 'Failed to reach the Pulld relay for conversation job dispatch.' }))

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
        return err({ _tag: 'Transient', message: 'Pulld relay remained unavailable (HTTP 503) after retry budget was exhausted.' })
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
        return err({ _tag: 'Authorization', message: detail ?? `Pulld relay rejected the client token (HTTP ${res.status}).` })
      if (res.status === 400 || res.status === 422)
        return err({ _tag: 'Configuration', message: detail ?? `Pulld relay rejected the conversation job payload (HTTP ${res.status}).` })
      if (res.status === 429)
        return err({ _tag: 'Capacity', message: detail ?? 'Pulld relay reached capacity (HTTP 429).' })
      if (res.status === 502 || res.status === 503 || res.status === 504)
        return err({ _tag: 'Transient', message: detail ?? `Pulld relay could not complete the conversation job (HTTP ${res.status}).` })
      return err({ _tag: 'Permanent', message: detail ?? `Pulld relay returned HTTP ${res.status}.` })
    }

    if (!isRecord(decoded) || decoded.ok !== true) {
      const detail = extractRelayErrorMessage(decoded)
      return err({ _tag: 'Permanent', message: detail ?? 'Pulld relay returned an invalid conversation job response.' })
    }

    if (decoded.repository !== undefined) {
      if (typeof decoded.repository !== 'string' || decoded.repository.toLowerCase() !== options.payload.repository.toLowerCase())
        return err({ _tag: 'Authorization', message: `Relay conversation response repository does not match ${options.payload.repository}.` })
    }
    if (decoded.pullRequestNumber !== undefined && decoded.pullRequestNumber !== options.payload.pullRequestNumber)
      return err({ _tag: 'Authorization', message: `Relay conversation response pull request number does not match #${options.payload.pullRequestNumber}.` })
    if (decoded.headSha !== undefined && decoded.headSha !== options.payload.headSha)
      return err({ _tag: 'Authorization', message: 'Relay conversation response headSha does not match the pull request head commit.' })
    if (decoded.baseSha !== undefined && decoded.baseSha !== options.payload.baseSha)
      return err({ _tag: 'Authorization', message: 'Relay conversation response baseSha does not match the pull request base commit.' })

    if (typeof decoded.reply !== 'string' || !decoded.reply.trim() || decoded.reply.length > 12_000)
      return err({ _tag: 'Permanent', message: 'Pulld relay returned an empty or excessive thread reply.' })

    return ok(decoded.reply)
  }

  return err({ _tag: 'Transient', message: 'Pulld relay remained unavailable (HTTP 503) after retries.' })
}

async function publishDirectEffect(options: {
  client: ReturnType<typeof createStaticTokenGitHubClient>
  statePath?: string
  now: () => Date
  eventId: string
  semanticKey: string
  requestId: string
  repository: RepositoryRef
  actor: Actor
  pullRequestNumber: number
  headSha: string
  baseSha: string
  taskId: string
  effect: { _tag: 'Comment', namespace: string, body: string } | { _tag: 'Reply', commentId: number, body: string }
  label: string
}): Promise<Result<void>> {
  const store = openStore({ path: options.statePath ?? ':memory:', now: options.now })
  try {
    const publishTask: TaskType = {
      id: 'action.publish-direct',
      version: '1',
      capabilities: options.effect._tag === 'Reply' ? ['github:review'] : ['github:comment'],
      input: value => isJsonValue(value) ? ok(value) : err({ _tag: 'Configuration', message: 'Invalid direct publish input.' }),
      output: value => isJsonValue(value) ? ok(value) : err({ _tag: 'Permanent', message: 'Invalid direct publish output.' }),
      async execute(context) {
        const published = options.effect._tag === 'Reply'
          ? await context.publish(`reply-${options.effect.commentId}`, {
              _tag: 'Reply',
              repository: options.repository.fullName,
              number: options.pullRequestNumber,
              commentId: options.effect.commentId,
              body: options.effect.body,
            })
          : await context.publish('response', {
              _tag: 'Comment',
              repository: options.repository.fullName,
              number: options.pullRequestNumber,
              namespace: options.effect.namespace,
              body: options.effect.body,
            })
        return published._tag === 'Err'
          ? { _tag: 'Failed', error: published.error }
          : { _tag: 'Succeeded', output: { publicationId: published.value } }
      },
    }
    const runner = createRunner({
      store,
      taskTypes: [publishTask],
      publisher: createGitHubPublisher({ client: options.client }),
      now: options.now,
      concurrency: 1,
    })
    const workflow: WorkflowDefinition = {
      version: 1,
      id: options.taskId,
      name: options.label,
      on: [],
      tasks: [{ id: 'publish', uses: 'action.publish-direct', with: {} }],
      concurrency: { mode: 'queue', group: 'target' },
      limits: { maxAttempts: 2, timeoutMs: 15_000, maxTokens: 1, maxCostUsd: null, maxDurationMs: 60_000 },
    }
    const started = runner.start({
      event: {
        id: options.eventId,
        source: 'manual',
        name: 'pulld.action',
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
        data: {},
      },
      workflow,
      policy: { enabled: true, capabilities: ['github:comment', 'github:review'], maxConcurrency: 1 },
      configuration: { source: 'github-action-direct-publish', sha: options.baseSha, digest: 'github-action-direct-publish-v1' },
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
    // Reports do not contain trusted evidence that existing findings are fixed.
    // Keep existing threads open, regardless of coverage or missing fingerprints.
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
  const parsed = await readRawGitHubActionEvent(eventPath)
  if (parsed._tag === 'Err')
    return parsed
  return extractEventIdentity(parsed.value, fallbackRepository, explicitPullRequestNumber)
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
export async function publishActionArtifact(options: PublishActionArtifactOptions): Promise<Result<GitHubActionReviewOutcome>> {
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
 * runs the full adversarial review preset (or dispatches one verified review job over a Pulld relay),
 * and optionally publishes comments via GITHUB_TOKEN.
 */
export async function runGitHubAction(options: GitHubActionOptions): Promise<Result<GitHubActionReviewOutcome>> {
  const effectiveRelayMode: RelayMode | undefined = options.relayUrl
    ? (options.relayMode ?? (options.provider ? 'chat' : 'job'))
    : options.relayMode
  const isJobDispatch = Boolean(options.relayUrl && effectiveRelayMode === 'job')
  let jobUrl: string | undefined
  let relayToken: string | undefined
  if (isJobDispatch) {
    relayToken = options.relayToken?.trim()
    if (!relayToken)
      return err({ _tag: 'Configuration', message: 'Pulld relay job dispatch requires a client token (relayToken).' })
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
    ? await client.readWorkflow(options.repository, '.pulld.yaml').then(res => res._tag === 'Ok' ? res.value.sha : snapshot.value.baseSha)
    : snapshot.value.baseSha
  const loadedRepo = await loadTrustedRepoContext(path => client.readFile(options.repository, path, defaultSha))
  if (loadedRepo._tag === 'Err')
    return loadedRepo
  const useGate = options.full !== true && (
    options.useGate === true
    || loadedRepo.value.config.gate?.enabled === true
    || (loadedRepo.value.config.checks?.length ?? 0) > 0
  )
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
    const directionMode = loadedRepo.value.config.gate?.directionMode ?? 'shadow'
    const projectValues = await loadTrustedProjectValues(path => client.readFile(options.repository, path, defaultSha))
    if (projectValues._tag === 'Err' && useGate && directionMode === 'live')
      return projectValues
    const resolvedProjectValues = projectValues._tag === 'Ok'
      ? projectValues.value
      : { valuesSource: 'none', vision: null, agents: null, glossaryBanned: null, adrTitles: [] }

    const ignorePatterns = loadedRepo.value.config.review.ignorePaths
    const reviewableFiles = ignorePatterns.length > 0
      ? reviewSnapshot.value.files.filter(file => !isIgnoredReviewFile(file, ignorePatterns))
      : reviewSnapshot.value.files
    const boundedSnapshot = {
      ...reviewSnapshot.value,
      files: [] as ReviewFile[],
      omittedFiles: reviewableFiles.length,
    }
    const proofMode: ProofMode = options.proofMode ?? 'off'
    const runnerProofWorkspace = options.workspacePath && proofMode !== 'off' ? resolve(options.workspacePath) : undefined
    const payload: ReviewJobRequestPayload = {
      repository: options.repository,
      pullRequestNumber: options.pullRequestNumber,
      headSha: snapshot.value.headSha,
      baseSha: snapshot.value.baseSha,
      snapshot: boundedSnapshot as unknown as JsonValue,
      repoContext: loadedRepo.value as unknown as JsonValue,
      projectValues: resolvedProjectValues as unknown as JsonValue,
      useGate,
      ...(options.full ? { full: true } : {}),
      ...(runnerProofWorkspace ? { proofEnabled: true } : {}),
      ...(options.model?.trim() ? { model: options.model.trim() } : {}),
    }

    // Account for JSON escaping, UTF-8, and all context in the relay's request cap.
    let remainingBytes = MAX_JOB_DISPATCH_BODY_BYTES - Buffer.byteLength(JSON.stringify(payload))
    if (remainingBytes < 0)
      return err({ _tag: 'Configuration', message: 'Trusted review context exceeds the relay request size limit.' })
    for (const file of reviewableFiles) {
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

    let report: ReviewReport = boundedSnapshot.omittedFiles > 0
      ? {
          ...dispatched.value.report,
          coverage: 'incomplete',
          outcome: dispatched.value.report.outcome === 'clean' ? 'incomplete' : dispatched.value.report.outcome,
          omittedFiles: Math.max(dispatched.value.report.omittedFiles, boundedSnapshot.omittedFiles),
        }
      : dispatched.value.report

    if (runnerProofWorkspace && proofMode !== 'off' && dispatched.value.proofScript && report.findings.length > 0) {
      const proofRunner = createReviewProofRunner({
        workspace: runnerProofWorkspace,
        mode: proofMode,
        now,
      })
      const proofResult = await proofRunner.run(dispatched.value.proofScript)
      if (proofResult._tag === 'Ok') {
        const status = proofResult.value.outcome._tag
        report = {
          ...report,
          proof: {
            sourceSha256: proofResult.value.sourceSha256,
            sandboxMode: proofResult.value.sandboxMode,
            status,
          },
          // A single untargeted proofScript only proves a finding unambiguously when the report has one finding.
          ...(status === 'Passed' && report.findings.length === 1
            ? { findings: report.findings.map(finding => ({ ...finding, evidenceKind: 'proof' as const })) }
            : {}),
        }
      }
      else {
        report = {
          ...report,
          proof: {
            sourceSha256: createHash('sha256').update(dispatched.value.proofScript).digest('hex'),
            sandboxMode: proofMode,
            status: 'LaunchFailed',
          },
        }
      }
    }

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
    const outcome: GitHubActionReviewOutcome = {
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
        data: { draft: snapshot.value.draft, state: snapshot.value.state, ...(options.full ? { full: true } : {}) },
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
    const outcome: GitHubActionReviewOutcome = {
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
  const kind = firstNonEmpty(env.INPUT_PROVIDER, env.PULLD_PROVIDER, 'http').toLowerCase()
  const inputModel = firstNonEmpty(env.INPUT_MODEL)
  const modelTier = firstNonEmpty(env.INPUT_MODEL_TIER, env.PULLD_MODEL_TIER) || undefined
  if (kind === 'claude') {
    const resolvedModel = resolveProviderModel('claude', { ...(inputModel ? { model: inputModel } : {}), ...(modelTier ? { tier: modelTier } : {}), env })
    if (resolvedModel._tag === 'Err')
      return resolvedModel
    const claudeEnv: NodeJS.ProcessEnv = { ...env }
    const oauthToken = firstNonEmpty(env.CLAUDE_CODE_OAUTH_TOKEN)
    if (oauthToken)
      claudeEnv.CLAUDE_CODE_OAUTH_TOKEN = oauthToken
    else
      delete claudeEnv.CLAUDE_CODE_OAUTH_TOKEN
    return ok(createClaudeProvider({
      command: firstNonEmpty(env.INPUT_COMMAND, 'claude'),
      ...(resolvedModel.value ? { model: resolvedModel.value } : {}),
      stateDir: firstNonEmpty(env.RUNNER_TEMP, '/tmp'),
      env: claudeEnv,
      allowOAuthToken: Boolean(oauthToken),
    }))
  }
  if (kind === 'acp') {
    const command = firstNonEmpty(env.INPUT_COMMAND, env.PULLD_ACP_COMMAND)
    if (!command)
      return err({ _tag: 'Configuration', message: 'ACP provider in GitHub Action requires INPUT_COMMAND or PULLD_ACP_COMMAND.' })
    const resolvedModel = resolveProviderModel('acp', { ...(inputModel ? { model: inputModel } : {}), ...(modelTier ? { tier: modelTier } : {}), env })
    if (resolvedModel._tag === 'Err')
      return resolvedModel
    const rawArgs = firstNonEmpty(env.INPUT_ARGS)
    const args = rawArgs ? rawArgs.split(/\s+/) : []
    return ok(createAcpProvider({ command, args, ...(resolvedModel.value ? { model: resolvedModel.value } : {}), allowTools: true, readOnly: true, env }))
  }
  const relayUrl = firstNonEmpty(env.INPUT_RELAY_URL, env.PULLD_RELAY_URL)
  const relayClientToken = firstNonEmpty(env.PULLD_CLIENT_TOKEN)
  const explicitHttpApiKey = firstNonEmpty(env.INPUT_API_KEY, env.PULLD_API_KEY)
  if (!relayUrl && relayClientToken && !explicitHttpApiKey) {
    return err({
      _tag: 'Configuration',
      message: 'PULLD_CLIENT_TOKEN is set without PULLD_RELAY_URL. Set relay-url or PULLD_RELAY_URL for relay mode, or pass an explicit api-key / PULLD_API_KEY for direct HTTP mode.',
    })
  }
  const baseUrl = relayUrl
    ? normalizeRelayBaseUrl(relayUrl)
    : firstNonEmpty(env.INPUT_BASE_URL, env.PULLD_BASE_URL, 'https://api.openai.com/v1')
  const apiKey = relayUrl
    ? relayClientToken
    : firstNonEmpty(explicitHttpApiKey, env.OPENAI_API_KEY)
  const resolvedHttpModel = relayUrl
    ? ok(firstNonEmpty(inputModel, env.PULLD_MODEL) || 'default')
    : resolveProviderModel('http', { ...(inputModel ? { model: inputModel } : {}), ...(modelTier ? { tier: modelTier } : {}), env })
  if (resolvedHttpModel._tag === 'Err')
    return resolvedHttpModel
  const effectiveModel = resolvedHttpModel.value ?? ''
  if (!effectiveModel || !apiKey) {
    return err({
      _tag: 'Configuration',
      message: relayUrl
        ? 'Pulld relay provider requires PULLD_CLIENT_TOKEN.'
        : 'HTTP provider requires an API key (INPUT_API_KEY or PULLD_API_KEY).',
    })
  }
  return createOpenAICompatibleProvider({ baseUrl, model: effectiveModel, apiKey }, dependencies)
}

function skippedActionOutcome(repository: string, pullRequestNumber: number, headSha = ''): Result<GitHubActionOutcome> {
  return ok({
    repository,
    pullRequestNumber,
    headSha,
    published: false,
    shouldFail: false,
    skipped: true,
  })
}

async function readRawGitHubActionEvent(eventPath: string): Promise<Result<Record<string, unknown>>> {
  const raw = await readFile(eventPath, 'utf8').then(ok, () => err({ _tag: 'Configuration' as const, message: `Cannot read GITHUB_EVENT_PATH: ${eventPath}.` }))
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
  return ok(parsed)
}

function extractEventIdentity(
  parsed: Record<string, unknown>,
  fallbackRepository?: string,
  explicitPullRequestNumber?: string,
): Result<{ repository: string, pullRequestNumber: number }> {
  const pr = isRecord(parsed.pull_request) ? parsed.pull_request : isRecord(parsed.issue) ? parsed.issue : null
  const repoObj = isRecord(parsed.repository) ? parsed.repository : null
  const repository = typeof repoObj?.full_name === 'string' ? repoObj.full_name : fallbackRepository
  const selectedNumber = explicitPullRequestNumber === undefined ? pr?.number : /^\d+$/.test(explicitPullRequestNumber) ? Number(explicitPullRequestNumber) : null
  const number = typeof selectedNumber === 'number' && Number.isSafeInteger(selectedNumber) && selectedNumber > 0 ? selectedNumber : null
  if (!repository || number === null)
    return err({ _tag: 'Configuration', message: 'The GitHub Actions event does not identify a repository and pull request number.' })
  return ok({ repository, pullRequestNumber: number })
}

function formatActionHelpComment(handle: string): string {
  const normalized = handle.replace(/^@/, '')
  return [
    `Start a comment with \`@${normalized}\` and one of these commands.`,
    '',
    '- `review`: run a pull request review',
    '- `review full`: run a full pull request review',
    '- `help`: show available commands',
    '',
    'Reply to a Pulld review comment to ask about that finding.',
  ].join('\n')
}

async function runConversationAction(options: {
  repository: string
  pullRequestNumber: number
  client: ReturnType<typeof createStaticTokenGitHubClient>
  actor: Actor
  rootId: number
  rootComment: Record<string, unknown>
  replyCommentId: number | null
  question: string
  botId: number
  postToGitHub: boolean
  relayUrl?: string
  relayMode?: RelayMode
  relayToken?: string
  model?: string
  providerEnv: NodeJS.ProcessEnv
  fetch: typeof globalThis.fetch
  now: () => Date
}): Promise<Result<GitHubActionOutcome>> {
  const { repository, pullRequestNumber, client, actor, rootId, rootComment, replyCommentId, botId, postToGitHub, now } = options
  const question = options.question.slice(0, 8000)
  if (!question.trim())
    return skippedActionOutcome(repository, pullRequestNumber)

  const snapshot = await client.snapshot(repository, pullRequestNumber)
  if (snapshot._tag === 'Err')
    return snapshot
  if (snapshot.value.state === 'closed')
    return skippedActionOutcome(repository, pullRequestNumber, snapshot.value.headSha)

  const comments = await client.paginate(repository, `${githubRepositoryPath(repository)}/pulls/${pullRequestNumber}/comments`)
  if (comments._tag === 'Err')
    return comments

  const history = comments.value
    .filter(raw => githubObject(raw)?.in_reply_to_id === rootId && githubObject(raw)?.id !== replyCommentId)
    .slice(-20)
    .map(raw => ({
      role: (githubObject(githubObject(raw)?.user)?.id === botId ? 'assistant' : 'user') as 'assistant' | 'user',
      content: String(githubObject(raw)?.body ?? '').slice(0, 4000),
    }))

  const findingPath = typeof rootComment.path === 'string' ? rootComment.path : null
  const findingLine = typeof rootComment.line === 'number' && Number.isSafeInteger(rootComment.line) && rootComment.line >= 1
    ? rootComment.line
    : null
  const reviewedHeadSha = typeof rootComment.original_commit_id === 'string' && isCommitSha(rootComment.original_commit_id)
    ? rootComment.original_commit_id
    : null

  const conversationData: JsonObject = {
    commentId: rootId,
    question,
    reviewedHeadSha,
    finding: {
      body: String(rootComment.body ?? '').slice(0, 10_000),
      path: findingPath,
      line: findingLine,
    },
    history,
  }

  const repoMetadata = await client.repository(repository)
  const defaultSha = repoMetadata._tag === 'Ok'
    ? await client.readWorkflow(repository, '.pulld.yaml').then(res => res._tag === 'Ok' ? res.value.sha : snapshot.value.baseSha)
    : snapshot.value.baseSha
  const loadedRepo = await loadTrustedRepoContext(path => client.readFile(repository, path, defaultSha))
  if (loadedRepo._tag === 'Err')
    return loadedRepo

  const prTarget: Extract<EventTarget, { _tag: 'PullRequest' }> = {
    _tag: 'PullRequest',
    number: pullRequestNumber,
    headSha: snapshot.value.headSha,
    baseSha: snapshot.value.baseSha,
  }

  if (options.relayUrl && options.relayMode === 'job') {
    const relayToken = options.relayToken?.trim()
    if (!relayToken)
      return err({ _tag: 'Configuration', message: 'Pulld relay job dispatch requires PULLD_CLIENT_TOKEN.' })
    const jobUrl = resolveRelayJobUrl(options.relayUrl, 'conversation')
    if (jobUrl._tag === 'Err')
      return jobUrl

    const snapshotReader = createGitHubSnapshotReader(client)
    const reviewSnapshot = await snapshotReader.read(repository, prTarget, AbortSignal.timeout(30_000))
    if (reviewSnapshot._tag === 'Err')
      return reviewSnapshot

    const ignorePatterns = loadedRepo.value.config.review.ignorePaths
    const candidateFiles = ignorePatterns.length > 0
      ? reviewSnapshot.value.files.filter(file => !isIgnoredReviewFile(file, ignorePatterns) || file.path === findingPath)
      : reviewSnapshot.value.files
    const orderedFiles = findingPath
      ? [
          ...candidateFiles.filter(file => file.path === findingPath),
          ...candidateFiles.filter(file => file.path !== findingPath),
        ]
      : candidateFiles

    const boundedSnapshot = {
      ...reviewSnapshot.value,
      files: [] as ReviewFile[],
      omittedFiles: orderedFiles.length,
    }
    const payload: ConversationJobRequestPayload = {
      repository,
      pullRequestNumber,
      headSha: snapshot.value.headSha,
      baseSha: snapshot.value.baseSha,
      snapshot: boundedSnapshot as unknown as JsonValue,
      conversation: conversationData,
      repoContext: loadedRepo.value as unknown as JsonValue,
      ...(options.model?.trim() ? { model: options.model.trim() } : {}),
    }

    let remainingBytes = MAX_JOB_DISPATCH_BODY_BYTES - Buffer.byteLength(JSON.stringify(payload))
    if (remainingBytes < 0)
      return err({ _tag: 'Configuration', message: 'Trusted conversation context exceeds the relay request size limit.' })
    for (const file of orderedFiles) {
      const bytes = Buffer.byteLength(JSON.stringify(file)) + (boundedSnapshot.files.length > 0 ? 1 : 0)
      if (bytes > remainingBytes)
        continue
      boundedSnapshot.files.push(file)
      boundedSnapshot.omittedFiles--
      remainingBytes -= bytes
    }

    const dispatched = await dispatchConversationJob({
      jobUrl: jobUrl.value,
      relayToken,
      payload,
      fetch: options.fetch,
      now,
    })
    if (dispatched._tag === 'Err')
      return dispatched

    if (postToGitHub) {
      const published = await publishDirectEffect({
        client,
        now,
        eventId: `action-conversation:${replyCommentId ?? rootId}`,
        semanticKey: `action-conversation:${repository}:${pullRequestNumber}:${rootId}:${replyCommentId ?? snapshot.value.headSha}`,
        requestId: `action-conversation-${replyCommentId ?? rootId}`,
        repository: snapshot.value.repository,
        actor,
        pullRequestNumber,
        headSha: snapshot.value.headSha,
        baseSha: snapshot.value.baseSha,
        taskId: 'action-conversation-reply',
        effect: { _tag: 'Reply', commentId: rootId, body: dispatched.value },
        label: 'Conversation reply publication',
      })
      if (published._tag === 'Err')
        return published
    }

    return ok({
      repository,
      pullRequestNumber,
      headSha: snapshot.value.headSha,
      baseSha: snapshot.value.baseSha,
      published: postToGitHub,
      shouldFail: false,
      reply: dispatched.value,
    })
  }

  const provider = providerFromActionEnv(options.providerEnv, { fetch: options.fetch })
  if (provider._tag === 'Err')
    return provider

  const store = openStore({ path: ':memory:', now })
  try {
    const taskTypes = createReviewTaskTypes({
      provider: provider.value,
      snapshots: createGitHubSnapshotReader(client),
      loadRepoContext: async () => loadedRepo,
    })

    let capturedReply: string | null = null
    const innerPublisher: PublicationPublisher = postToGitHub
      ? createGitHubPublisher({ client })
      : {
          authorize: async () => ok(undefined),
          reconcile: async () => ok(null),
          publish: async () => ok({ id: 'dry-run-reply', url: null, data: {} }),
        }
    const capturingPublisher: PublicationPublisher = {
      authorize: context => innerPublisher.authorize(context),
      reconcile: context => innerPublisher.reconcile(context),
      publish: async (context) => {
        if (context.publication.effect._tag === 'Reply')
          capturedReply = context.publication.effect.body
        return innerPublisher.publish(context)
      },
    }

    const runner = createRunner({
      store,
      taskTypes,
      publisher: capturingPublisher,
      now,
      concurrency: 1,
    })

    const startedAt = now().toISOString()
    const started = runner.start({
      event: {
        id: `action-conversation:${replyCommentId ?? rootId}`,
        source: 'manual',
        name: 'pulld.conversation',
        action: 'created',
        repository: snapshot.value.repository,
        actor,
        target: prTarget,
        occurredAt: startedAt,
        receivedAt: startedAt,
        semanticKey: `action-conversation:${repository}:${pullRequestNumber}:${rootId}:${replyCommentId ?? snapshot.value.headSha}`,
        data: conversationData,
      },
      workflow: conversationPreset(),
      policy: { enabled: true, capabilities: ['repository:read', 'agent:invoke', 'github:comment', 'github:review'], maxConcurrency: 1 },
      configuration: { source: 'github-action-conversation', sha: defaultSha, digest: 'github-action-conversation-v1' },
      requestId: `action-conversation-${replyCommentId ?? rootId}`,
    })
    if (started._tag === 'Err')
      return started

    const finished = await drainActionRun(runner, started.value.id, now)
    if (!finished || finished.state._tag !== 'Succeeded')
      return err({ _tag: 'Permanent', message: formatIncompleteRunReason('Conversation', finished) })

    return ok({
      repository,
      pullRequestNumber,
      headSha: snapshot.value.headSha,
      baseSha: snapshot.value.baseSha,
      published: postToGitHub,
      shouldFail: false,
      ...(capturedReply !== null ? { reply: capturedReply } : {}),
    })
  }
  finally {
    store.close()
  }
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
    return err({ _tag: 'Configuration', message: 'pulld action requires GITHUB_TOKEN.' })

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
    return err({ _tag: 'Configuration', message: 'pulld action requires GITHUB_TOKEN and GITHUB_EVENT_PATH.' })

  const rawEvent = await readRawGitHubActionEvent(eventPath)
  if (rawEvent._tag === 'Err')
    return rawEvent
  const payload = rawEvent.value

  const eventInfo = extractEventIdentity(
    payload,
    firstNonEmpty(env.GITHUB_REPOSITORY) || undefined,
    firstNonEmpty(env.INPUT_PULL_REQUEST_NUMBER) || undefined,
  )
  if (eventInfo._tag === 'Err')
    return eventInfo

  const { repository, pullRequestNumber } = eventInfo.value
  const eventName = firstNonEmpty(env.GITHUB_EVENT_NAME)
  const payloadAction = typeof payload.action === 'string' ? payload.action : ''
  const payloadPr = isRecord(payload.pull_request) ? payload.pull_request : null
  const payloadHeadSha = isRecord(payloadPr?.head) && typeof payloadPr.head.sha === 'string' ? payloadPr.head.sha : ''
  const handle = firstNonEmpty(overrides.handle, env.INPUT_HANDLE, env.PULLD_HANDLE, 'pulld')
  const triggerLabel = firstNonEmpty(overrides.triggerLabel, env.INPUT_TRIGGER_LABEL, 'pulld:review')

  const rawProofMode = overrides.proofMode ?? firstNonEmpty(env.INPUT_PROOF_MODE, 'off')
  if (!['off', 'node-permission', 'bwrap'].includes(rawProofMode))
    return err({ _tag: 'Configuration', message: 'action --proof-mode must be off, node-permission, or bwrap.' })

  const outputFile = firstNonEmpty(overrides.outputFile, env.INPUT_OUTPUT_FILE) || undefined
  const dryRun = overrides.dryRun ?? (env.INPUT_DRY_RUN?.trim().toLowerCase() === 'true')
  const now = overrides.now ?? (() => new Date())
  const fetchFn = overrides.fetch ?? globalThis.fetch

  const relayUrl = firstNonEmpty(overrides.relayUrl, env.INPUT_RELAY_URL, env.PULLD_RELAY_URL) || undefined
  const rawRelayMode = firstNonEmpty(overrides.relayMode, env.INPUT_RELAY_MODE, env.PULLD_RELAY_MODE).toLowerCase()
  let relayMode: RelayMode | undefined
  if (rawRelayMode) {
    if (rawRelayMode !== 'job' && rawRelayMode !== 'chat')
      return err({ _tag: 'Configuration', message: 'Relay mode must be job or chat.' })
    relayMode = rawRelayMode
  }
  else if (relayUrl) {
    relayMode = 'job'
  }

  let fullReview = false

  if ((eventName === 'pull_request' || eventName === 'pull_request_target') && payloadAction === 'labeled') {
    const labelObj = isRecord(payload.label) ? payload.label : null
    const labelName = typeof labelObj?.name === 'string' ? labelObj.name.trim().toLowerCase() : ''
    if (labelName !== triggerLabel.trim().toLowerCase())
      return skippedActionOutcome(repository, pullRequestNumber, payloadHeadSha)

    const senderActor = parseGitHubActor(payload.sender)
    if (senderActor._tag === 'Err' || senderActor.value.kind !== 'User')
      return skippedActionOutcome(repository, pullRequestNumber, payloadHeadSha)

    const client = createStaticTokenGitHubClient({
      token,
      ...(apiUrl ? { apiUrl } : {}),
      fetch: fetchFn,
      now: () => now().getTime(),
    })
    const permission = await authorizeGitHubCommand({
      command: { _tag: 'Review', full: false },
      actor: senderActor.value,
      repository,
      resolvePermission: (name, targetActor) => client.permission(name, targetActor),
    })
    if (permission._tag === 'Err')
      return permission
  }
  else if (eventName === 'issue_comment') {
    const issueObj = isRecord(payload.issue) ? payload.issue : null
    const commentObj = isRecord(payload.comment) ? payload.comment : null
    const senderActor = parseGitHubActor(payload.sender)
    const commentUser = commentObj?.user !== undefined ? parseGitHubActor(commentObj.user) : null
    if (payloadAction !== 'created'
      || !isRecord(issueObj?.pull_request)
      || issueObj.state === 'closed'
      || typeof commentObj?.body !== 'string'
      || senderActor._tag === 'Err'
      || senderActor.value.kind !== 'User'
      || (commentUser && commentUser._tag === 'Ok' && commentUser.value.kind === 'Bot')) {
      return skippedActionOutcome(repository, pullRequestNumber)
    }

    const parsedCommand = parseGitHubCommand(commentObj.body, handle)
    if (parsedCommand._tag === 'Ignored' || parsedCommand._tag === 'Unknown')
      return skippedActionOutcome(repository, pullRequestNumber)

    const command = parsedCommand.command
    if (command._tag !== 'Help' && command._tag !== 'Review')
      return skippedActionOutcome(repository, pullRequestNumber)

    const client = createStaticTokenGitHubClient({
      token,
      ...(apiUrl ? { apiUrl } : {}),
      fetch: fetchFn,
      now: () => now().getTime(),
    })
    const permission = await authorizeGitHubCommand({
      command,
      actor: senderActor.value,
      repository,
      resolvePermission: (name, targetActor) => client.permission(name, targetActor),
    })
    if (permission._tag === 'Err')
      return permission

    if (command._tag === 'Help') {
      const snapshot = await client.snapshot(repository, pullRequestNumber)
      if (snapshot._tag === 'Err')
        return snapshot
      const helpBody = formatActionHelpComment(handle)
      if (!dryRun) {
        const commentId = githubId(commentObj.id) ? String(commentObj.id) : snapshot.value.headSha
        const published = await publishDirectEffect({
          client,
          now,
          eventId: `action-help:${commentId}`,
          semanticKey: `action-help:${repository}:${pullRequestNumber}:${commentId}`,
          requestId: `action-help-${commentId}`,
          repository: snapshot.value.repository,
          actor: senderActor.value,
          pullRequestNumber,
          headSha: snapshot.value.headSha,
          baseSha: snapshot.value.baseSha,
          taskId: 'action-help-response',
          effect: { _tag: 'Comment', namespace: `command:${commentId}`, body: helpBody },
          label: 'Help comment publication',
        })
        if (published._tag === 'Err')
          return published
      }
      return ok({
        repository,
        pullRequestNumber,
        headSha: snapshot.value.headSha,
        baseSha: snapshot.value.baseSha,
        published: !dryRun,
        shouldFail: false,
        reply: helpBody,
      })
    }

    if (command._tag === 'Review')
      fullReview = command.full
  }
  else if (eventName === 'pull_request_review_comment') {
    const commentObj = isRecord(payload.comment) ? payload.comment : null
    const inReplyToId = commentObj?.in_reply_to_id
    const senderActor = parseGitHubActor(payload.sender)
    const commentUser = commentObj?.user !== undefined ? parseGitHubActor(commentObj.user) : null
    if (payloadAction !== 'created'
      || !githubId(inReplyToId)
      || typeof commentObj?.body !== 'string'
      || senderActor._tag === 'Err'
      || senderActor.value.kind !== 'User'
      || (commentUser && commentUser._tag === 'Ok' && commentUser.value.kind === 'Bot')) {
      return skippedActionOutcome(repository, pullRequestNumber, payloadHeadSha)
    }

    const client = createStaticTokenGitHubClient({
      token,
      ...(apiUrl ? { apiUrl } : {}),
      fetch: fetchFn,
      now: () => now().getTime(),
    })

    const initialRoot = await client.request(repository, 'read', `${githubRepositoryPath(repository)}/pulls/comments/${inReplyToId}`)
    if (initialRoot._tag === 'Err')
      return initialRoot
    const initialRootObj = githubObject(initialRoot.value)
    const rootId = githubId(initialRootObj?.in_reply_to_id) ? initialRootObj.in_reply_to_id : inReplyToId
    const rootRes = rootId === inReplyToId
      ? initialRoot
      : await client.request(repository, 'read', `${githubRepositoryPath(repository)}/pulls/comments/${rootId}`)
    if (rootRes._tag === 'Err')
      return rootRes

    const bot = await client.botIdentity()
    if (bot._tag === 'Err')
      return bot

    const rootComment = githubObject(rootRes.value)
    const rootPullUrl = typeof rootComment?.pull_request_url === 'string' ? rootComment.pull_request_url : null
    const expectedPullSuffix = `${githubRepositoryPath(repository)}/pulls/${pullRequestNumber}`
    if (!rootComment
      || !isPulldFinding(rootComment, bot.value.id)
      || (rootPullUrl !== null && !rootPullUrl.endsWith(expectedPullSuffix))) {
      return skippedActionOutcome(repository, pullRequestNumber, payloadHeadSha)
    }

    const permission = await authorizeGitHubCommand({
      command: { _tag: 'Review', full: false },
      actor: senderActor.value,
      repository,
      resolvePermission: (name, targetActor) => client.permission(name, targetActor),
    })
    if (permission._tag === 'Err')
      return permission

    const providerEnv: NodeJS.ProcessEnv = {
      ...env,
      ...(overrides.relayUrl ? { INPUT_RELAY_URL: overrides.relayUrl } : {}),
      ...(overrides.relayToken ? { PULLD_CLIENT_TOKEN: overrides.relayToken } : {}),
    }
    let relayToken: string | undefined = firstNonEmpty(overrides.relayToken, env.PULLD_CLIENT_TOKEN) || undefined
    if (relayUrl && relayMode === 'job' && !relayToken) {
      const resolvedToken = await resolveRelayJobToken({
        relayUrl,
        ...(overrides.relayToken ? { explicitToken: overrides.relayToken } : {}),
        env,
        fetch: fetchFn,
      })
      if (resolvedToken._tag === 'Err')
        return resolvedToken
      relayToken = resolvedToken.value
    }
    const model = firstNonEmpty(env.INPUT_MODEL, env.PULLD_MODEL) || undefined

    return runConversationAction({
      repository,
      pullRequestNumber,
      client,
      actor: senderActor.value,
      rootId,
      rootComment,
      replyCommentId: githubId(commentObj.id) ? commentObj.id : null,
      question: commentObj.body,
      botId: bot.value.id,
      postToGitHub: !dryRun,
      ...(relayUrl ? { relayUrl } : {}),
      ...(relayMode ? { relayMode } : {}),
      ...(relayToken ? { relayToken } : {}),
      ...(model ? { model } : {}),
      providerEnv,
      fetch: fetchFn,
      now,
    })
  }

  const isDefaultBranchEvent = eventName === 'issue_comment'
    || eventName === 'pull_request_review_comment'
    || eventName === 'pull_request_target'
  const workspacePath = isDefaultBranchEvent ? undefined : (firstNonEmpty(env.GITHUB_WORKSPACE) || undefined)

  const skipIfClosedReview = (result: Result<GitHubActionReviewOutcome>): Result<GitHubActionOutcome> => {
    if (result._tag === 'Err' && result.error._tag === 'Configuration' && result.error.message === 'Pull request is closed; skipping review.')
      return skippedActionOutcome(repository, pullRequestNumber, payloadHeadSha)
    return result
  }

  if (relayUrl && relayMode === 'job') {
    const resolvedToken = await resolveRelayJobToken({
      relayUrl,
      ...(overrides.relayToken ? { explicitToken: overrides.relayToken } : {}),
      env,
      fetch: fetchFn,
    })
    if (resolvedToken._tag === 'Err')
      return resolvedToken
    const model = firstNonEmpty(env.INPUT_MODEL, env.PULLD_MODEL) || undefined
    return skipIfClosedReview(await runGitHubAction({
      repository,
      pullRequestNumber,
      token,
      ...(apiUrl ? { apiUrl } : {}),
      ...(workspacePath ? { workspacePath } : {}),
      proofMode: rawProofMode as ProofMode,
      relayUrl,
      relayToken: resolvedToken.value,
      relayMode: 'job',
      ...(model ? { model } : {}),
      ...(fullReview ? { full: true } : {}),
      postToGitHub: !dryRun,
      failOnActionable,
      ...(outputFile ? { outputFile } : {}),
      ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
      ...(overrides.now ? { now: overrides.now } : {}),
    }))
  }

  const providerEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(overrides.relayUrl ? { INPUT_RELAY_URL: overrides.relayUrl } : {}),
    ...(overrides.relayToken ? { PULLD_CLIENT_TOKEN: overrides.relayToken } : {}),
  }
  const provider = providerFromActionEnv(providerEnv, overrides.fetch ? { fetch: overrides.fetch } : undefined)
  if (provider._tag === 'Err')
    return provider

  return skipIfClosedReview(await runGitHubAction({
    repository,
    pullRequestNumber,
    token,
    ...(apiUrl ? { apiUrl } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    proofMode: rawProofMode as ProofMode,
    provider: provider.value,
    ...(relayUrl ? { relayUrl } : {}),
    ...(relayMode ? { relayMode } : {}),
    ...(fullReview ? { full: true } : {}),
    postToGitHub: !dryRun,
    failOnActionable,
    ...(outputFile ? { outputFile } : {}),
    ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
  }))
}

export type { ReviewFile }
