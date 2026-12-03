import type { ProofMode } from './config.ts'
import type { ProviderDependencies } from './providers.ts'
import type { ReviewFile, ReviewReport } from './review.ts'
import type { WorkflowRunner } from './runner.ts'
import type { AgentProvider, JsonValue, Result, RunRecord, WorkflowDefinition } from './types.ts'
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
  provider: AgentProvider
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
export async function readGitHubActionEvent(eventPath: string, fallbackRepository?: string): Promise<Result<{ repository: string, pullRequestNumber: number }>> {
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
  const number = typeof pr?.number === 'number' && Number.isSafeInteger(pr.number) && pr.number > 0 ? pr.number : null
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

  const store = openStore({ path: options.statePath ?? ':memory:', now })
  try {
    const disabledProvider: AgentProvider = {
      id: 'publish-only',
      async generate() {
        return err({ _tag: 'Authorization', message: 'Agent invocation is disabled during artifact publication.' })
      },
    }
    const taskTypes = createReviewTaskTypes({
      provider: disabledProvider,
      snapshots: createGitHubSnapshotReader(client),
    })
    const runner = createRunner({
      store,
      taskTypes,
      publisher: createGitHubPublisher({ client }),
      now,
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
        id: `action-publish:${artifact.headSha}`,
        source: 'manual',
        name: 'pull_request',
        action: 'publish',
        repository: snapshot.value.repository,
        actor: snapshot.value.author,
        target: {
          _tag: 'PullRequest',
          number: artifact.pullRequestNumber,
          headSha: artifact.headSha,
          baseSha: artifact.baseSha,
        },
        occurredAt: now().toISOString(),
        receivedAt: now().toISOString(),
        semanticKey: `action-publish:${artifact.repository}:${artifact.pullRequestNumber}:${artifact.headSha}`,
        data: { report: artifact.report as unknown as JsonValue },
      },
      workflow,
      policy: { enabled: true, capabilities: ['github:comment', 'github:review'], maxConcurrency: 1 },
      configuration: { source: 'github-action-publish', sha: artifact.baseSha, digest: 'github-action-publish-v1' },
      requestId: `action-publish-${artifact.headSha}`,
    })
    if (started._tag === 'Err')
      return started
    const finished = await drainActionRun(runner, started.value.id, now)
    if (!finished || finished.state._tag !== 'Succeeded')
      return err({ _tag: 'Permanent', message: formatIncompleteRunReason('Artifact publication', finished) })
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
  finally {
    store.close()
  }
}

/**
 * Stateless single-shot GitHub Action runner.
 *
 * Uses the checked-out workspace on disk for Tier 1 read/search tools and optional Tier 2 proof,
 * runs the full adversarial review preset, and optionally publishes comments via GITHUB_TOKEN.
 */
export async function runGitHubAction(options: GitHubActionOptions): Promise<Result<GitHubActionOutcome>> {
  const now = options.now ?? (() => new Date())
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

  const store = openStore({ path: options.statePath ?? ':memory:', now })
  try {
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

    const workspacePath = options.workspacePath ? resolve(options.workspacePath) : undefined
    const proofMode: ProofMode = options.proofMode ?? 'off'
    const taskTypes = createReviewTaskTypes({
      provider: options.provider,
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

    const postToGitHub = options.postToGitHub !== false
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
    return ok(createClaudeProvider({
      command: firstNonEmpty(env.INPUT_COMMAND, 'claude'),
      model: model || 'claude-opus-5-5',
      stateDir: firstNonEmpty(env.RUNNER_TEMP, '/tmp'),
      env,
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
  const apiKey = firstNonEmpty(env.INPUT_API_KEY, env.OCTORUN_CLIENT_TOKEN, env.OCTORUN_API_KEY, env.OPENAI_API_KEY)
  const effectiveModel = model || (relayUrl ? 'default' : '')
  if (!effectiveModel || !apiKey) {
    return err({
      _tag: 'Configuration',
      message: relayUrl
        ? 'Octorun relay provider requires a client token (INPUT_API_KEY or OCTORUN_CLIENT_TOKEN).'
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

  const eventInfo = await readGitHubActionEvent(eventPath, firstNonEmpty(env.GITHUB_REPOSITORY) || undefined)
  if (eventInfo._tag === 'Err')
    return eventInfo

  const rawProofMode = overrides.proofMode ?? firstNonEmpty(env.INPUT_PROOF_MODE, 'off')
  if (!['off', 'node-permission', 'bwrap'].includes(rawProofMode))
    return err({ _tag: 'Configuration', message: 'action --proof-mode must be off, node-permission, or bwrap.' })

  const provider = providerFromActionEnv(env, overrides.fetch ? { fetch: overrides.fetch } : undefined)
  if (provider._tag === 'Err')
    return provider

  const outputFile = firstNonEmpty(overrides.outputFile, env.INPUT_OUTPUT_FILE) || undefined
  const dryRun = overrides.dryRun ?? (env.INPUT_DRY_RUN?.trim().toLowerCase() === 'true')
  const workspacePath = firstNonEmpty(env.GITHUB_WORKSPACE) || undefined

  return runGitHubAction({
    repository: eventInfo.value.repository,
    pullRequestNumber: eventInfo.value.pullRequestNumber,
    token,
    ...(apiUrl ? { apiUrl } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    proofMode: rawProofMode as ProofMode,
    provider: provider.value,
    postToGitHub: !dryRun,
    failOnActionable,
    ...(outputFile ? { outputFile } : {}),
    ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
  })
}

export type { ReviewFile }
