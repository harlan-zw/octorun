import type { ProofMode } from './config.ts'
import type { ReviewFile, ReviewReport } from './review.ts'
import type { AgentProvider, Result } from './types.ts'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createGitHubPublisher, overviewMarker, publicationMarker } from './github-publication.ts'
import { createGitHubClient, createGitHubSnapshotReader } from './github.ts'
import { createAcpProvider, createClaudeProvider, createOpenAICompatibleProvider } from './providers.ts'
import { loadTrustedRepoContext } from './repo-config.ts'
import { adversarialReviewPreset, createReviewTaskTypes, parseReviewReport } from './review.ts'
import { createRunner } from './runner.ts'
import { openStore } from './store.ts'
import { err, ok } from './types.ts'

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
  statePath?: string
  fetch?: typeof globalThis.fetch
  now?: () => Date
}

export interface GitHubActionOutcome {
  repository: string
  pullRequestNumber: number
  headSha: string
  report: ReviewReport
  published: boolean
  shouldFail: boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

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

    const workspacePath = options.workspacePath ? resolve(options.workspacePath) : undefined
    const proofMode: ProofMode = options.proofMode ?? 'off'
    const taskTypes = createReviewTaskTypes({
      provider: options.provider,
      snapshots: createGitHubSnapshotReader(client),
      loadRepoContext: repository => loadTrustedRepoContext(path => client.readFile(repository, path, defaultSha)),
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

    const workflow = adversarialReviewPreset()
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
    await runner.drain()
    const finished = runner.inspect(started.value.id)
    if (!finished || finished.state._tag !== 'Succeeded') {
      const reason = finished?.state._tag === 'Failed' ? finished.state.error.message : `Review ended in state ${finished?.state._tag ?? 'unknown'}.`
      return err({ _tag: 'Permanent', message: reason })
    }
    const verifyOutput = finished.tasks.find(task => task.definition.uses === 'review.verify')?.output
    const parsed = parseReviewReport(verifyOutput)
    if (parsed._tag === 'Err')
      return parsed
    return ok({
      repository: options.repository,
      pullRequestNumber: options.pullRequestNumber,
      headSha: snapshot.value.headSha,
      report: parsed.value,
      published: postToGitHub,
      shouldFail: options.failOnActionable === true && parsed.value.outcome === 'actionable',
    })
  }
  finally {
    store.close()
  }
}

/** Resolves an AgentProvider directly from GitHub Action environment variables. */
export function providerFromActionEnv(env: NodeJS.ProcessEnv = process.env): Result<AgentProvider> {
  const kind = (env.INPUT_PROVIDER ?? env.OCTORUN_PROVIDER ?? 'http').trim().toLowerCase()
  const model = (env.INPUT_MODEL ?? env.OCTORUN_MODEL ?? '').trim()
  if (kind === 'claude') {
    return ok(createClaudeProvider({
      command: (env.INPUT_COMMAND ?? 'claude').trim(),
      model: model || 'claude-opus-5-5',
      stateDir: env.RUNNER_TEMP ?? '/tmp',
      env,
    }))
  }
  if (kind === 'acp') {
    const command = (env.INPUT_COMMAND ?? env.OCTORUN_ACP_COMMAND ?? '').trim()
    if (!command)
      return err({ _tag: 'Configuration', message: 'ACP provider in GitHub Action requires INPUT_COMMAND or OCTORUN_ACP_COMMAND.' })
    const args = (env.INPUT_ARGS ?? '').trim() ? (env.INPUT_ARGS ?? '').trim().split(/\s+/) : []
    return ok(createAcpProvider({ command, args, ...(model ? { model } : {}), allowTools: true, readOnly: true, env }))
  }
  const apiKey = (env.INPUT_API_KEY ?? env.OCTORUN_API_KEY ?? env.OPENAI_API_KEY ?? '').trim()
  const baseUrl = (env.INPUT_BASE_URL ?? env.OCTORUN_BASE_URL ?? 'https://api.openai.com/v1').trim()
  if (!model || !apiKey)
    return err({ _tag: 'Configuration', message: 'HTTP provider requires model (INPUT_MODEL) and API key (OCTORUN_API_KEY).' })
  return createOpenAICompatibleProvider({ baseUrl, model, apiKey })
}

export type { ReviewFile }
