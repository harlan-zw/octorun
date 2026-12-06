#!/usr/bin/env node
import type { ActionWebSocket } from './action.ts'
import type { GitHubAccess, GitHubAppAuth } from './github-auth.ts'
import type { EaseTier, PullRequestFile } from './presets/merge-risk.ts'
import type { PresetBucket } from './presets/policy.ts'
import type { WorthTier } from './presets/scoring.ts'
import type { DaemonDriverStatus, DaemonStatus, JobEvent, JobSpec, JobSummary, RelayToClientFrame } from './protocol.ts'
import type { TrustedStateAuthorOptions } from './publisher.ts'
import type { NeedsYouPullRequestInput } from './repo-policy.ts'
import type { JsonValue, Result, TaskFailure } from './types.ts'
import { Buffer } from 'node:buffer'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runActionFromEnv } from './action.ts'
import { CLI_HELP_TEXT, parseCliArguments } from './cli-arguments.ts'
import { startPulldDaemon } from './daemon.ts'
import { createDefaultDrivers, probeAllDrivers } from './drivers/index.ts'
import {
  createGitHubAppAuth,
  githubHttpFailure,
  githubId,
  githubObject,
  githubTransportFailure,
  parseRepositoryName,
  readGitHubJson,
} from './github-auth.ts'
import { evaluateMergeRiskFloor } from './presets/merge-risk.ts'
import { isPresetBucket } from './presets/policy.ts'
import { assessPullRequest } from './presets/scoring.ts'
import { loadDaemonProfile } from './profile.ts'
import { clampAllowedOutputsForTrustTier } from './protocol.ts'
import {
  isTrustedBotAuthor,
  isTrustedStateAuthor,
  MAX_STATE_ISSUE_PAGES,
  parseGitHubLinkHeader,
  toSameOriginApiPath,
} from './publisher.ts'
import {
  defaultRepoPulldConfig,
  FLEET_NEEDS_YOU_MARKER,
  parseRepoPulldConfigYaml,
  renderFleetNeedsYouDigest,
} from './repo-policy.ts'
import { extractStatusHeadline, formatOverviewMarker } from './review-format.ts'
import { err, isPlainObject, ok } from './types.ts'

export interface CliDeps {
  env?: NodeJS.ProcessEnv
  cwd?: string
  stdout?: (chunk: string) => void
  stderr?: (chunk: string) => void
  fetch?: typeof globalThis.fetch
  createWebSocket?: (url: string) => ActionWebSocket
  exec?: OnboardExecFn
  readFile?: OnboardReadFileFn
}

const DEFAULT_PROFILE_RELATIVE = join('.config', 'pulld', 'profile.yaml')

function resolveDefaultProfilePath(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME?.trim()
  if (xdg)
    return join(xdg, 'pulld', 'profile.yaml')
  const home = env.HOME?.trim() || homedir()
  return join(home, DEFAULT_PROFILE_RELATIVE)
}

function resolveRelayUrl(explicit: string | undefined, env: NodeJS.ProcessEnv): Result<string, TaskFailure> {
  const url = (explicit ?? env.PULLD_RELAY_URL ?? '').trim().replace(/\/+$/, '')
  if (!url)
    return err({ _tag: 'Configuration', message: 'Relay URL is required (--relay or PULLD_RELAY_URL).' })
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol))
      return err({ _tag: 'Configuration', message: `Unsupported relay protocol: ${parsed.protocol}.` })
  }
  catch {
    return err({ _tag: 'Configuration', message: `Invalid relay URL: ${url}.` })
  }
  return ok(url)
}

function toWsBase(relayUrl: string): string {
  return relayUrl
    .replace(/^https:\/\//i, 'wss://')
    .replace(/^http:\/\//i, 'ws://')
    .replace(/\/+$/, '')
}

async function readPackageVersion(): Promise<string> {
  const candidates = [
    resolve(dirname(fileURLToPath(import.meta.url)), '../package.json'),
    resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json'),
  ]
  for (const candidate of candidates) {
    const raw = await readFile(candidate, 'utf8').catch(() => '')
    if (!raw)
      continue
    try {
      const parsed = JSON.parse(raw) as unknown
      if (isPlainObject(parsed) && typeof parsed.version === 'string')
        return parsed.version
    }
    catch {
      // Try next candidate package.json.
    }
  }
  return '0.0.0'
}

function formatDriversTable(statuses: readonly DaemonDriverStatus[]): string {
  const lines = [
    'AGENT      STATUS   DETAIL',
    '---------  -------  --------------------------------',
  ]
  for (const driver of statuses) {
    const status = driver.ready ? 'ready' : 'missing'
    const detail = driver.detail ?? ''
    lines.push(`${driver.kind.padEnd(9)}  ${status.padEnd(7)}  ${detail}`)
  }
  return lines.join('\n')
}

function buildProfileTemplate(statuses: readonly DaemonDriverStatus[]): string {
  const readyOrder = statuses.filter(d => d.ready).map(d => d.kind)
  const driverOrder = readyOrder.length > 0 ? readyOrder : ['claude', 'codex', 'agy', 'opencode']
  const orderYaml = driverOrder.map(d => `  - ${d}`).join('\n')
  return `# Pulld Daemon Profile (~/.config/pulld/profile.yaml)
# Host-curated rules, skills, and trusted repo MCP allowlists.
defaultAgent: auto
concurrency: 2
driverOrder:
${orderYaml}

globalRules: []
skills: []
protectedPaths: []
privateDetails: []

# Opt-in MCP servers (only projected for trusted jobs, never untrusted fork PRs)
mcps: {}
repoMcps: {}
`
}

function buildWorkflowTemplate(): string {
  return `# Zero-touch Pulld workflow.
# Set PULLD_RELAY_URL once as an organization or repository variable.
# Customize review behavior in .pulld.yaml without editing this file.

name: Pulld

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  issue_comment:
    types: [created, edited]
  pull_request_review_comment:
    types: [created]
  issues:
    types: [opened, labeled]

concurrency:
  group: pulld-\${{ github.event_name }}-\${{ github.event_name == 'pull_request' && (github.event.pull_request.number || github.ref) || github.run_id }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}

permissions:
  id-token: write
  contents: write
  pull-requests: write
  issues: write

jobs:
  pulld:
    if: \${{ github.event_name != 'pull_request' || (github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft) }}
    uses: harlan-zw/pulld/.github/workflows/pulld.yml@v0
    secrets:
      PULLD_APP_PRIVATE_KEY: \${{ secrets.PULLD_APP_PRIVATE_KEY }}
      PULLD_GITHUB_TOKEN: \${{ secrets.PULLD_GITHUB_TOKEN }}
`
}

function buildCommandsWorkflowTemplate(): string {
  return `# Opt-in label-triggered fork-safe pull request review (pulld:review).
# Runs with zero checkout (trust-tier: untrusted, outputs clamped to post_review,comment).
# Passes only Pulld bot identity secrets explicitly (no blanket secret inheritance on pull_request_target).

name: Pulld Commands

on:
  pull_request_target:
    types: [labeled]

concurrency:
  group: pulld-commands-\${{ github.event.pull_request.number }}
  cancel-in-progress: false

permissions:
  id-token: write
  contents: read
  pull-requests: write
  issues: write

jobs:
  command:
    if: github.event_name == 'pull_request_target' && github.event.pull_request.state == 'open' && github.event.label.name == 'pulld:review' && github.event.sender.type == 'User'
    uses: harlan-zw/pulld/.github/workflows/run-fork-review.yml@v0
    secrets:
      PULLD_APP_PRIVATE_KEY: \${{ secrets.PULLD_APP_PRIVATE_KEY }}
      PULLD_GITHUB_TOKEN: \${{ secrets.PULLD_GITHUB_TOKEN }}
`
}

function buildAutomationsWorkflowTemplate(): string {
  return `# Automated maintenance workflow for a single repository.
# Reads PULLD_RELAY_URL from organization or repository variables automatically.

name: Pulld Automations

on:
  schedule:
    - cron: '0 9 * * 1'
  workflow_dispatch:
    inputs:
      routine:
        description: Automation routine to run
        required: false
        default: ci-review
        type: choice
        options:
          - ci-review
          - dependency-updates
          - stale-prs

concurrency:
  group: pulld-automations-\${{ inputs.routine || 'ci-review' }}
  cancel-in-progress: false

permissions:
  id-token: write
  contents: write
  pull-requests: write
  issues: write
  actions: read

jobs:
  automation:
    uses: harlan-zw/pulld/.github/workflows/automations.yml@v0
    secrets:
      PULLD_APP_PRIVATE_KEY: \${{ secrets.PULLD_APP_PRIVATE_KEY }}
      PULLD_GITHUB_TOKEN: \${{ secrets.PULLD_GITHUB_TOKEN }}
    with:
      routine: \${{ inputs.routine || 'ci-review' }}
      verify: pnpm test
`
}

function buildMinimalPulldConfigTemplate(options: { preset: PresetBucket, prConformance: boolean }): string {
  const lines = [`preset: ${options.preset}`]
  if (options.prConformance)
    lines.push('prConformance: true')
  return `${lines.join('\n')}\n`
}

function decodeWsData(data: unknown): string | null {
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

function formatEventLine(event: JobEvent): string {
  switch (event.type) {
    case 'job.queued':
      return `[seq ${event.seq}] queued ${event.repo} (${event.trigger}, ${event.trustTier})`
    case 'job.claimed':
      return `[seq ${event.seq}] claimed by ${event.daemonId} (${event.backend}${event.model ? `/${event.model}` : ''})`
    case 'agent.log':
      return `[seq ${event.seq}] ${event.stream}: ${event.summary}`
    case 'job.proposal':
      return `[seq ${event.seq}] proposal round=${event.round} type=${event.proposal.type}`
    case 'job.verify_result':
      return `[seq ${event.seq}] verify round=${event.round} passed=${event.passed}`
    case 'job.completed':
      return `[seq ${event.seq}] completed status=${event.status}${event.message ? ` (${event.message})` : ''}`
  }
}

export async function watchJobStream(options: {
  relayUrl: string
  jobId: string
  afterSeq: number
  token?: string
  json: boolean
  stdout: (chunk: string) => void
  createWebSocket?: (url: string) => ActionWebSocket
}): Promise<Result<{ status: string, lastSeq: number }, TaskFailure>> {
  const createWs = options.createWebSocket ?? ((url: string) => new WebSocket(url) as unknown as ActionWebSocket)
  const params = new URLSearchParams({
    jobId: options.jobId,
    afterSeq: String(options.afterSeq),
    cancelOnDisconnect: '0',
  })
  if (options.token)
    params.set('token', options.token)

  const wsUrl = `${toWsBase(options.relayUrl)}/ws/client?${params.toString()}`
  let lastSeq = options.afterSeq
  let finalStatus = 'unknown'

  return new Promise((resolveWatch) => {
    let settled = false
    const finish = (result: Result<{ status: string, lastSeq: number }, TaskFailure>) => {
      if (settled)
        return
      settled = true
      try {
        socket.close(1000, 'done')
      }
      catch {
        // Socket may already be closed.
      }
      resolveWatch(result)
    }

    const socket = createWs(wsUrl)

    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({
        _tag: 'ClientSubscribe',
        jobId: options.jobId,
        afterSeq: lastSeq,
        cancelOnDisconnect: false,
      }))
    })

    socket.addEventListener('message', (msgEvent) => {
      const rawData = isPlainObject(msgEvent) ? msgEvent.data : (msgEvent as { data?: unknown })?.data
      const text = decodeWsData(rawData)
      if (!text)
        return
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      }
      catch {
        return
      }
      if (!isPlainObject(parsed) || typeof parsed._tag !== 'string')
        return
      const frame = parsed as unknown as RelayToClientFrame
      if (frame._tag === 'RelayEvent') {
        if (frame.event.seq <= lastSeq)
          return
        lastSeq = frame.event.seq
        options.stdout(`${options.json ? JSON.stringify(frame.event) : formatEventLine(frame.event)}\n`)
        if (frame.event.type === 'job.completed') {
          finalStatus = frame.event.status
          finish(ok({ status: finalStatus, lastSeq }))
        }
      }
      else if (frame._tag === 'RelayReplayDone') {
        if (frame.lastSeq > lastSeq)
          lastSeq = frame.lastSeq
        if (frame.state === 'succeeded' || frame.state === 'failed' || frame.state === 'cancelled') {
          finalStatus = frame.state
          finish(ok({ status: finalStatus, lastSeq }))
        }
      }
      else if (frame._tag === 'RelayError') {
        finish(err({ _tag: 'Permanent', message: frame.message }))
      }
    })

    socket.addEventListener('error', () => {
      finish(err({ _tag: 'Transient', message: 'WebSocket connection to relay failed.' }))
    })

    socket.addEventListener('close', () => {
      if (!settled)
        finish(err({ _tag: 'Transient', message: 'Relay stream closed before job completed.' }))
    })
  })
}

const LEGACY_FLEET_DIGEST_MARKER = '<!-- pulld:state:fleet-digest -->'
const FLEET_DIGEST_ISSUE_TITLE = 'Pulld Fleet Digest: Needs you'
const STATE_MARKER_PREFIX = '<!-- pulld:state:'
const DIGEST_CELL_MARKER_PATTERN = /<!--|-->/g
const MAX_DIGEST_CELL_CHARS = 240
const VALID_PR_FILE_STATUSES = new Set<PullRequestFile['status']>([
  'added',
  'removed',
  'modified',
  'renamed',
  'copied',
  'changed',
  'unchanged',
])

const DIGEST_HELP_TEXT = `pulld digest — Update the pinned cross-repo Needs You fleet digest issue

Usage:
  pulld digest [--repos owner/repo,...] [--digest-repo owner/repo] [--dry-run] [--json]
`

export interface FleetDigestOptions {
  repos: readonly string[]
  digestRepo?: string
  dryRun?: boolean
  token?: string
  appAuth?: GitHubAppAuth
  appId?: number
  appPrivateKey?: string
  actorLogin?: string
  githubApiUrl?: string
  updatedAt?: string
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}

export interface FleetTrackingIssue {
  repo: string
  number: number
  title: string
  url: string
  updatedAt: string
}

export interface FleetDigestResult {
  body: string
  needsYouPrs: NeedsYouPullRequestInput[]
  trackingIssues: FleetTrackingIssue[]
  warnings: string[]
  issueNumber?: number
  issueUrl?: string
  action: 'created' | 'updated' | 'dry_run'
}

interface ParsedDigestArgs {
  repos?: string
  digestRepo?: string
  dryRun: boolean
  json: boolean
  help: boolean
}

function parseDigestCliArgs(args: readonly string[]): Result<ParsedDigestArgs, TaskFailure> {
  const valueFlags = new Set(['--repos', '--digest-repo'])
  const booleanFlags = new Set(['--dry-run', '--json'])
  let repos: string | undefined
  let digestRepo: string | undefined
  let dryRun = false
  let json = false
  let help = false

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-h' || arg === '--help') {
      help = true
      continue
    }
    if (!arg.startsWith('-'))
      return err({ _tag: 'Configuration', message: `Unexpected argument for digest: ${arg}.` })

    const eqIndex = arg.indexOf('=')
    if (eqIndex !== -1) {
      const flag = arg.slice(0, eqIndex)
      const val = arg.slice(eqIndex + 1)
      if (!valueFlags.has(flag))
        return err({ _tag: 'Configuration', message: `Unknown option: ${flag}.` })
      if (flag === '--repos')
        repos = val
      else if (flag === '--digest-repo')
        digestRepo = val
      continue
    }
    if (booleanFlags.has(arg)) {
      if (arg === '--dry-run')
        dryRun = true
      else if (arg === '--json')
        json = true
      continue
    }
    if (valueFlags.has(arg)) {
      const next = args[i + 1]
      if (next === undefined)
        return err({ _tag: 'Configuration', message: `Option ${arg} requires a value.` })
      if (arg === '--repos')
        repos = next
      else if (arg === '--digest-repo')
        digestRepo = next
      i++
      continue
    }
    return err({ _tag: 'Configuration', message: `Unknown option: ${arg}.` })
  }

  return ok({
    ...(repos !== undefined ? { repos } : {}),
    ...(digestRepo !== undefined ? { digestRepo } : {}),
    dryRun,
    json,
    help,
  })
}

function parseFleetReposList(raw: string | readonly string[] | undefined): string[] {
  if (!raw)
    return []
  const entries = Array.isArray(raw) ? raw : [raw]
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of entries) {
    for (const part of entry.split(/[\r\n,]/)) {
      const trimmed = part.trim()
      if (!trimmed || trimmed.startsWith('#'))
        continue
      const key = trimmed.toLowerCase()
      if (!seen.has(key)) {
        seen.add(key)
        out.push(trimmed)
      }
    }
  }
  return out
}

function cleanDigestCell(value: string): string {
  return value
    .replaceAll(DIGEST_CELL_MARKER_PATTERN, ' ')
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\u0000-\u001F\u007F]/g, ' ')
    .replaceAll('|', '\\|')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DIGEST_CELL_CHARS)
}

function cleanDigestCodeSpan(value: string): string {
  return cleanDigestCell(value).replaceAll('`', '')
}

function isSafeHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  }
  catch {
    return false
  }
}

function parseOverviewReviewComment(body: string): {
  worth: WorthTier
  isBlocked: boolean
  isDelicate: boolean
  isReady: boolean
  isReject: boolean
} {
  const headline = extractStatusHeadline(body) ?? ''
  const valueMatch = /\bV(\d{1,3})\b/.exec(headline) ?? /\bV(\d{1,3})\b/.exec(body)
  const worth: WorthTier = valueMatch?.[1] !== undefined
    ? Math.max(1, Math.min(5, Math.round(Number(valueMatch[1]) / 20))) as WorthTier
    : 3

  return {
    worth,
    isBlocked: /^(?:blocked|changes needed)\b/i.test(headline),
    isDelicate: /^delicate\b/i.test(headline),
    isReady: /^(?:ready|fast)\b/i.test(headline),
    isReject: /^(?:dismissal recommended|reject)\b/i.test(headline),
  }
}

function mapPullRequestFiles(rawFiles: unknown): PullRequestFile[] {
  if (!Array.isArray(rawFiles))
    return []
  const files: PullRequestFile[] = []
  for (const entry of rawFiles) {
    const obj = githubObject(entry)
    if (!obj || typeof obj.filename !== 'string' || obj.filename.trim().length === 0)
      continue
    const rawStatus = typeof obj.status === 'string' ? obj.status : 'modified'
    const status: PullRequestFile['status'] = VALID_PR_FILE_STATUSES.has(rawStatus as PullRequestFile['status'])
      ? rawStatus as PullRequestFile['status']
      : 'modified'
    const additions = typeof obj.additions === 'number' && Number.isFinite(obj.additions) && obj.additions >= 0 ? obj.additions : 0
    const deletions = typeof obj.deletions === 'number' && Number.isFinite(obj.deletions) && obj.deletions >= 0 ? obj.deletions : 0
    const previousFilename = typeof obj.previous_filename === 'string' && obj.previous_filename.trim().length > 0
      ? obj.previous_filename.trim()
      : null
    files.push({
      path: obj.filename.trim(),
      status,
      additions,
      deletions,
      previousFilename,
    })
  }
  return files
}

function renderFleetDigestWithExtras(
  needsYouPrs: readonly NeedsYouPullRequestInput[],
  trackingIssues: readonly FleetTrackingIssue[],
  warnings: readonly string[],
  updatedAt: string,
): string {
  const baseBody = renderFleetNeedsYouDigest(needsYouPrs, { updatedAt })
  const extraSections: string[] = []

  if (trackingIssues.length > 0) {
    const sorted = [...trackingIssues].sort((left, right) => {
      const repoCmp = left.repo.localeCompare(right.repo)
      return repoCmp !== 0 ? repoCmp : left.number - right.number
    })
    const rows = sorted.map((issue) => {
      const repoCell = `\`${cleanDigestCodeSpan(issue.repo)}\``
      const refCell = isSafeHttpUrl(issue.url)
        ? `[#${issue.number}](${issue.url})`
        : `#${issue.number}`
      const titleCell = cleanDigestCell(issue.title) || '(untitled)'
      const updatedCell = cleanDigestCell(issue.updatedAt.slice(0, 10))
      return `| ${repoCell} | ${refCell} | ${titleCell} | ${updatedCell} |`
    })
    extraSections.push([
      '### Open tracking issues',
      '',
      '| Repo | Issue | Title | Updated |',
      '| --- | --- | --- | --- |',
      ...rows,
    ].join('\n'))
  }

  if (warnings.length > 0) {
    extraSections.push([
      '### Warnings',
      '',
      ...warnings.map(warning => `- ${cleanDigestCell(warning)}`),
    ].join('\n'))
  }

  if (extraSections.length === 0)
    return baseBody

  const lines = baseBody.split('\n')
  const lastLine = lines.at(-1)
  if (lastLine && lastLine.startsWith('<sub>')) {
    const prefix = lines.slice(0, -1).join('\n').trimEnd()
    return `${prefix}\n\n${extraSections.join('\n\n')}\n\n${lastLine}`
  }
  return `${baseBody.trimEnd()}\n\n${extraSections.join('\n\n')}`
}

/**
 * Runs the zero-LLM cross-repo fleet digest, scoring open pull requests against each
 * repository's `.pulld.yaml` merge-risk policy and upserting a single pinned state issue.
 */
export async function runFleetDigest(options: FleetDigestOptions): Promise<Result<FleetDigestResult, TaskFailure>> {
  const repos = parseFleetReposList(options.repos)
  if (repos.length === 0)
    return err({ _tag: 'Configuration', message: 'At least one repository is required (--repos or PULLD_FLEET_REPOS).' })

  for (const repo of repos) {
    const parsedRepo = parseRepositoryName(repo)
    if (parsedRepo._tag === 'Err')
      return err({ _tag: 'Configuration', message: `Invalid repository "${repo}": ${parsedRepo.error.message}` })
  }

  const dryRun = options.dryRun === true
  const digestRepo = options.digestRepo?.trim() || undefined
  if (!dryRun && !digestRepo)
    return err({ _tag: 'Configuration', message: 'Digest repository is required (--digest-repo or GITHUB_REPOSITORY).' })

  let parsedDigestRepo: { owner: string, name: string } | undefined
  if (digestRepo) {
    const parsed = parseRepositoryName(digestRepo)
    if (parsed._tag === 'Err')
      return err({ _tag: 'Configuration', message: `Invalid digest repository "${digestRepo}": ${parsed.error.message}` })
    parsedDigestRepo = parsed.value
  }

  const fetchFn = options.fetch ?? globalThis.fetch
  const apiBase = (options.githubApiUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const fallbackToken = options.token?.trim() || undefined

  let appAuth = options.appAuth
  const normalizedPrivateKey = options.appPrivateKey?.trim()
    ? (!options.appPrivateKey.includes('\n') && options.appPrivateKey.includes('\\n')
        ? options.appPrivateKey.trim().replaceAll('\\n', '\n')
        : options.appPrivateKey.trim())
    : undefined

  if (!appAuth && options.appId !== undefined && normalizedPrivateKey) {
    if (!githubId(options.appId))
      return err({ _tag: 'Configuration', message: 'PULLD_APP_ID must be a positive integer.' })
    appAuth = createGitHubAppAuth({
      appId: options.appId,
      privateKey: normalizedPrivateKey,
      fetch: fetchFn,
      apiUrl: apiBase,
    })
  }

  if (!dryRun && !appAuth && !fallbackToken) {
    return err({
      _tag: 'Authorization',
      message: 'GitHub credentials are required (PULLD_APP_ID + PULLD_APP_PRIVATE_KEY, PULLD_GITHUB_TOKEN, or GITHUB_TOKEN).',
    })
  }

  const resolveRepoToken = async (repository: string, access: GitHubAccess): Promise<Result<string | undefined, TaskFailure>> => {
    if (appAuth) {
      const cred = await appAuth.token(repository, access, options.signal).catch((error: unknown) =>
        err<TaskFailure>({
          _tag: 'Authorization',
          message: `GitHub App token minting failed: ${error instanceof Error ? error.message : String(error)}`,
        }),
      )
      if (cred._tag === 'Err')
        return cred
      return ok(cred.value.token)
    }
    if (fallbackToken)
      return ok(fallbackToken)
    if (dryRun && access === 'read')
      return ok(undefined)
    return err({
      _tag: 'Authorization',
      message: 'GitHub credentials are required to access GitHub API.',
    })
  }

  const githubRequest = async (
    repository: string | null,
    access: GitHubAccess,
    path: string,
    init: { method?: 'GET' | 'POST' | 'PATCH', body?: unknown } = {},
  ): Promise<Result<{ status: number, data: unknown, linkHeader: string | null }, TaskFailure & { status?: number }>> => {
    let authToken: string | undefined
    if (repository !== null) {
      const tokenRes = await resolveRepoToken(repository, access)
      if (tokenRes._tag === 'Err')
        return tokenRes
      authToken = tokenRes.value
    }
    else {
      authToken = fallbackToken
    }

    const timeoutSignal = AbortSignal.timeout(15_000)
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
    const response = await Promise.resolve().then(() => fetchFn(`${apiBase}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        'accept': 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'pulld',
        'x-github-api-version': '2022-11-28',
        ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal,
      redirect: 'error',
    })).then(ok, () => err<TaskFailure & { status?: number }>(githubTransportFailure(options.signal)))
    if (response._tag === 'Err')
      return response

    if (!response.value.ok) {
      await response.value.body?.cancel().catch(() => {
        // Discarding failed response body cannot override the HTTP status outcome.
      })
      return err({ ...githubHttpFailure(response.value, Date.now()), status: response.value.status })
    }

    const linkHeader = response.value.headers.get('link')
    const data = await readGitHubJson(response.value, undefined, options.signal)
    if (data._tag === 'Err')
      return data
    return ok({ status: response.value.status, data: data.value, linkHeader })
  }

  let actorLogin = options.actorLogin?.trim() || undefined
  const trustAppId = appAuth?.appId ?? (options.appId !== undefined && githubId(options.appId) ? options.appId : undefined)

  if (!actorLogin && appAuth) {
    const appIdentity = await appAuth.identity(options.signal).catch(() =>
      err<TaskFailure>({ _tag: 'Transient', message: 'GitHub App identity lookup failed.' }),
    )
    if (appIdentity._tag === 'Ok') {
      const slug = appIdentity.value.slug.trim()
      if (slug.length > 0)
        actorLogin = slug.toLowerCase().endsWith('[bot]') ? slug : `${slug}[bot]`
    }
  }
  else if (!actorLogin && !appAuth && fallbackToken) {
    // Best-effort PAT actor lookup; GITHUB_TOKEN in Actions returns 403 on /user and falls back to github-actions[bot].
    const userRes = await githubRequest(null, 'read', '/user')
    if (userRes._tag === 'Ok') {
      const userObj = githubObject(userRes.value.data)
      if (typeof userObj?.login === 'string' && userObj.login.trim().length > 0)
        actorLogin = userObj.login.trim()
    }
  }

  const trustOptions: TrustedStateAuthorOptions = {
    ...(actorLogin ? { actorLogin } : {}),
    ...(trustAppId !== undefined ? { appId: trustAppId } : {}),
  }

  const needsYouPrs: NeedsYouPullRequestInput[] = []
  const trackingIssues: FleetTrackingIssue[] = []
  const warnings: string[] = []

  for (const repo of repos) {
    const parsedRepo = parseRepositoryName(repo)
    if (parsedRepo._tag === 'Err')
      continue
    const repoPath = `/repos/${encodeURIComponent(parsedRepo.value.owner)}/${encodeURIComponent(parsedRepo.value.name)}`

    let repoConfig = defaultRepoPulldConfig()
    const configRes = await githubRequest(repo, 'read', `${repoPath}/contents/.pulld.yaml`)
    if (configRes._tag === 'Ok') {
      const fileObj = githubObject(configRes.value.data)
      if (typeof fileObj?.content === 'string') {
        const decoded = Buffer.from(fileObj.content.replaceAll(/\s+/g, ''), 'base64').toString('utf8')
        const parsedConfig = parseRepoPulldConfigYaml(decoded)
        if (parsedConfig._tag === 'Ok')
          repoConfig = parsedConfig.value
        else
          warnings.push(`\`${repo}\`: invalid .pulld.yaml (${parsedConfig.error.message}); using balanced defaults`)
      }
    }
    else if (configRes.error.status !== 404) {
      warnings.push(`\`${repo}\`: failed to load .pulld.yaml (${configRes.error.message}); using balanced defaults`)
    }

    const pullsRes = await githubRequest(repo, 'read', `${repoPath}/pulls?state=open&per_page=30`)
    if (pullsRes._tag === 'Err') {
      warnings.push(`\`${repo}\`: ${pullsRes.error.message}`)
      continue
    }

    const rawPulls = Array.isArray(pullsRes.value.data) ? pullsRes.value.data : []
    for (const rawPr of rawPulls) {
      const pr = githubObject(rawPr)
      if (!pr || pr.draft === true || !githubId(pr.number))
        continue

      const prNumber = pr.number
      const filesRes = await githubRequest(repo, 'read', `${repoPath}/pulls/${prNumber}/files?per_page=100`)
      if (filesRes._tag === 'Err') {
        warnings.push(`\`${repo}#${prNumber}\`: failed to load changed files (${filesRes.error.message})`)
        continue
      }

      const files = mapPullRequestFiles(filesRes.value.data)
      const floor = evaluateMergeRiskFloor(files, repoConfig.policy.mergeRisk, {
        ...(repoConfig.protectedPaths ? { extraProtectedPaths: repoConfig.protectedPaths } : {}),
      })

      const commentsRes = await githubRequest(repo, 'read', `${repoPath}/issues/${prNumber}/comments?per_page=50`)
      if (commentsRes._tag === 'Err') {
        warnings.push(`\`${repo}#${prNumber}\`: failed to load review comments (${commentsRes.error.message})`)
        continue
      }

      const overviewMarker = formatOverviewMarker(prNumber)
      const rawComments = Array.isArray(commentsRes.value.data) ? commentsRes.value.data : []
      let latestOverviewBody: string | undefined
      for (let i = rawComments.length - 1; i >= 0; i--) {
        const comment = githubObject(rawComments[i])
        if (!comment || typeof comment.body !== 'string')
          continue
        if (!comment.body.includes(overviewMarker))
          continue
        if (!isTrustedBotAuthor(comment, trustOptions) && !isTrustedStateAuthor(comment, trustOptions))
          continue
        latestOverviewBody = comment.body
        break
      }

      const overview = latestOverviewBody !== undefined ? parseOverviewReviewComment(latestOverviewBody) : null
      const headObj = githubObject(pr.head)
      const headRepoObj = githubObject(headObj?.repo)
      const headRepoFullName = typeof headRepoObj?.full_name === 'string' ? headRepoObj.full_name.trim() : ''
      const isExternalFork = headRepoFullName.length === 0 || headRepoFullName.toLowerCase() !== repo.toLowerCase()

      const assessment = assessPullRequest({
        worth: overview ? (overview.isReject ? 0 : overview.worth) : 3,
        floor,
        ...(overview?.isDelicate ? { agentEase: Math.min(floor.easeFloor, repoConfig.policy.delicateMaxEase) as EaseTier } : {}),
        ciStatus: overview ? 'passing' : 'pending',
        hasTargetedTest: floor.testFiles > 0 || floor.prodFiles === 0 || !repoConfig.policy.fastMerge.requireTestChange,
        isProseOnly: floor.isProseOnly,
        ...(overview?.isBlocked ? { findings: [{ severity: 'high', confidence: 90 }] } : {}),
        mergeProofEligible: overview?.isReady === true,
        isFork: isExternalFork,
        policy: repoConfig.policy,
      })

      if (assessment.needsYou) {
        const title = typeof pr.title === 'string' && pr.title.trim().length > 0 ? pr.title.trim() : undefined
        const url = typeof pr.html_url === 'string' && pr.html_url.trim().length > 0 ? pr.html_url.trim() : undefined
        needsYouPrs.push({
          repo,
          prNumber,
          ...(title ? { title } : {}),
          ...(url ? { url } : {}),
          assessment,
          fleetPriority: repoConfig.policy.fleetPriority,
        })
      }
    }

    const issuesRes = await githubRequest(repo, 'read', `${repoPath}/issues?state=open&per_page=50`)
    if (issuesRes._tag === 'Err') {
      warnings.push(`\`${repo}\`: failed to load tracking issues (${issuesRes.error.message})`)
      continue
    }

    const rawIssues = Array.isArray(issuesRes.value.data) ? issuesRes.value.data : []
    for (const rawIssue of rawIssues) {
      const issue = githubObject(rawIssue)
      if (!issue || 'pull_request' in issue || !githubId(issue.number) || typeof issue.body !== 'string')
        continue
      if (!issue.body.includes(STATE_MARKER_PREFIX))
        continue
      if (issue.body.includes(FLEET_NEEDS_YOU_MARKER) || issue.body.includes(LEGACY_FLEET_DIGEST_MARKER))
        continue
      if (!isTrustedStateAuthor(issue, trustOptions))
        continue
      trackingIssues.push({
        repo,
        number: issue.number,
        title: typeof issue.title === 'string' ? issue.title : '',
        url: typeof issue.html_url === 'string' ? issue.html_url : '',
        updatedAt: typeof issue.updated_at === 'string' ? issue.updated_at : '',
      })
    }
  }

  const updatedAt = options.updatedAt ?? new Date().toISOString()
  const body = renderFleetDigestWithExtras(needsYouPrs, trackingIssues, warnings, updatedAt)

  if (dryRun) {
    return ok({
      body,
      needsYouPrs,
      trackingIssues,
      warnings,
      action: 'dry_run',
    })
  }

  const digestOwner = parsedDigestRepo!.owner
  const digestName = parsedDigestRepo!.name
  const digestRepoPath = `/repos/${encodeURIComponent(digestOwner)}/${encodeURIComponent(digestName)}`

  let existingPrimary: Record<string, unknown> | undefined
  let existingLegacy: Record<string, unknown> | undefined
  let nextPath: string | null = `${digestRepoPath}/issues?state=open&per_page=100`
  for (let page = 1; page <= MAX_STATE_ISSUE_PAGES && nextPath; page++) {
    const listed = await githubRequest(digestRepo!, 'comment', nextPath)
    if (listed._tag === 'Err')
      return listed

    if (Array.isArray(listed.value.data)) {
      for (const rawIssue of listed.value.data) {
        const issue = githubObject(rawIssue)
        if (!issue || 'pull_request' in issue || !githubId(issue.number) || typeof issue.body !== 'string')
          continue
        if (!isTrustedStateAuthor(issue, trustOptions))
          continue
        if (!existingPrimary && issue.body.includes(FLEET_NEEDS_YOU_MARKER)) {
          existingPrimary = issue
          break
        }
        if (!existingLegacy && issue.body.includes(LEGACY_FLEET_DIGEST_MARKER))
          existingLegacy = issue
      }
    }
    if (existingPrimary)
      break

    const links = parseGitHubLinkHeader(listed.value.linkHeader)
    nextPath = links.next ? toSameOriginApiPath(links.next, apiBase) : null
  }

  const existing = existingPrimary ?? existingLegacy
  if (existing && githubId(existing.number)) {
    const patched = await githubRequest(digestRepo!, 'comment', `${digestRepoPath}/issues/${existing.number}`, {
      method: 'PATCH',
      body: {
        title: FLEET_DIGEST_ISSUE_TITLE,
        body,
      },
    })
    if (patched._tag === 'Err')
      return patched
    const patchedObj = githubObject(patched.value.data)
    const issueUrl = typeof patchedObj?.html_url === 'string'
      ? patchedObj.html_url
      : typeof existing.html_url === 'string'
        ? existing.html_url
        : undefined
    return ok({
      body,
      needsYouPrs,
      trackingIssues,
      warnings,
      issueNumber: existing.number,
      ...(issueUrl ? { issueUrl } : {}),
      action: 'updated',
    })
  }

  const created = await githubRequest(digestRepo!, 'comment', `${digestRepoPath}/issues`, {
    method: 'POST',
    body: {
      title: FLEET_DIGEST_ISSUE_TITLE,
      body,
    },
  })
  if (created._tag === 'Err')
    return created
  const createdObj = githubObject(created.value.data)
  const issueNumber = githubId(createdObj?.number) ? createdObj.number : undefined
  const issueUrl = typeof createdObj?.html_url === 'string' ? createdObj.html_url : undefined
  return ok({
    body,
    needsYouPrs,
    trackingIssues,
    warnings,
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    ...(issueUrl ? { issueUrl } : {}),
    action: 'created',
  })
}

const ONBOARD_HELP_TEXT = `pulld onboard — Configure GitHub Actions variables, secrets, and zero-touch workflows for a repository

Usage:
  pulld onboard <owner/repo> --relay-url <url> [options]

Options:
  --relay-url <url>               HTTPS URL of the Pulld relay (required, or PULLD_RELAY_URL)
  --app-id <id>                   Optional GitHub App ID (sets PULLD_APP_ID variable)
  --app-private-key-file <path>   Optional PEM key file piped via stdin to PULLD_APP_PRIVATE_KEY
  --github-token-file <path>      Optional token file piped via stdin to PULLD_GITHUB_TOKEN
  --ai-policy-url <url>           Optional HTTPS URL (sets PULLD_AI_POLICY_URL variable)
  --preset <name>                 Starter preset for .pulld.yaml (strict|balanced|frugal|rapid)
  --pr-conformance                Enable prConformance: true in .pulld.yaml
  --vars-only                     Only configure GitHub variables/secrets (skip workflow files)
  --dir <path>                    Local workspace directory to write workflows and .pulld.yaml
  --force                         Overwrite existing files when --dir is provided
  --dry-run                       Validate inputs and print the ready-to-apply plan without mutating
  --json                          Emit machine-readable JSON output
`

const MAX_ONBOARD_URL_CHARS = 2048
const MAX_EXEC_CAPTURE_CHARS = 64 * 1024
const ONBOARD_EXEC_TIMEOUT_MS = 30_000

export interface OnboardExecOptions {
  input?: string
  cwd?: string
}

export interface OnboardExecResult {
  exitCode: number
  stdout: string
  stderr: string
}

export type OnboardExecFn = (
  command: string,
  args: readonly string[],
  options?: OnboardExecOptions,
) => Promise<OnboardExecResult>

export type OnboardReadFileFn = (filePath: string) => Promise<string>

export interface OnboardPlannedVariable {
  name: string
  value: string
}

export interface OnboardPlannedSecret {
  name: string
  sourceFile: string
}

export interface OnboardPlannedFile {
  relativePath: string
  content: string
}

export interface OnboardRepoOptions {
  repo: string
  relayUrl: string
  appId?: string | number
  appPrivateKeyFile?: string
  githubTokenFile?: string
  aiPolicyUrl?: string
  preset?: PresetBucket | string
  prConformance?: boolean
  varsOnly?: boolean
  dir?: string
  force?: boolean
  dryRun?: boolean
  cwd?: string
  exec?: OnboardExecFn
  readFile?: OnboardReadFileFn
}

export interface OnboardRepoResult {
  repo: string
  action: 'applied' | 'dry_run'
  variables: OnboardPlannedVariable[]
  secrets: OnboardPlannedSecret[]
  plannedFiles: OnboardPlannedFile[]
  writtenFiles: string[]
  skippedFiles: string[]
}

interface ParsedOnboardArgs {
  repo?: string
  relayUrl?: string
  appId?: string
  appPrivateKeyFile?: string
  githubTokenFile?: string
  aiPolicyUrl?: string
  preset?: string
  prConformance: boolean
  varsOnly: boolean
  dir?: string
  force: boolean
  dryRun: boolean
  json: boolean
  help: boolean
}

function parseOnboardCliArgs(args: readonly string[]): Result<ParsedOnboardArgs, TaskFailure> {
  const valueFlags = new Set([
    '--relay-url',
    '--app-id',
    '--app-private-key-file',
    '--github-token-file',
    '--ai-policy-url',
    '--preset',
    '--dir',
  ])
  const booleanFlags = new Set(['--pr-conformance', '--vars-only', '--force', '--dry-run', '--json'])
  const positionals: string[] = []
  const values = new Map<string, string>()
  const booleans = new Set<string>()
  let help = false

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-h' || arg === '--help') {
      help = true
      continue
    }
    if (!arg.startsWith('-')) {
      positionals.push(arg)
      continue
    }
    const eqIndex = arg.indexOf('=')
    if (eqIndex !== -1) {
      const flag = arg.slice(0, eqIndex)
      const val = arg.slice(eqIndex + 1)
      if (!valueFlags.has(flag))
        return err({ _tag: 'Configuration', message: `Unknown option: ${flag}.` })
      values.set(flag, val)
      continue
    }
    if (booleanFlags.has(arg)) {
      booleans.add(arg)
      continue
    }
    if (valueFlags.has(arg)) {
      const next = args[i + 1]
      if (next === undefined)
        return err({ _tag: 'Configuration', message: `Option ${arg} requires a value.` })
      values.set(arg, next)
      i++
      continue
    }
    return err({ _tag: 'Configuration', message: `Unknown option: ${arg}.` })
  }

  if (positionals.length > 1)
    return err({ _tag: 'Configuration', message: `Unexpected argument for onboard: ${positionals[1]}.` })

  const repo = positionals[0]
  const relayUrl = values.get('--relay-url')
  const appId = values.get('--app-id')
  const appPrivateKeyFile = values.get('--app-private-key-file')
  const githubTokenFile = values.get('--github-token-file')
  const aiPolicyUrl = values.get('--ai-policy-url')
  const preset = values.get('--preset')
  const dir = values.get('--dir')

  return ok({
    ...(repo !== undefined ? { repo } : {}),
    ...(relayUrl !== undefined ? { relayUrl } : {}),
    ...(appId !== undefined ? { appId } : {}),
    ...(appPrivateKeyFile !== undefined ? { appPrivateKeyFile } : {}),
    ...(githubTokenFile !== undefined ? { githubTokenFile } : {}),
    ...(aiPolicyUrl !== undefined ? { aiPolicyUrl } : {}),
    ...(preset !== undefined ? { preset } : {}),
    prConformance: booleans.has('--pr-conformance'),
    varsOnly: booleans.has('--vars-only'),
    ...(dir !== undefined ? { dir } : {}),
    force: booleans.has('--force'),
    dryRun: booleans.has('--dry-run'),
    json: booleans.has('--json'),
    help,
  })
}

function validateHttpsUrl(raw: string, flagName: string, stripTrailingSlash = false): Result<string, TaskFailure> {
  const trimmed = raw.trim()
  // eslint-disable-next-line no-control-regex
  if (!trimmed.startsWith('https://') || trimmed.length > MAX_ONBOARD_URL_CHARS || /[\u0000-\u001F\u007F\s()[\]<>]/.test(trimmed))
    return err({ _tag: 'Configuration', message: `${flagName} must be a valid https:// URL without whitespace, brackets, parentheses, or credentials.` })
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    return err({ _tag: 'Configuration', message: `${flagName} must be a valid https:// URL without whitespace, brackets, parentheses, or credentials.` })
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.length === 0 || parsed.username.length > 0 || parsed.password.length > 0)
    return err({ _tag: 'Configuration', message: `${flagName} must be a valid https:// URL without whitespace, brackets, parentheses, or credentials.` })
  return ok(stripTrailingSlash ? trimmed.replace(/\/+$/, '') : trimmed)
}

function scrubSecretValue(text: string, secret: string): string {
  if (!text || !secret)
    return text
  let scrubbed = text.replaceAll(secret, '[REDACTED]')
  for (const line of secret.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length >= 8 && !trimmed.startsWith('-----'))
      scrubbed = scrubbed.replaceAll(trimmed, '[REDACTED]')
  }
  return scrubbed
}

async function defaultOnboardExec(
  command: string,
  args: readonly string[],
  options: OnboardExecOptions = {},
): Promise<OnboardExecResult> {
  return new Promise((resolveExec, rejectExec) => {
    const child = spawn(command, [...args], {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      if (settled)
        return
      settled = true
      child.kill('SIGTERM')
      rejectExec(new Error(`Command "${command}" timed out after ${ONBOARD_EXEC_TIMEOUT_MS}ms.`))
    }, ONBOARD_EXEC_TIMEOUT_MS)

    const finishResolve = (result: OnboardExecResult) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      resolveExec(result)
    }

    const finishReject = (error: unknown) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      rejectExec(error)
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < MAX_EXEC_CAPTURE_CHARS)
        stdout += chunk.slice(0, MAX_EXEC_CAPTURE_CHARS - stdout.length)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < MAX_EXEC_CAPTURE_CHARS)
        stderr += chunk.slice(0, MAX_EXEC_CAPTURE_CHARS - stderr.length)
    })
    child.stdin.on('error', () => {
      // Ignore EPIPE when the child exits before consuming stdin.
    })
    child.on('error', finishReject)
    child.on('close', (code) => {
      finishResolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
      })
    })
    if (options.input !== undefined)
      child.stdin.write(options.input)
    child.stdin.end()
  })
}

/**
 * Configures a GitHub repository for Pulld by setting repository variables and stdin-piped
 * secrets via `gh`, and optionally generating zero-touch workflows plus `.pulld.yaml`.
 */
export async function runOnboardRepo(options: OnboardRepoOptions): Promise<Result<OnboardRepoResult, TaskFailure>> {
  const parsedRepo = parseRepositoryName(options.repo)
  if (parsedRepo._tag === 'Err')
    return err({ _tag: 'Configuration', message: `Invalid repository "${options.repo}": ${parsedRepo.error.message}` })
  const canonicalRepo = `${parsedRepo.value.owner}/${parsedRepo.value.name}`

  const relayRes = validateHttpsUrl(options.relayUrl, '--relay-url', true)
  if (relayRes._tag === 'Err')
    return relayRes

  let normalizedAiPolicyUrl: string | undefined
  if (options.aiPolicyUrl !== undefined) {
    const policyRes = validateHttpsUrl(options.aiPolicyUrl, '--ai-policy-url', false)
    if (policyRes._tag === 'Err')
      return policyRes
    normalizedAiPolicyUrl = policyRes.value
  }

  let normalizedAppId: string | undefined
  if (options.appId !== undefined) {
    const rawAppId = String(options.appId).trim()
    if (!/^\d+$/.test(rawAppId) || !githubId(Number(rawAppId)))
      return err({ _tag: 'Configuration', message: '--app-id must be a positive integer.' })
    normalizedAppId = rawAppId
  }

  let preset: PresetBucket = 'balanced'
  if (options.preset !== undefined) {
    const trimmedPreset = options.preset.trim()
    if (!isPresetBucket(trimmedPreset))
      return err({ _tag: 'Configuration', message: `Unsupported preset "${options.preset}". Expected one of: strict, balanced, frugal, rapid.` })
    preset = trimmedPreset
  }

  const cwd = options.cwd ?? process.cwd()
  const validatePathArg = (rawPath: string | undefined, flagName: string): Result<string | undefined, TaskFailure> => {
    if (rawPath === undefined)
      return ok(undefined)
    const trimmed = rawPath.trim()
    if (trimmed.length === 0 || trimmed.includes('\0'))
      return err({ _tag: 'Configuration', message: `${flagName} must be a non-empty file path.` })
    return ok(resolve(cwd, trimmed))
  }

  const appPrivateKeyPath = validatePathArg(options.appPrivateKeyFile, '--app-private-key-file')
  if (appPrivateKeyPath._tag === 'Err')
    return appPrivateKeyPath
  const githubTokenPath = validatePathArg(options.githubTokenFile, '--github-token-file')
  if (githubTokenPath._tag === 'Err')
    return githubTokenPath
  const targetDir = validatePathArg(options.dir, '--dir')
  if (targetDir._tag === 'Err')
    return targetDir

  const variables: OnboardPlannedVariable[] = [
    { name: 'PULLD_RELAY_URL', value: relayRes.value },
  ]
  if (normalizedAppId !== undefined)
    variables.push({ name: 'PULLD_APP_ID', value: normalizedAppId })
  if (normalizedAiPolicyUrl !== undefined)
    variables.push({ name: 'PULLD_AI_POLICY_URL', value: normalizedAiPolicyUrl })

  const secrets: OnboardPlannedSecret[] = []
  if (appPrivateKeyPath.value !== undefined)
    secrets.push({ name: 'PULLD_APP_PRIVATE_KEY', sourceFile: appPrivateKeyPath.value })
  if (githubTokenPath.value !== undefined)
    secrets.push({ name: 'PULLD_GITHUB_TOKEN', sourceFile: githubTokenPath.value })

  const varsOnly = options.varsOnly === true
  const prConformance = options.prConformance === true
  const plannedFiles: OnboardPlannedFile[] = varsOnly
    ? []
    : [
        { relativePath: join('.github', 'workflows', 'pulld.yml'), content: buildWorkflowTemplate() },
        { relativePath: join('.github', 'workflows', 'pulld-commands.yml'), content: buildCommandsWorkflowTemplate() },
        { relativePath: join('.github', 'workflows', 'pulld-automations.yml'), content: buildAutomationsWorkflowTemplate() },
        { relativePath: '.pulld.yaml', content: buildMinimalPulldConfigTemplate({ preset, prConformance }) },
      ]

  if (options.dryRun === true) {
    return ok({
      repo: canonicalRepo,
      action: 'dry_run',
      variables,
      secrets,
      plannedFiles,
      writtenFiles: [],
      skippedFiles: [],
    })
  }

  const readFileFn: OnboardReadFileFn = options.readFile ?? (filePath => readFile(filePath, 'utf8'))
  const secretPayloads = new Map<string, string>()
  for (const secret of secrets) {
    const contentRes = await Promise.resolve().then(() => readFileFn(secret.sourceFile)).then(
      ok,
      () => err<TaskFailure>({ _tag: 'Configuration', message: `Cannot read secret file for ${secret.name}: ${secret.sourceFile}.` }),
    )
    if (contentRes._tag === 'Err')
      return contentRes
    const trimmed = contentRes.value.trim()
    if (trimmed.length === 0)
      return err({ _tag: 'Configuration', message: `Secret file for ${secret.name} is empty: ${secret.sourceFile}.` })
    secretPayloads.set(secret.name, trimmed)
  }

  const execFn: OnboardExecFn = options.exec ?? defaultOnboardExec

  for (const variable of variables) {
    const execRes = await Promise.resolve().then(() => execFn(
      'gh',
      ['variable', 'set', variable.name, '--body', variable.value, '-R', canonicalRepo],
      { cwd },
    )).then(ok, (error: unknown) => err<TaskFailure>({
      _tag: 'Transient',
      message: `Failed to execute gh for variable ${variable.name}: ${error instanceof Error ? error.message : String(error)}`,
    }))
    if (execRes._tag === 'Err')
      return execRes
    if (execRes.value.exitCode !== 0) {
      const detail = (execRes.value.stderr || execRes.value.stdout).trim() || `exit code ${execRes.value.exitCode}`
      return err({ _tag: 'Permanent', message: `Failed to set variable ${variable.name} on ${canonicalRepo}: ${detail}` })
    }
  }

  for (const secret of secrets) {
    const secretValue = secretPayloads.get(secret.name)!
    const execRes = await Promise.resolve().then(() => execFn(
      'gh',
      ['secret', 'set', secret.name, '-R', canonicalRepo],
      { cwd, input: secretValue },
    )).then(ok, (error: unknown) => err<TaskFailure>({
      _tag: 'Transient',
      message: `Failed to execute gh for secret ${secret.name}: ${scrubSecretValue(error instanceof Error ? error.message : String(error), secretValue)}`,
    }))
    if (execRes._tag === 'Err')
      return execRes
    if (execRes.value.exitCode !== 0) {
      const rawDetail = (execRes.value.stderr || execRes.value.stdout).trim() || `exit code ${execRes.value.exitCode}`
      const detail = scrubSecretValue(rawDetail, secretValue)
      return err({ _tag: 'Permanent', message: `Failed to set secret ${secret.name} on ${canonicalRepo}: ${detail}` })
    }
  }

  const writtenFiles: string[] = []
  const skippedFiles: string[] = []
  if (!varsOnly && targetDir.value !== undefined) {
    const force = options.force === true
    for (const file of plannedFiles) {
      const destination = join(targetDir.value, file.relativePath)
      if (!force && existsSync(destination)) {
        skippedFiles.push(destination)
        continue
      }
      await mkdir(dirname(destination), { recursive: true })
      await writeFile(destination, file.content, 'utf8')
      writtenFiles.push(destination)
    }
  }

  return ok({
    repo: canonicalRepo,
    action: 'applied',
    variables,
    secrets,
    plannedFiles,
    writtenFiles,
    skippedFiles,
  })
}

function formatOnboardTextOutput(result: OnboardRepoResult, options: { varsOnly: boolean, dir?: string }): string {
  const lines: string[] = []
  lines.push(result.action === 'dry_run'
    ? `Dry run for ${result.repo} (no changes applied)`
    : `Onboarded ${result.repo}`)

  lines.push('')
  lines.push('GitHub Actions variables:')
  for (const variable of result.variables) {
    lines.push(result.action === 'dry_run'
      ? `  gh variable set ${variable.name} --body ${variable.value} -R ${result.repo}`
      : `  set ${variable.name}=${variable.value}`)
  }

  if (result.secrets.length > 0) {
    lines.push('')
    lines.push('GitHub Actions secrets (piped via stdin):')
    for (const secret of result.secrets) {
      lines.push(result.action === 'dry_run'
        ? `  gh secret set ${secret.name} -R ${result.repo} < ${secret.sourceFile}`
        : `  set ${secret.name} (from ${secret.sourceFile})`)
    }
  }

  lines.push('')
  if (options.varsOnly) {
    lines.push('Workspace files: skipped (--vars-only)')
  }
  else if (result.action === 'dry_run') {
    lines.push(options.dir
      ? `Workspace files (target: ${options.dir}):`
      : 'Workspace files (pass --dir <path> to write locally):')
    for (const file of result.plannedFiles)
      lines.push(`  - ${file.relativePath}`)
  }
  else if (options.dir) {
    lines.push(`Workspace files (${options.dir}):`)
    for (const path of result.writtenFiles)
      lines.push(`  created ${path}`)
    for (const path of result.skippedFiles)
      lines.push(`  exists (use --force to overwrite): ${path}`)
  }
  else {
    lines.push('Workspace files ready (pass --dir <path> to write locally):')
    for (const file of result.plannedFiles)
      lines.push(`  - ${file.relativePath}`)
  }

  return `${lines.join('\n')}\n`
}

export async function runCli(args: readonly string[], deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env
  const cwd = deps.cwd ?? process.cwd()
  const stdout = deps.stdout ?? ((chunk: string) => {
    process.stdout.write(chunk)
  })
  const stderr = deps.stderr ?? ((chunk: string) => {
    process.stderr.write(chunk)
  })
  const fetchFn = deps.fetch ?? globalThis.fetch

  const emitError = (failure: TaskFailure, json: boolean): number => {
    stderr(`${json ? JSON.stringify({ _tag: 'Err', error: failure }) : failure.message}\n`)
    return 1
  }

  if (args[0] === 'onboard') {
    const parsedOnboard = parseOnboardCliArgs(args.slice(1))
    if (parsedOnboard._tag === 'Err')
      return emitError(parsedOnboard.error, args.includes('--json'))
    if (parsedOnboard.value.help) {
      stdout(ONBOARD_HELP_TEXT)
      return 0
    }
    const repo = parsedOnboard.value.repo?.trim()
    if (!repo)
      return emitError({ _tag: 'Configuration', message: 'onboard requires a <owner/repo> argument.' }, parsedOnboard.value.json)

    const relayUrl = parsedOnboard.value.relayUrl ?? env.PULLD_RELAY_URL
    if (!relayUrl)
      return emitError({ _tag: 'Configuration', message: '--relay-url is required (or set PULLD_RELAY_URL).' }, parsedOnboard.value.json)

    const outcome = await runOnboardRepo({
      repo,
      relayUrl,
      ...(parsedOnboard.value.appId !== undefined ? { appId: parsedOnboard.value.appId } : {}),
      ...(parsedOnboard.value.appPrivateKeyFile !== undefined ? { appPrivateKeyFile: parsedOnboard.value.appPrivateKeyFile } : {}),
      ...(parsedOnboard.value.githubTokenFile !== undefined ? { githubTokenFile: parsedOnboard.value.githubTokenFile } : {}),
      ...(parsedOnboard.value.aiPolicyUrl !== undefined ? { aiPolicyUrl: parsedOnboard.value.aiPolicyUrl } : {}),
      ...(parsedOnboard.value.preset !== undefined ? { preset: parsedOnboard.value.preset } : {}),
      prConformance: parsedOnboard.value.prConformance,
      varsOnly: parsedOnboard.value.varsOnly,
      ...(parsedOnboard.value.dir !== undefined ? { dir: parsedOnboard.value.dir } : {}),
      force: parsedOnboard.value.force,
      dryRun: parsedOnboard.value.dryRun,
      cwd,
      ...(deps.exec ? { exec: deps.exec } : {}),
      ...(deps.readFile ? { readFile: deps.readFile } : {}),
    })
    if (outcome._tag === 'Err')
      return emitError(outcome.error, parsedOnboard.value.json)

    if (parsedOnboard.value.json) {
      stdout(`${JSON.stringify(outcome.value)}\n`)
    }
    else {
      stdout(formatOnboardTextOutput(outcome.value, {
        varsOnly: parsedOnboard.value.varsOnly,
        ...(parsedOnboard.value.dir !== undefined ? { dir: resolve(cwd, parsedOnboard.value.dir) } : {}),
      }))
    }
    return 0
  }

  if (args[0] === 'digest') {
    const parsedDigest = parseDigestCliArgs(args.slice(1))
    if (parsedDigest._tag === 'Err')
      return emitError(parsedDigest.error, args.includes('--json'))
    if (parsedDigest.value.help) {
      stdout(DIGEST_HELP_TEXT)
      return 0
    }

    const digestRepo = parsedDigest.value.digestRepo?.trim() || env.GITHUB_REPOSITORY?.trim() || undefined
    const rawRepos = parsedDigest.value.repos ?? env.PULLD_FLEET_REPOS
    const repos = parseFleetReposList(rawRepos)
    const effectiveRepos = repos.length > 0 ? repos : (digestRepo ? [digestRepo] : [])

    const rawAppId = env.PULLD_APP_ID?.trim()
    let appId: number | undefined
    if (rawAppId) {
      const numericAppId = Number(rawAppId)
      if (!githubId(numericAppId))
        return emitError({ _tag: 'Configuration', message: 'PULLD_APP_ID must be a positive integer.' }, parsedDigest.value.json)
      appId = numericAppId
    }
    const appPrivateKey = env.PULLD_APP_PRIVATE_KEY?.trim() || undefined
    const token = env.PULLD_GITHUB_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || undefined
    const githubApiUrl = env.GITHUB_API_URL?.trim() || undefined

    const outcome = await runFleetDigest({
      repos: effectiveRepos,
      ...(digestRepo ? { digestRepo } : {}),
      dryRun: parsedDigest.value.dryRun,
      ...(token ? { token } : {}),
      ...(appId !== undefined ? { appId } : {}),
      ...(appPrivateKey ? { appPrivateKey } : {}),
      ...(githubApiUrl ? { githubApiUrl } : {}),
      fetch: fetchFn,
    })
    if (outcome._tag === 'Err')
      return emitError(outcome.error, parsedDigest.value.json)

    if (parsedDigest.value.json) {
      stdout(`${JSON.stringify(outcome.value)}\n`)
    }
    else if (outcome.value.action === 'dry_run') {
      stdout(`${outcome.value.body}\n`)
    }
    else {
      const ref = outcome.value.issueNumber !== undefined ? `#${outcome.value.issueNumber}` : 'issue'
      stdout(`Fleet digest ${outcome.value.action} (${ref}): ${outcome.value.needsYouPrs.length} PR(s) need attention, ${outcome.value.trackingIssues.length} tracking issue(s).\n`)
    }
    return 0
  }

  const parsed = parseCliArguments(args)
  if (parsed._tag === 'Err')
    return emitError(parsed.error, args.includes('--json'))

  const command = parsed.value

  switch (command._tag) {
    case 'Help':
      stdout(CLI_HELP_TEXT)
      return 0

    case 'Version': {
      const version = await readPackageVersion()
      stdout(command.json ? `${JSON.stringify({ version })}\n` : `pulld ${version}\n`)
      return 0
    }

    case 'Auth': {
      const drivers = createDefaultDrivers({ env })
      const statuses = await probeAllDrivers(drivers)
      if (command.json)
        stdout(`${JSON.stringify({ drivers: statuses })}\n`)
      else
        stdout(`${formatDriversTable(statuses)}\n`)
      return statuses.some(d => d.ready) ? 0 : 1
    }

    case 'Init': {
      const drivers = createDefaultDrivers({ env })
      const statuses = await probeAllDrivers(drivers)
      const profilePath = resolve(cwd, command.profilePath ?? resolveDefaultProfilePath(env))
      const workflowPath = resolve(cwd, command.workflowPath ?? join('.github', 'workflows', 'pulld.yml'))

      const written: string[] = []
      const skipped: string[] = []

      if (command.force || !existsSync(profilePath)) {
        await mkdir(dirname(profilePath), { recursive: true })
        await writeFile(profilePath, buildProfileTemplate(statuses), 'utf8')
        written.push(profilePath)
      }
      else {
        skipped.push(profilePath)
      }

      if (command.force || !existsSync(workflowPath)) {
        await mkdir(dirname(workflowPath), { recursive: true })
        await writeFile(workflowPath, buildWorkflowTemplate(), 'utf8')
        written.push(workflowPath)
      }
      else {
        skipped.push(workflowPath)
      }

      if (command.json) {
        stdout(`${JSON.stringify({ drivers: statuses, written, skipped })}\n`)
      }
      else {
        stdout(`${formatDriversTable(statuses)}\n\n`)
        for (const p of written)
          stdout(`Created ${p}\n`)
        for (const p of skipped)
          stdout(`Exists (use --force to overwrite): ${p}\n`)
      }
      return 0
    }

    case 'Start': {
      const relayRes = resolveRelayUrl(command.relayUrl, env)
      if (relayRes._tag === 'Err')
        return emitError(relayRes.error, command.json)

      const token = (command.token ?? env.PULLD_DAEMON_TOKEN ?? env.PULLD_BRIDGE_SECRET ?? '').trim()
      if (!token)
        return emitError({ _tag: 'Configuration', message: 'Daemon token is required (--token or PULLD_DAEMON_TOKEN).' }, command.json)

      const profilePath = command.profilePath ?? env.PULLD_PROFILE ?? resolveDefaultProfilePath(env)
      const profileRes = await loadDaemonProfile(profilePath)
      if (profileRes._tag === 'Err')
        return emitError(profileRes.error, command.json)

      const profile = command.concurrency !== undefined
        ? { ...profileRes.value, concurrency: command.concurrency }
        : profileRes.value

      const drivers = createDefaultDrivers({ env })
      const daemonId = command.daemonId ?? env.PULLD_DAEMON_ID
      const pool = command.pool ?? env.PULLD_POOL
      let bwrapAvailable = false
      try {
        execFileSync('bwrap', ['--unshare-pid', '--ro-bind', '/', '/', 'true'], { stdio: 'ignore', timeout: 2000 })
        bwrapAvailable = true
      }
      catch {
        // Already inside an outer bwrap sandbox or bubblewrap is unavailable.
      }

      stdout(`[pulld] Per-job bwrap isolation: ${bwrapAvailable ? 'enabled' : 'delegated (outer sandbox or unavailable)'}\n`)

      const daemon = startPulldDaemon({
        relayUrl: relayRes.value,
        token,
        ...(daemonId ? { daemonId } : {}),
        ...(pool ? { pool } : {}),
        profile,
        drivers,
        bwrapAvailable,
        fetch: fetchFn,
        onLog: (line) => {
          stdout(`${line}\n`)
        },
      })

      await new Promise<void>((resolveStop) => {
        let stopping = false
        const shutdown = (sig: string) => {
          if (stopping)
            return
          stopping = true
          stdout(`[pulld] Received ${sig}; draining ${daemon.activeJobIds().length} active job(s)...\n`)
          void daemon.stop(`Received ${sig}`).finally(() => {
            process.off('SIGINT', onSigInt)
            process.off('SIGTERM', onSigTerm)
            resolveStop()
          })
        }
        const onSigInt = () => shutdown('SIGINT')
        const onSigTerm = () => shutdown('SIGTERM')
        process.on('SIGINT', onSigInt)
        process.on('SIGTERM', onSigTerm)
      })
      return 0
    }

    case 'Ps': {
      const relayRes = resolveRelayUrl(command.relayUrl, env)
      if (relayRes._tag === 'Err')
        return emitError(relayRes.error, command.json)

      const token = (command.token ?? env.PULLD_CLIENT_TOKEN ?? env.PULLD_DAEMON_TOKEN ?? env.PULLD_BRIDGE_SECRET ?? '').trim()
      const response = await Promise.resolve().then(() => fetchFn(`${relayRes.value}/v1/ps`, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      })).then(ok, () => err<TaskFailure>({ _tag: 'Transient', message: 'Failed to reach relay /v1/ps.' }))
      if (response._tag === 'Err')
        return emitError(response.error, command.json)
      if (!response.value.ok)
        return emitError({ _tag: 'Permanent', message: `Relay /v1/ps returned HTTP ${response.value.status}.` }, command.json)

      const data = await response.value.json().then(ok, () => err<TaskFailure>({ _tag: 'Permanent', message: 'Relay /v1/ps returned invalid JSON.' }))
      if (data._tag === 'Err')
        return emitError(data.error, command.json)

      if (command.json) {
        stdout(`${JSON.stringify(data.value)}\n`)
        return 0
      }

      const body = isPlainObject(data.value) ? data.value : {}
      const daemons = Array.isArray(body.daemons) ? body.daemons as DaemonStatus[] : []
      const jobs = Array.isArray(body.jobs) ? body.jobs as JobSummary[] : []

      stdout(`DAEMONS (${daemons.length})\n`)
      if (daemons.length === 0) {
        stdout('  (none connected)\n')
      }
      else {
        for (const d of daemons) {
          const readyDrivers = (d.drivers ?? []).filter(dr => dr.ready).map(dr => dr.kind).join(',') || 'none'
          stdout(`  ${d.daemonId}  host=${d.hostname ?? '-'}  active=${d.activeJobs}/${d.maxConcurrency}  drivers=${readyDrivers}\n`)
        }
      }

      stdout(`\nJOBS (${jobs.length})\n`)
      if (jobs.length === 0) {
        stdout('  (none)\n')
      }
      else {
        for (const j of jobs) {
          stdout(`  ${j.id}  ${j.state.padEnd(9)}  ${j.repo}  ${j.trigger}  ${j.backend}  seq=${j.lastSeq}\n`)
        }
      }
      return 0
    }

    case 'Action': {
      const actionEnv: NodeJS.ProcessEnv = {
        ...env,
        ...(command.promptFile ? { INPUT_PROMPT_FILE: command.promptFile } : {}),
      }
      const outcome = await runActionFromEnv(actionEnv, {
        ...(command.relayUrl ? { relayUrl: command.relayUrl } : {}),
        ...(command.token ? { relayToken: command.token } : {}),
        ...(command.prompt ? { prompt: command.prompt } : {}),
        ...(command.agent ? { agent: command.agent } : {}),
        ...(command.model ? { model: command.model } : {}),
        ...(command.allowedOutputs ? { allowedOutputs: command.allowedOutputs } : {}),
        ...(command.verifyCommand ? { verifyCommand: command.verifyCommand } : {}),
        ...(command.maxVerifyRounds !== undefined ? { maxVerifyRounds: command.maxVerifyRounds } : {}),
        ...(command.trustTier ? { trustTier: command.trustTier } : {}),
        ...(command.waitForDaemonSec !== undefined ? { waitForDaemonSec: command.waitForDaemonSec } : {}),
        ...(command.skipSnapshot ? { skipSnapshot: true } : {}),
        ...(command.dryRun ? { dryRun: true } : {}),
        fetch: fetchFn,
        ...(deps.createWebSocket ? { createWebSocket: deps.createWebSocket } : {}),
        onLog: (line) => {
          if (!command.json)
            stdout(`${line}\n`)
        },
      })
      if (outcome._tag === 'Err')
        return emitError(outcome.error, command.json)
      if (command.json)
        stdout(`${JSON.stringify(outcome.value as unknown as JsonValue)}\n`)
      return outcome.value.shouldFail ? 1 : 0
    }

    case 'Submit': {
      const relayRes = resolveRelayUrl(command.relayUrl, env)
      if (relayRes._tag === 'Err')
        return emitError(relayRes.error, command.json)

      const parsedRepo = parseRepositoryName(command.repo)
      if (parsedRepo._tag === 'Err')
        return emitError(parsedRepo.error, command.json)

      let prompt = command.prompt ?? ''
      if (!prompt && command.promptFile) {
        const readRes = await readFile(resolve(cwd, command.promptFile), 'utf8').then(ok, () => err<TaskFailure>({
          _tag: 'Configuration',
          message: `Cannot read prompt file: ${command.promptFile}.`,
        }))
        if (readRes._tag === 'Err')
          return emitError(readRes.error, command.json)
        prompt = readRes.value
      }

      const allowedOutputs = clampAllowedOutputsForTrustTier(command.allowedOutputs, command.trustTier)
      if (allowedOutputs.length === 0)
        return emitError({ _tag: 'Configuration', message: 'No permitted outputs remain for this trust tier.' }, command.json)

      const jobId = `job-${randomUUID().replace(/-/g, '').slice(0, 16)}`
      const spec: JobSpec = {
        id: jobId,
        repo: {
          owner: parsedRepo.value.owner,
          name: parsedRepo.value.name,
          headSha: command.headSha ?? '0000000000000000000000000000000000000000',
          ...(command.baseRef ? { baseRef: command.baseRef } : {}),
          ...(command.prNumber !== undefined ? { prNumber: command.prNumber } : {}),
          ...(command.issueNumber !== undefined ? { issueNumber: command.issueNumber } : {}),
        },
        trigger: command.trigger,
        trustTier: command.trustTier,
        prompt,
        backend: command.agent,
        ...(command.model ? { model: command.model } : {}),
        allowedOutputs,
        limits: {
          timeoutSec: command.timeoutSec ?? 900,
        },
      }

      const token = (command.token ?? env.PULLD_CLIENT_TOKEN ?? env.PULLD_DAEMON_TOKEN ?? env.PULLD_BRIDGE_SECRET ?? '').trim()
      const response = await Promise.resolve().then(() => fetchFn(`${relayRes.value}/v1/jobs`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'accept': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(spec),
      })).then(ok, () => err<TaskFailure>({ _tag: 'Transient', message: 'Failed to submit job to relay.' }))
      if (response._tag === 'Err')
        return emitError(response.error, command.json)
      if (!response.value.ok)
        return emitError({ _tag: 'Permanent', message: `Relay POST /v1/jobs returned HTTP ${response.value.status}.` }, command.json)

      const responseData = await response.value.json().catch(() => null)
      const registeredId = isPlainObject(responseData) && typeof responseData.id === 'string'
        ? responseData.id
        : jobId

      if (!command.watch) {
        stdout(command.json ? `${JSON.stringify({ id: registeredId, job: spec })}\n` : `${registeredId}\n`)
        return 0
      }

      if (!command.json)
        stdout(`Submitted ${registeredId}; watching stream...\n`)

      const watched = await watchJobStream({
        relayUrl: relayRes.value,
        jobId: registeredId,
        afterSeq: 0,
        ...(token ? { token } : {}),
        json: command.json,
        stdout,
        ...(deps.createWebSocket ? { createWebSocket: deps.createWebSocket } : {}),
      })
      if (watched._tag === 'Err')
        return emitError(watched.error, command.json)
      return watched.value.status === 'failed' ? 1 : 0
    }

    case 'Watch': {
      const relayRes = resolveRelayUrl(command.relayUrl, env)
      if (relayRes._tag === 'Err')
        return emitError(relayRes.error, command.json)

      const token = (command.token ?? env.PULLD_DAEMON_TOKEN ?? env.PULLD_BRIDGE_SECRET ?? env.PULLD_CLIENT_TOKEN ?? '').trim()
      const watched = await watchJobStream({
        relayUrl: relayRes.value,
        jobId: command.jobId,
        afterSeq: command.afterSeq,
        ...(token ? { token } : {}),
        json: command.json,
        stdout,
        ...(deps.createWebSocket ? { createWebSocket: deps.createWebSocket } : {}),
      })
      if (watched._tag === 'Err')
        return emitError(watched.error, command.json)
      return watched.value.status === 'failed' ? 1 : 0
    }

    case 'Cancel': {
      const relayRes = resolveRelayUrl(command.relayUrl, env)
      if (relayRes._tag === 'Err')
        return emitError(relayRes.error, command.json)

      const token = (command.token ?? env.PULLD_CLIENT_TOKEN ?? env.PULLD_DAEMON_TOKEN ?? env.PULLD_BRIDGE_SECRET ?? '').trim()
      const response = await Promise.resolve().then(() => fetchFn(
        `${relayRes.value}/v1/jobs/${encodeURIComponent(command.jobId)}/cancel`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'accept': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ reason: command.reason }),
        },
      )).then(ok, () => err<TaskFailure>({ _tag: 'Transient', message: 'Failed to cancel job on relay.' }))
      if (response._tag === 'Err')
        return emitError(response.error, command.json)
      if (!response.value.ok)
        return emitError({ _tag: 'Permanent', message: `Relay cancel returned HTTP ${response.value.status}.` }, command.json)

      stdout(command.json ? `${JSON.stringify({ id: command.jobId, cancelled: true, reason: command.reason })}\n` : `Cancelled ${command.jobId}\n`)
      return 0
    }
  }
}

function safeRealpath(filePath: string): string {
  try {
    return realpathSync(filePath)
  }
  catch {
    return resolve(filePath)
  }
}

const isMainModule = process.argv[1] !== undefined
  && safeRealpath(process.argv[1]) === safeRealpath(fileURLToPath(import.meta.url))

if (isMainModule) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`${message}\n`)
    process.exitCode = 1
  })
}
