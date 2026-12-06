import type { GitHubAppAuth } from './github-auth.ts'
import type { PublisherIdentity } from './profile.ts'
import type {
  AgentBackend,
  ConcreteAgentBackend,
  JobEvent,
  JobSpec,
  JobTerminalStatus,
  JobTrigger,
  RelayToClientFrame,
  SafeOutputProposal,
  SafeOutputType,
  TrustTier,
} from './protocol.ts'
import type { PublishedOutput, SafeOutputsPublisher, TrustedStateAuthorOptions } from './publisher.ts'
import type { JsonObject, Result, TaskFailure, Usage } from './types.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  createGitHubAppAuth,
  githubHttpFailure,
  githubId,
  githubObject,
  githubTransportFailure,
  parseRepositoryName,
  readGitHubJson,
} from './github-auth.ts'
import {
  clampAllowedOutputsForTrustTier,
  isValidStateKey,
  MAX_VERIFY_OUTPUT_CHARS,
  normalizeStateKey,
  VALID_BACKENDS,
  VALID_SAFE_OUTPUTS,
  VALID_TRIGGERS,
  VALID_TRUST_TIERS,
} from './protocol.ts'
import {
  createSafeOutputsPublisher,
  formatStateMarker,
  isTrustedMaintainerAuthor,
  isTrustedStateAuthor,
  MAX_STATE_ISSUE_PAGES,
  parseGitHubLinkHeader,
  toSameOriginApiPath,
  validateProposalPolicy,
} from './publisher.ts'
import { truncateOutput } from './scrubber.ts'
import { buildStrippedSnapshot } from './snapshot.ts'
import { err, isJsonValue, isPlainObject, ok } from './types.ts'

const execFileAsync = promisify(execFile)

export interface ActionWebSocket {
  readonly readyState: number
  send: (data: string) => void
  close: (code?: number, reason?: string) => void
  addEventListener: (type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void) => void
  removeEventListener?: (type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void) => void
}

export interface VerifyRoundSummary {
  round: number
  passed: boolean
  outputTail: string
}

export interface VerifyExecutionInput {
  round: number
  proposal: Extract<SafeOutputProposal, { type: 'propose_patch' }>
  verifyCommand: string
  workspaceDir: string
  signal?: AbortSignal
}

export interface RunActionOptions {
  relayUrl: string
  repository: string
  headSha: string
  prompt: string
  trigger?: JobTrigger
  trustTier?: TrustTier
  agent?: AgentBackend
  model?: string
  allowedOutputs?: readonly SafeOutputType[]
  baseRef?: string
  prNumber?: number
  issueNumber?: number
  workspaceDir?: string
  skipSnapshot?: boolean
  contextJson?: JsonObject
  verifyCommand?: string
  maxVerifyRounds?: number
  timeoutSec?: number
  maxTurns?: number
  waitForDaemonSec?: number
  priority?: number
  stateKey?: string
  idempotencyKey?: string
  metadata?: JsonObject
  dryRun?: boolean
  protectedPaths?: readonly string[]
  privateDetails?: readonly string[]
  relayToken?: string
  oidcRequestUrl?: string
  oidcRequestToken?: string
  oidcAudience?: string
  githubToken?: string
  githubApiUrl?: string
  appAuth?: GitHubAppAuth
  identity?: PublisherIdentity
  publisher?: SafeOutputsPublisher
  summaryPath?: string
  maxReconnects?: number
  reconnectDelayMs?: number
  fetch?: typeof globalThis.fetch
  createWebSocket?: (url: string) => ActionWebSocket
  runVerify?: (input: VerifyExecutionInput) => Promise<{ passed: boolean, output: string }>
  onLog?: (line: string) => void
  signal?: AbortSignal
}

export interface ActionRunResult {
  jobId: string
  status: JobTerminalStatus | 'neutral'
  neutralReason?: 'daemon_offline'
  backend?: ConcreteAgentBackend
  model?: string
  message?: string
  usage?: Usage
  verifyRounds: VerifyRoundSummary[]
  proposals: SafeOutputProposal[]
  published: PublishedOutput[]
  shouldFail: boolean
}

export interface LoadStateIssueOptions {
  repository: string
  stateKey: string
  token?: string
  appAuth?: GitHubAppAuth
  identity?: PublisherIdentity
  appId?: number
  githubApiUrl?: string
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}

export interface StateIssueComment {
  id: number
  author: string
  authorAssociation: string
  createdAt: string
  body: string
}

export interface StateIssueContext {
  stateKey: string
  number: number
  title: string
  state: 'open'
  url: string
  updatedAt: string
  labels: string[]
  body: string
  comments: StateIssueComment[]
}

function toStateIssueJson(stateIssue: StateIssueContext): JsonObject {
  return {
    stateKey: stateIssue.stateKey,
    number: stateIssue.number,
    title: stateIssue.title,
    state: stateIssue.state,
    url: stateIssue.url,
    updatedAt: stateIssue.updatedAt,
    labels: [...stateIssue.labels],
    body: stateIssue.body,
    comments: stateIssue.comments.map(comment => ({
      id: comment.id,
      author: comment.author,
      authorAssociation: comment.authorAssociation,
      createdAt: comment.createdAt,
      body: comment.body,
    })),
  }
}

const MAX_STATE_ISSUE_BODY_CHARS = 12_000
const MAX_STATE_COMMENT_BODY_CHARS = 2_000
const MAX_STATE_COMMENTS = 20

export async function loadStateIssue(options: LoadStateIssueOptions): Promise<Result<StateIssueContext | null, TaskFailure>> {
  const parsedRepo = parseRepositoryName(options.repository)
  if (parsedRepo._tag === 'Err')
    return parsedRepo
  const stateKey = normalizeStateKey(options.stateKey)
  if (!isValidStateKey(stateKey))
    return err({ _tag: 'Configuration', message: `Invalid stateKey: "${options.stateKey}".` })

  let authToken: string | undefined
  if (options.appAuth) {
    const credential = await options.appAuth.token(options.repository, 'comment', options.signal)
    if (credential._tag === 'Err')
      return credential
    authToken = credential.value.token
  }
  else if (options.token && options.token.trim().length > 0) {
    authToken = options.token.trim()
  }
  if (!authToken)
    return ok(null)

  const fetchFn = options.fetch ?? globalThis.fetch
  const apiBase = (options.githubApiUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const repoPath = `/repos/${encodeURIComponent(parsedRepo.value.owner)}/${encodeURIComponent(parsedRepo.value.name)}`
  const trustAppId = options.appAuth?.appId ?? options.identity?.appId ?? options.appId
  const trustOptions: TrustedStateAuthorOptions = {
    ...(options.identity?.actorLogin ? { actorLogin: options.identity.actorLogin } : {}),
    ...(trustAppId !== undefined ? { appId: trustAppId } : {}),
  }

  const githubGet = async (path: string): Promise<Result<{ data: unknown, linkHeader: string | null }, TaskFailure>> => {
    const response = await Promise.resolve().then(() => fetchFn(`${apiBase}${path}`, {
      method: 'GET',
      headers: {
        'authorization': `Bearer ${authToken}`,
        'accept': 'application/vnd.github+json',
        'user-agent': 'pulld',
        'x-github-api-version': '2022-11-28',
      },
      signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      redirect: 'error',
    })).then(ok, () => err<TaskFailure>(githubTransportFailure(options.signal)))

    if (response._tag === 'Err')
      return response
    if (!response.value.ok) {
      const failure = githubHttpFailure(response.value, Date.now())
      await response.value.body?.cancel().catch(() => {
        // Response already failed with an HTTP status; cancel errors cannot change the failure.
      })
      return err(failure)
    }
    const linkHeader = response.value.headers.get('link')
    const json = await readGitHubJson(response.value, undefined, options.signal)
    if (json._tag === 'Err')
      return json
    return ok({ data: json.value, linkHeader })
  }

  const stateMarker = formatStateMarker(stateKey)
  let existing: Record<string, unknown> | undefined
  let nextPath: string | null = `${repoPath}/issues?state=open&per_page=100`
  for (let page = 1; page <= MAX_STATE_ISSUE_PAGES && nextPath; page++) {
    const listed = await githubGet(nextPath)
    if (listed._tag === 'Err')
      return listed

    if (Array.isArray(listed.value.data)) {
      existing = listed.value.data
        .map(githubObject)
        .find(item =>
          item !== null
          && !('pull_request' in item)
          && githubId(item.number)
          && typeof item.body === 'string'
          && item.body.includes(stateMarker)
          && isTrustedStateAuthor(item, trustOptions),
        ) ?? undefined
    }
    if (existing)
      break

    const links = parseGitHubLinkHeader(listed.value.linkHeader)
    nextPath = links.next ? toSameOriginApiPath(links.next, apiBase) : null
  }

  if (!existing || !githubId(existing.number))
    return ok(null)

  const extractTrustedComments = (rawData: unknown): StateIssueComment[] => {
    if (!Array.isArray(rawData))
      return []
    const parsed: StateIssueComment[] = []
    for (const rawComment of rawData) {
      const commentObj = githubObject(rawComment)
      // Only human maintainer comments (OWNER/MEMBER/COLLABORATOR) may steer trusted state runs;
      // bot comments (including untrusted fork-review outputs) are excluded to prevent cross-tier injection.
      if (!commentObj || !githubId(commentObj.id) || !isTrustedMaintainerAuthor(commentObj))
        continue
      const userObj = githubObject(commentObj.user)
      parsed.push({
        id: commentObj.id,
        author: typeof userObj?.login === 'string' ? userObj.login : 'unknown',
        authorAssociation: typeof commentObj.author_association === 'string' ? commentObj.author_association : 'NONE',
        createdAt: typeof commentObj.created_at === 'string' ? commentObj.created_at : '',
        body: typeof commentObj.body === 'string' ? truncateOutput(commentObj.body, MAX_STATE_COMMENT_BODY_CHARS) : '',
      })
    }
    return parsed
  }

  const commentsPage1 = await githubGet(`${repoPath}/issues/${existing.number}/comments?per_page=100`)
  if (commentsPage1._tag === 'Err')
    return commentsPage1

  let comments: StateIssueComment[]
  const commentLinks = parseGitHubLinkHeader(commentsPage1.value.linkHeader)
  const lastLinkPath = commentLinks.last ? toSameOriginApiPath(commentLinks.last, apiBase) : null
  const lastPageNumber = commentLinks.last
    ? (() => {
        try {
          return Number(new URL(commentLinks.last, apiBase).searchParams.get('page'))
        }
        catch {
          return Number.NaN
        }
      })()
    : Number.NaN

  if (lastLinkPath && Number.isSafeInteger(lastPageNumber) && lastPageNumber > 1) {
    const lastPageRes = await githubGet(lastLinkPath)
    if (lastPageRes._tag === 'Err')
      return lastPageRes
    const lastTrusted = extractTrustedComments(lastPageRes.value.data)
    if (lastTrusted.length >= MAX_STATE_COMMENTS) {
      comments = lastTrusted.slice(-MAX_STATE_COMMENTS)
    }
    else if (lastPageNumber === 2) {
      comments = [...extractTrustedComments(commentsPage1.value.data), ...lastTrusted].slice(-MAX_STATE_COMMENTS)
    }
    else {
      const prevPageRes = await githubGet(`${repoPath}/issues/${existing.number}/comments?per_page=100&page=${lastPageNumber - 1}`)
      if (prevPageRes._tag === 'Err')
        return prevPageRes
      comments = [...extractTrustedComments(prevPageRes.value.data), ...lastTrusted].slice(-MAX_STATE_COMMENTS)
    }
  }
  else {
    comments = extractTrustedComments(commentsPage1.value.data).slice(-MAX_STATE_COMMENTS)
  }

  const labels: string[] = []
  if (Array.isArray(existing.labels)) {
    for (const rawLabel of existing.labels) {
      if (typeof rawLabel === 'string' && rawLabel.trim().length > 0) {
        labels.push(rawLabel.trim())
      }
      else {
        const labelObj = githubObject(rawLabel)
        if (typeof labelObj?.name === 'string' && labelObj.name.trim().length > 0)
          labels.push(labelObj.name.trim())
      }
    }
  }

  return ok({
    stateKey,
    number: existing.number,
    title: typeof existing.title === 'string' ? existing.title : '',
    state: 'open',
    url: typeof existing.html_url === 'string' ? existing.html_url : '',
    updatedAt: typeof existing.updated_at === 'string' ? existing.updated_at : '',
    labels,
    body: truncateOutput(typeof existing.body === 'string' ? existing.body : '', MAX_STATE_ISSUE_BODY_CHARS),
    comments,
  })
}

function formatStatePromptInstructions(stateKey: string, stateIssue: StateIssueContext | null, canUpsert: boolean): string {
  if (stateIssue) {
    return [
      '## Persistent Issue State',
      `State key: \`${stateKey}\`.`,
      `An open tracking issue exists: #${stateIssue.number} (${stateIssue.title}).`,
      'Read `.pulld-context.json` (`stateIssue`) before acting, including any maintainer comments (`authorAssociation` of `OWNER`, `MEMBER`, or `COLLABORATOR`).',
      ...(canUpsert
        ? [`Use \`upsert_issue\` with \`stateKey: "${stateKey}"\` to update issue #${stateIssue.number} in place, or set \`state: "closed"\` when all findings are resolved.`]
        : []),
    ].join('\n')
  }
  return [
    '## Persistent Issue State',
    `State key: \`${stateKey}\`.`,
    'No open tracking issue exists yet for this state key.',
    ...(canUpsert
      ? [`Use \`upsert_issue\` with \`stateKey: "${stateKey}"\` only if actionable findings remain. If everything is clean, omit \`upsert_issue\` or emit \`state: "closed"\`.`]
      : []),
  ].join('\n')
}

export async function mintGitHubOidcToken(options: {
  requestUrl: string
  requestToken: string
  audience: string
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}): Promise<Result<string, TaskFailure>> {
  const fetchFn = options.fetch ?? globalThis.fetch
  let url: URL
  try {
    url = new URL(options.requestUrl)
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Invalid ACTIONS_ID_TOKEN_REQUEST_URL.' })
  }
  url.searchParams.set('audience', options.audience)

  const response = await Promise.resolve().then(() => fetchFn(url.toString(), {
    method: 'GET',
    headers: {
      authorization: `Bearer ${options.requestToken}`,
      accept: 'application/json',
    },
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  })).then(ok, () => err<TaskFailure>({
    _tag: 'Transient',
    message: 'Failed to contact GitHub Actions OIDC token endpoint.',
  }))
  if (response._tag === 'Err')
    return response
  if (!response.value.ok) {
    return err({
      _tag: 'Authorization',
      message: `GitHub Actions OIDC endpoint returned HTTP ${response.value.status}. Ensure id-token: write permission is granted.`,
    })
  }
  const body = await response.value.json().then(ok, () => err<TaskFailure>({
    _tag: 'Permanent',
    message: 'GitHub Actions OIDC endpoint returned invalid JSON.',
  }))
  if (body._tag === 'Err')
    return body
  if (!isPlainObject(body.value) || typeof body.value.value !== 'string' || body.value.value.trim().length === 0) {
    return err({
      _tag: 'Authorization',
      message: 'GitHub Actions OIDC response did not contain a token value.',
    })
  }
  return ok(body.value.value)
}

function toWebSocketBase(relayUrl: string): Result<string, TaskFailure> {
  let parsed: URL
  try {
    parsed = new URL(relayUrl)
  }
  catch {
    return err({ _tag: 'Configuration', message: `Invalid relayUrl: ${relayUrl}.` })
  }
  if (parsed.protocol === 'https:')
    parsed.protocol = 'wss:'
  else if (parsed.protocol === 'http:')
    parsed.protocol = 'ws:'
  else if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:')
    return err({ _tag: 'Configuration', message: `Unsupported relayUrl protocol: ${parsed.protocol}.` })
  return ok(parsed.toString().replace(/\/+$/, ''))
}

function relayOrigin(relayUrl: string): Result<string, TaskFailure> {
  try {
    return ok(new URL(relayUrl).origin)
  }
  catch {
    return err({ _tag: 'Configuration', message: `Invalid relayUrl: ${relayUrl}.` })
  }
}

async function runGitResetClean(workspaceDir: string): Promise<void> {
  await execFileAsync('git', ['reset', '--hard', 'HEAD'], { cwd: workspaceDir, maxBuffer: 1024 * 1024 }).catch(() => {
    // Best-effort reset before/after verify round.
  })
  await execFileAsync('git', ['clean', '-fd'], { cwd: workspaceDir, maxBuffer: 1024 * 1024 }).catch(() => {
    // Best-effort clean before/after verify round.
  })
}

const SAFE_VERIFY_ENV_EXACT = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'TMPDIR',
  'TMP',
  'TEMP',
  'CI',
  'NODE_ENV',
  'NODE_OPTIONS',
  'PNPM_HOME',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'GOPATH',
  'GOROOT',
  'VIRTUAL_ENV',
  'TZ',
])

const SAFE_VERIFY_ENV_PREFIXES = ['LC_', 'XDG_', 'COREPACK_']

/**
 * Returns a minimal sanitized environment for in-runner `verify` commands so
 * agent-edited test scripts cannot exfiltrate GITHUB_TOKEN, OIDC tokens, or app keys.
 */
export function buildVerifyEnv(sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const safe: Record<string, string> = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined)
      continue
    if (/TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|AUTH/i.test(key))
      continue
    if (SAFE_VERIFY_ENV_EXACT.has(key) || SAFE_VERIFY_ENV_PREFIXES.some(prefix => key.startsWith(prefix)))
      safe[key] = value
  }
  return safe
}

export function buildVerifyInvocation(
  verifyCommand: string,
  workspaceDir: string,
  useBwrap: boolean,
): { command: string, args: string[] } {
  if (!useBwrap) {
    return {
      command: 'bash',
      args: ['-lc', verifyCommand],
    }
  }
  const resolvedWorkspace = resolve(workspaceDir)
  // Mount --ro-bind / / before --proc /proc and --dev /dev so the new PID
  // namespace's /proc hides the parent node process's /proc/$PPID/environ, and
  // mount --tmpfs /tmp before --bind workspaceDir so workspaces under /tmp remain visible.
  return {
    command: 'bwrap',
    args: [
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--ro-bind',
      '/',
      '/',
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
      '--bind',
      resolvedWorkspace,
      resolvedWorkspace,
      '--chdir',
      resolvedWorkspace,
      '--',
      'bash',
      '-lc',
      verifyCommand,
    ],
  }
}

let verifyBwrapAvailableCache: boolean | undefined

async function probeVerifyBwrapAvailable(): Promise<boolean> {
  if (verifyBwrapAvailableCache !== undefined)
    return verifyBwrapAvailableCache
  verifyBwrapAvailableCache = await execFileAsync(
    'bwrap',
    ['--unshare-pid', '--ro-bind', '/', '/', 'true'],
    { timeout: 2000 },
  ).then(() => true, () => false)
  return verifyBwrapAvailableCache
}

async function defaultVerifyPatch(input: VerifyExecutionInput): Promise<{ passed: boolean, output: string }> {
  const tempDir = await mkdtemp(join(tmpdir(), 'pulld-verify-'))
  const patchPath = join(tempDir, `round-${input.round}.patch`)
  await runGitResetClean(input.workspaceDir)
  try {
    await writeFile(patchPath, input.proposal.diff, 'utf8')
    const applied = await execFileAsync('git', ['apply', patchPath], {
      cwd: input.workspaceDir,
      maxBuffer: 2 * 1024 * 1024,
    }).then(() => ok(undefined), (error: unknown) => {
      const detail = typeof error === 'object' && error !== null && 'stderr' in error
        ? String(error.stderr)
        : error instanceof Error
          ? error.message
          : String(error)
      return err(detail)
    })
    if (applied._tag === 'Err') {
      return {
        passed: false,
        output: `Failed to apply patch in verify round ${input.round}:\n${applied.error}`,
      }
    }

    const useBwrap = await probeVerifyBwrapAvailable()
    const invocation = buildVerifyInvocation(input.verifyCommand, input.workspaceDir, useBwrap)
    const verifyOutcome = await execFileAsync(invocation.command, invocation.args, {
      cwd: input.workspaceDir,
      env: buildVerifyEnv(process.env),
      maxBuffer: 4 * 1024 * 1024,
      ...(input.signal ? { signal: input.signal } : {}),
    }).then(
      ({ stdout, stderr }) => ({ passed: true, output: `${stdout}${stderr}`.trim() }),
      (error: unknown) => {
        const stdout = typeof error === 'object' && error !== null && 'stdout' in error ? String(error.stdout) : ''
        const stderr = typeof error === 'object' && error !== null && 'stderr' in error ? String(error.stderr) : ''
        const fallback = error instanceof Error ? error.message : String(error)
        const combined = `${stdout}${stderr}`.trim()
        return { passed: false, output: combined.length > 0 ? combined : fallback }
      },
    )
    return verifyOutcome
  }
  finally {
    await runGitResetClean(input.workspaceDir)
    await rm(tempDir, { recursive: true, force: true }).catch(() => {
      // Best-effort cleanup of temp verify patch directory.
    })
  }
}

function decodeWsMessageData(data: unknown): string | null {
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

function parseRelayClientFrame(raw: string): RelayToClientFrame | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    return null
  }
  if (!isPlainObject(parsed) || typeof parsed._tag !== 'string')
    return null
  switch (parsed._tag) {
    case 'RelayEvent':
    case 'RelayReplayDone':
    case 'RelayPong':
    case 'RelayError':
      return parsed as unknown as RelayToClientFrame
    default:
      return null
  }
}

export function formatActionSummaryMarkdown(result: ActionRunResult): string {
  const lines: string[] = [
    '## Pulld Run Summary',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Job ID | \`${result.jobId}\` |`,
    `| Status | **${result.status}**${result.neutralReason ? ` (${result.neutralReason})` : ''} |`,
  ]
  if (result.backend)
    lines.push(`| Backend | \`${result.backend}\`${result.model ? ` (\`${result.model}\`)` : ''} |`)
  if (result.verifyRounds.length > 0) {
    const passed = result.verifyRounds.filter(r => r.passed).length
    lines.push(`| Verify rounds | ${result.verifyRounds.length} (${passed} passed) |`)
  }
  if (result.usage) {
    const cost = result.usage.costUsd !== null ? ` ($${result.usage.costUsd.toFixed(4)})` : ''
    lines.push(`| Usage | ${result.usage.inputTokens} in / ${result.usage.outputTokens} out${cost} |`)
  }
  if (result.published.length > 0) {
    lines.push('', '### Published Outputs', '')
    for (const item of result.published) {
      switch (item.type) {
        case 'comment':
          lines.push(`- Comment #${item.id} (${item.updated ? 'updated' : 'created'})${item.url ? `: ${item.url}` : ''}`)
          break
        case 'post_review':
          lines.push(`- Review #${item.id}${item.url ? `: ${item.url}` : ''}`)
          break
        case 'set_labels':
          lines.push(`- Labels on #${item.number}: +${item.added.length} / -${item.removed.length}`)
          break
        case 'create_issue':
          lines.push(`- Issue #${item.number} (${item.created ? 'created' : 'existing'})${item.url ? `: ${item.url}` : ''}`)
          break
        case 'upsert_issue':
          if (item.number > 0)
            lines.push(`- State issue #${item.number} (\`${item.stateKey}\`, ${item.action})${item.url ? `: ${item.url}` : ''}`)
          else
            lines.push(`- State issue \`${item.stateKey}\` (${item.action})`)
          break
        case 'propose_patch':
          lines.push(`- Patch PR #${item.prNumber} on \`${item.branch}\` (${item.draft ? 'draft' : 'ready'})${item.url ? `: ${item.url}` : ''}`)
          break
      }
    }
  }
  if (result.message)
    lines.push('', result.message)
  lines.push('')
  return lines.join('\n')
}

async function writeSummaryIfConfigured(summaryPath: string | undefined, result: ActionRunResult): Promise<void> {
  if (!summaryPath || summaryPath.trim().length === 0)
    return
  await appendFile(summaryPath, formatActionSummaryMarkdown(result), 'utf8').catch(() => {
    // Summary file writes are informational and must not fail the action.
  })
}

const STRUCTURED_REVIEW_PROMPT_ADDENDUM = [
  '## Structured Review Output',
  'Emit one `post_review` proposal with a structured `findings` array (`[]` when clean) and keep `body` empty (`""`) or a single sentence under 160 chars.',
  'Each finding must include `summary`, `proof`, `fix`, `severity` (`"critical" | "high" | "medium" | "low"`), `confidence` (0 to 100), and when applicable `path`, `line`, `side`, `scope` (`"change" | "existing" | "unknown"`), and optional `suggestion`.',
  'Thresholds: `critical >= 75` or `high >= 80` blocks merge; `low` or `< 60` confidence is hidden as noise. Optional PR-level `worth` (0 to 5), `visionFit`, and `scopeFit` may be included when relevant; do not explain scores in prose.',
  'Write plain, direct prose with short lines, zero filler intros, and no em dashes or hyphens as dashes.',
].join('\n')

export async function runAction(options: RunActionOptions): Promise<Result<ActionRunResult, TaskFailure>> {
  const fetchFn = options.fetch ?? globalThis.fetch
  const log = options.onLog ?? ((line: string) => {
    process.stdout.write(`${line}\n`)
  })
  const parsedRepo = parseRepositoryName(options.repository)
  if (parsedRepo._tag === 'Err')
    return parsedRepo

  const relayBase = options.relayUrl.trim().replace(/\/+$/, '')
  const originResult = relayOrigin(relayBase)
  if (originResult._tag === 'Err')
    return originResult
  const wsBaseResult = toWebSocketBase(relayBase)
  if (wsBaseResult._tag === 'Err')
    return wsBaseResult

  // 1. Resolve relay auth token (GitHub Actions OIDC preferred, static token fallback).
  let relayAuthToken = options.relayToken?.trim() ?? ''
  if (!relayAuthToken && options.oidcRequestUrl && options.oidcRequestToken) {
    const audience = options.oidcAudience?.trim() || originResult.value
    const oidc = await mintGitHubOidcToken({
      requestUrl: options.oidcRequestUrl,
      requestToken: options.oidcRequestToken,
      audience,
      fetch: fetchFn,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (oidc._tag === 'Err')
      return oidc
    relayAuthToken = oidc.value
  }

  const relayHeaders: Record<string, string> = {
    ...(relayAuthToken ? { authorization: `Bearer ${relayAuthToken}` } : {}),
  }

  const trustTier: TrustTier = options.trustTier ?? 'trusted'
  const requestedOutputs = options.allowedOutputs && options.allowedOutputs.length > 0
    ? options.allowedOutputs
    : (['comment', 'post_review'] as const)
  const allowedOutputs = clampAllowedOutputsForTrustTier(requestedOutputs, trustTier)
  if (allowedOutputs.length === 0)
    return err({ _tag: 'Configuration', message: 'No permitted outputs remain for this trustTier.' })

  if (options.priority !== undefined && (!Number.isSafeInteger(options.priority) || options.priority < -1000 || options.priority > 1000))
    return err({ _tag: 'Configuration', message: 'priority must be an integer between -1000 and 1000.' })

  const rawStateKey = options.stateKey ? normalizeStateKey(options.stateKey) : ''
  const stateKey = rawStateKey && rawStateKey !== 'none' ? rawStateKey : undefined
  if (stateKey !== undefined && !isValidStateKey(stateKey))
    return err({ _tag: 'Configuration', message: `Invalid stateKey: "${options.stateKey ?? ''}".` })

  const derivedAppAuth = options.appAuth ?? (
    options.identity?.appId && options.identity?.privateKey
      ? createGitHubAppAuth({
          appId: options.identity.appId,
          privateKey: options.identity.privateKey,
          fetch: fetchFn,
          ...(options.githubApiUrl ? { apiUrl: options.githubApiUrl } : {}),
        })
      : undefined
  )

  const explicitTargetNumbers = [options.prNumber, options.issueNumber].filter((n): n is number => n !== undefined)
  const allowedTargetNumbers: readonly number[] | undefined = explicitTargetNumbers.length > 0
    ? [...new Set(explicitTargetNumbers)]
    : trustTier === 'untrusted'
      ? []
      : undefined

  let effectivePrompt = options.prompt
  let effectiveContextJson: JsonObject | undefined = options.contextJson
  if (stateKey) {
    const loadedState = await loadStateIssue({
      repository: options.repository,
      stateKey,
      ...(options.githubToken ? { token: options.githubToken } : {}),
      ...(derivedAppAuth ? { appAuth: derivedAppAuth } : {}),
      ...(options.identity ? { identity: options.identity } : {}),
      ...(options.githubApiUrl ? { githubApiUrl: options.githubApiUrl } : {}),
      fetch: fetchFn,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    let stateIssue: StateIssueContext | null = null
    if (loadedState._tag === 'Err') {
      log(`[pulld] system: Warning: failed to load state issue for "${stateKey}": ${loadedState.error.message} Proceeding without prior state.`)
    }
    else {
      stateIssue = loadedState.value
      if (stateIssue)
        log(`[pulld] system: Loaded open state issue #${stateIssue.number} for "${stateKey}" (${stateIssue.comments.length} comment(s)).`)
      else
        log(`[pulld] system: No open state issue found for "${stateKey}".`)
    }

    effectiveContextJson = {
      ...(options.contextJson ?? {}),
      stateIssue: stateIssue ? toStateIssueJson(stateIssue) : { stateKey, number: null },
    }
    effectivePrompt = `${options.prompt.trimEnd()}\n\n${formatStatePromptInstructions(stateKey, stateIssue, allowedOutputs.includes('upsert_issue'))}`
  }

  const trigger: JobTrigger = options.trigger ?? 'manual'
  if (trigger === 'pr_review' && allowedOutputs.includes('post_review') && !/\bfindings\b/i.test(effectivePrompt)) {
    effectivePrompt = `${effectivePrompt.trimEnd()}\n\n${STRUCTURED_REVIEW_PROMPT_ADDENDUM}`
  }

  const jobId = `job-${randomUUID().replace(/-/g, '').slice(0, 16)}`

  // 2. Build and upload stripped snapshot unless skipped.
  let snapshotUrl: string | undefined
  if (!options.skipSnapshot && options.workspaceDir) {
    const built = await buildStrippedSnapshot({
      workspaceDir: options.workspaceDir,
      ...(options.baseRef ? { baseRef: options.baseRef } : {}),
      ...(effectiveContextJson ? { contextJson: effectiveContextJson } : {}),
    })
    if (built._tag === 'Err')
      return built

    const snapshotId = `snap-${jobId}`
    const uploadEndpoint = `${relayBase}/v1/snapshots/${encodeURIComponent(snapshotId)}`
    const uploadRes = await Promise.resolve().then(() => fetchFn(uploadEndpoint, {
      method: 'PUT',
      headers: {
        ...relayHeaders,
        'content-type': 'application/gzip',
      },
      body: new Uint8Array(built.value.archive),
      ...(options.signal ? { signal: options.signal } : {}),
    })).then(ok, () => err<TaskFailure>({
      _tag: 'Transient',
      message: 'Failed to upload stripped snapshot to relay.',
    }))
    if (uploadRes._tag === 'Err')
      return uploadRes
    if (!uploadRes.value.ok) {
      return err({
        _tag: uploadRes.value.status >= 500 ? 'Transient' : uploadRes.value.status === 401 || uploadRes.value.status === 403 ? 'Authorization' : 'Permanent',
        message: `Relay snapshot upload failed with HTTP ${uploadRes.value.status}.`,
      })
    }
    const uploadJson = await uploadRes.value.json().catch(() => null)
    if (isPlainObject(uploadJson) && typeof uploadJson.snapshotUrl === 'string')
      snapshotUrl = uploadJson.snapshotUrl
    else if (isPlainObject(uploadJson) && typeof uploadJson.url === 'string')
      snapshotUrl = uploadJson.url
    else
      snapshotUrl = uploadEndpoint
    log(`[pulld] system: Uploaded stripped snapshot (${built.value.includedFiles} files, ${built.value.bytes} bytes, ${built.value.strippedFiles.length} stripped).`)
  }

  // 3. Register job via POST /v1/jobs.
  const jobSpec: JobSpec = {
    id: jobId,
    repo: {
      owner: parsedRepo.value.owner,
      name: parsedRepo.value.name,
      headSha: options.headSha,
      ...(options.baseRef ? { baseRef: options.baseRef } : {}),
      ...(options.prNumber !== undefined ? { prNumber: options.prNumber } : {}),
      ...(options.issueNumber !== undefined ? { issueNumber: options.issueNumber } : {}),
    },
    trigger,
    trustTier,
    prompt: effectivePrompt,
    ...(snapshotUrl ? { snapshotUrl } : {}),
    backend: options.agent ?? 'auto',
    ...(options.model ? { model: options.model } : {}),
    allowedOutputs,
    limits: {
      timeoutSec: options.timeoutSec ?? 900,
      ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
      ...(options.maxVerifyRounds !== undefined ? { maxVerifyRounds: options.maxVerifyRounds } : {}),
    },
    ...(options.priority !== undefined ? { priority: options.priority } : {}),
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.metadata ? { metadata: options.metadata } : {}),
  }

  const registerRes = await Promise.resolve().then(() => fetchFn(`${relayBase}/v1/jobs`, {
    method: 'POST',
    headers: {
      ...relayHeaders,
      'content-type': 'application/json',
    },
    body: JSON.stringify(jobSpec),
    ...(options.signal ? { signal: options.signal } : {}),
  })).then(ok, () => err<TaskFailure>({
    _tag: 'Transient',
    message: 'Failed to register job with relay.',
  }))
  if (registerRes._tag === 'Err')
    return registerRes

  if (registerRes.value.status === 503) {
    const neutral: ActionRunResult = {
      jobId,
      status: 'neutral',
      neutralReason: 'daemon_offline',
      message: 'No Pulld daemon is currently connected to the relay. Exiting neutrally.',
      verifyRounds: [],
      proposals: [],
      published: [],
      shouldFail: false,
    }
    log(`[pulld] system: ${neutral.message}`)
    await writeSummaryIfConfigured(options.summaryPath, neutral)
    return ok(neutral)
  }

  if (!registerRes.value.ok) {
    return err({
      _tag: registerRes.value.status >= 500 ? 'Transient' : registerRes.value.status === 401 || registerRes.value.status === 403 ? 'Authorization' : 'Permanent',
      message: `Relay job registration failed with HTTP ${registerRes.value.status}.`,
    })
  }

  const registerJson = await registerRes.value.json().catch(() => null)
  const effectiveJobId = isPlainObject(registerJson) && typeof registerJson.id === 'string'
    ? registerJson.id
    : isPlainObject(registerJson) && isPlainObject(registerJson.job) && typeof registerJson.job.id === 'string'
      ? registerJson.job.id
      : jobId

  // 4. Stream job events over WebSocket with afterSeq reconnect + warm in-runner verify loop.
  const createWs = options.createWebSocket ?? ((url: string) => new WebSocket(url) as unknown as ActionWebSocket)
  const waitForDaemonMs = Math.max(100, (options.waitForDaemonSec ?? 30) * 1000)
  const maxReconnects = options.maxReconnects ?? 5
  const reconnectDelayMs = options.reconnectDelayMs ?? 500
  const verifyCommand = options.verifyCommand?.trim() || undefined
  const verifyExecutor = options.runVerify ?? defaultVerifyPatch

  let lastSeq = 0
  let claimed = false
  let backend: ConcreteAgentBackend | undefined
  let model: string | undefined
  let terminalStatus: JobTerminalStatus | undefined
  let terminalMessage: string | undefined
  let terminalUsage: Usage | undefined
  let neutralOffline = false
  let activeSocket: ActionWebSocket | null = null

  const nonPatchProposals: SafeOutputProposal[] = []
  let latestPatchProposal: Extract<SafeOutputProposal, { type: 'propose_patch' }> | null = null
  let patchVerified = false
  const verifyRounds: VerifyRoundSummary[] = []

  const sendFrame = (frame: unknown): void => {
    if (activeSocket && activeSocket.readyState === 1)
      activeSocket.send(JSON.stringify(frame))
  }

  const handleEvent = async (event: JobEvent): Promise<void> => {
    switch (event.type) {
      case 'job.queued':
        log(`[pulld] system: Queued job ${event.jobId} for ${event.repo} (${event.trustTier}).`)
        break

      case 'job.claimed':
        claimed = true
        backend = event.backend
        model = event.model
        log(`[pulld] system: Claimed by daemon ${event.daemonId} using ${event.backend}${event.model ? ` (${event.model})` : ''}.`)
        break

      case 'agent.log':
        claimed = true
        log(`[pulld] ${event.stream}: ${event.summary}`)
        break

      case 'job.proposal': {
        claimed = true
        const proposal = event.proposal
        if (proposal.type === 'propose_patch') {
          if (verifyCommand) {
            const policy = validateProposalPolicy(proposal, {
              allowedOutputs,
              ...(options.protectedPaths ? { protectedPaths: options.protectedPaths } : {}),
            })
            if (policy._tag === 'Err') {
              const outputTail = truncateOutput(
                `Blocked by protected path policy: ${policy.error.message}`,
                MAX_VERIFY_OUTPUT_CHARS,
              )
              patchVerified = false
              latestPatchProposal = null
              verifyRounds.push({ round: event.round, passed: false, outputTail })
              log(`[pulld] system: Verify round ${event.round} blocked by policy: ${policy.error.message}`)
              sendFrame({
                _tag: 'ClientVerifyResult',
                jobId: effectiveJobId,
                round: event.round,
                passed: false,
                outputTail,
              })
              break
            }

            if (!options.workspaceDir) {
              const outputTail = truncateOutput(
                'Cannot run verify command without workspaceDir.',
                MAX_VERIFY_OUTPUT_CHARS,
              )
              patchVerified = false
              latestPatchProposal = null
              verifyRounds.push({ round: event.round, passed: false, outputTail })
              sendFrame({
                _tag: 'ClientVerifyResult',
                jobId: effectiveJobId,
                round: event.round,
                passed: false,
                outputTail,
              })
              break
            }

            log(`[pulld] system: Running verify round ${event.round}: ${verifyCommand}`)
            const outcome = await verifyExecutor({
              round: event.round,
              proposal,
              verifyCommand,
              workspaceDir: options.workspaceDir,
              ...(options.signal ? { signal: options.signal } : {}),
            })
            const outputTail = truncateOutput(outcome.output, MAX_VERIFY_OUTPUT_CHARS)
            verifyRounds.push({ round: event.round, passed: outcome.passed, outputTail })
            if (outcome.passed) {
              latestPatchProposal = proposal
              patchVerified = true
              log(`[pulld] system: Verify round ${event.round} passed.`)
            }
            else {
              latestPatchProposal = null
              patchVerified = false
              log(`[pulld] system: Verify round ${event.round} failed.`)
            }
            sendFrame({
              _tag: 'ClientVerifyResult',
              jobId: effectiveJobId,
              round: event.round,
              passed: outcome.passed,
              outputTail,
            })
          }
          else {
            const policy = validateProposalPolicy(proposal, {
              allowedOutputs,
              ...(options.protectedPaths ? { protectedPaths: options.protectedPaths } : {}),
            })
            if (policy._tag === 'Ok') {
              latestPatchProposal = proposal
              patchVerified = true
            }
            else {
              log(`[pulld] system: Ignoring policy-blocked patch proposal: ${policy.error.message}`)
            }
          }
        }
        else {
          nonPatchProposals.push(proposal)
        }
        break
      }

      case 'job.verify_result':
        claimed = true
        log(`[pulld] system: Verify round ${event.round} result recorded (${event.passed ? 'passed' : 'failed'}).`)
        break

      case 'job.completed':
        claimed = true
        terminalStatus = event.status
        terminalMessage = event.message
        terminalUsage = event.usage
        log(`[pulld] system: Job completed with status "${event.status}"${event.message ? `: ${event.message}` : ''}.`)
        break
    }
  }

  let eventQueue: Promise<void> = Promise.resolve()

  const streamResult = await new Promise<Result<void, TaskFailure>>((resolveStream) => {
    let finished = false
    let reconnects = 0
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined

    const finish = (result: Result<void, TaskFailure>) => {
      if (finished)
        return
      finished = true
      clearTimeout(daemonTimer)
      if (reconnectTimer)
        clearTimeout(reconnectTimer)
      options.signal?.removeEventListener('abort', onAbort)
      if (activeSocket) {
        const sock = activeSocket
        activeSocket = null
        try {
          sock.close(1000, 'done')
        }
        catch {
          // Socket may already be closed.
        }
      }
      resolveStream(result)
    }

    const onAbort = () => {
      sendFrame({ _tag: 'ClientCancel', jobId: effectiveJobId, reason: 'Action aborted by signal.' })
      finish(err({ _tag: 'Permanent', message: 'Pulld action was cancelled.' }))
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    const daemonTimer = setTimeout(() => {
      if (claimed || finished)
        return
      neutralOffline = true
      sendFrame({ _tag: 'ClientCancel', jobId: effectiveJobId, reason: 'No daemon claimed job within wait timeout.' })
      finish(ok(undefined))
    }, waitForDaemonMs)

    const connect = () => {
      if (finished)
        return
      const params = new URLSearchParams({
        jobId: effectiveJobId,
        afterSeq: String(lastSeq),
        cancelOnDisconnect: '1',
      })
      if (relayAuthToken)
        params.set('token', relayAuthToken)

      const wsUrl = `${wsBaseResult.value}/ws/client?${params.toString()}`
      const socket = createWs(wsUrl)
      activeSocket = socket

      socket.addEventListener('open', () => {
        if (finished || activeSocket !== socket)
          return
        sendFrame({
          _tag: 'ClientSubscribe',
          jobId: effectiveJobId,
          afterSeq: lastSeq,
          cancelOnDisconnect: true,
        })
      })

      socket.addEventListener('message', (msgEvent) => {
        if (finished)
          return
        const rawData = isPlainObject(msgEvent) ? msgEvent.data : (msgEvent as { data?: unknown })?.data
        const text = decodeWsMessageData(rawData)
        if (!text)
          return
        const frame = parseRelayClientFrame(text)
        if (!frame)
          return
        if (frame._tag === 'RelayEvent') {
          if (frame.event.seq <= lastSeq)
            return
          lastSeq = frame.event.seq
          const event = frame.event
          eventQueue = eventQueue.then(() => handleEvent(event)).then(() => {
            if (event.type === 'job.completed')
              finish(ok(undefined))
          })
        }
        else if (frame._tag === 'RelayReplayDone') {
          if (frame.lastSeq > lastSeq)
            lastSeq = frame.lastSeq
          if (frame.state === 'succeeded' || frame.state === 'failed' || frame.state === 'cancelled') {
            eventQueue = eventQueue.then(() => {
              if (!terminalStatus)
                terminalStatus = frame.state as JobTerminalStatus
              finish(ok(undefined))
            })
          }
        }
        else if (frame._tag === 'RelayError') {
          log(`[pulld] system: Relay error: ${frame.message}`)
        }
      })

      socket.addEventListener('error', () => {
        // Error is followed by close; reconnect is handled in close listener.
      })

      socket.addEventListener('close', () => {
        if (finished || activeSocket !== socket)
          return
        activeSocket = null
        if (terminalStatus) {
          eventQueue = eventQueue.then(() => finish(ok(undefined)))
          return
        }
        if (reconnects < maxReconnects) {
          reconnects++
          log(`[pulld] system: WebSocket disconnected at seq ${lastSeq}; reconnecting (${reconnects}/${maxReconnects})...`)
          reconnectTimer = setTimeout(connect, reconnectDelayMs)
        }
        else {
          finish(err({ _tag: 'Transient', message: 'Relay WebSocket disconnected before job completed.' }))
        }
      })
    }

    connect()
  })

  await eventQueue

  if (streamResult._tag === 'Err')
    return streamResult

  if (neutralOffline) {
    const neutral: ActionRunResult = {
      jobId: effectiveJobId,
      status: 'neutral',
      neutralReason: 'daemon_offline',
      message: `No Pulld daemon claimed job within ${options.waitForDaemonSec ?? 30}s. Exiting neutrally.`,
      verifyRounds,
      proposals: [],
      published: [],
      shouldFail: false,
    }
    log(`[pulld] system: ${neutral.message}`)
    await writeSummaryIfConfigured(options.summaryPath, neutral)
    return ok(neutral)
  }

  const finalProposals: SafeOutputProposal[] = [...nonPatchProposals]
  if (latestPatchProposal && patchVerified)
    finalProposals.push(latestPatchProposal)

  const finalStatus: JobTerminalStatus = terminalStatus ?? 'failed'
  const published: PublishedOutput[] = []

  if (finalStatus === 'succeeded' && !options.dryRun && finalProposals.length > 0) {
    const publisher = options.publisher ?? createSafeOutputsPublisher({
      repository: options.repository,
      allowedOutputs,
      ...(options.githubToken ? { token: options.githubToken } : {}),
      ...(derivedAppAuth ? { appAuth: derivedAppAuth } : {}),
      ...(options.identity ? { identity: options.identity } : {}),
      ...(options.protectedPaths ? { protectedPaths: options.protectedPaths } : {}),
      ...(options.privateDetails ? { privateDetails: options.privateDetails } : {}),
      ...(stateKey ? { allowedStateKey: stateKey } : {}),
      ...(allowedTargetNumbers !== undefined ? { allowedTargetNumbers } : {}),
      ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
      ...(options.baseRef ? { baseRef: options.baseRef } : {}),
      headSha: options.headSha,
      ...(backend ? { backend } : {}),
      ...(model ? { model } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      jobId: effectiveJobId,
      fetch: fetchFn,
      ...(options.githubApiUrl ? { apiUrl: options.githubApiUrl } : {}),
    })

    const publishRes = await publisher.publishAll(finalProposals, options.signal)
    if (publishRes._tag === 'Err')
      return publishRes
    published.push(...publishRes.value)
  }

  const result: ActionRunResult = {
    jobId: effectiveJobId,
    status: finalStatus,
    ...(backend ? { backend } : {}),
    ...(model ? { model } : {}),
    ...(terminalMessage ? { message: terminalMessage } : {}),
    ...(terminalUsage ? { usage: terminalUsage } : {}),
    verifyRounds,
    proposals: finalProposals,
    published,
    shouldFail: finalStatus === 'failed',
  }

  await writeSummaryIfConfigured(options.summaryPath, result)
  return ok(result)
}

function parseOutputsList(raw: string | undefined): Result<SafeOutputType[], TaskFailure> {
  if (!raw || raw.trim().length === 0)
    return ok(['comment', 'post_review'])
  const out: SafeOutputType[] = []
  for (const part of raw.split(',')) {
    const item = part.trim()
    if (!item)
      continue
    if (!VALID_SAFE_OUTPUTS.has(item as SafeOutputType))
      return err({ _tag: 'Configuration', message: `Unsupported allowed output: "${item}".` })
    if (!out.includes(item as SafeOutputType))
      out.push(item as SafeOutputType)
  }
  return out.length > 0
    ? ok(out)
    : err({ _tag: 'Configuration', message: 'allowed-outputs must include at least one SafeOutputType.' })
}

function inferTriggerFromEvent(eventName: string | undefined): JobTrigger {
  switch (eventName) {
    case 'pull_request':
    case 'pull_request_target':
      return 'pr_review'
    case 'issue_comment':
    case 'pull_request_review_comment':
      return 'issue_comment'
    case 'issues':
      return 'issue_opened'
    case 'workflow_run':
      return 'ci_failure'
    case 'schedule':
      return 'schedule'
    case 'release':
      return 'post_release'
    default:
      return 'manual'
  }
}

async function readEventMetadata(eventPath: string | undefined): Promise<{
  prNumber?: number
  issueNumber?: number
  headSha?: string
  baseRef?: string
  isFork?: boolean
  prTitle?: string
  prBody?: string
  issueTitle?: string
  issueBody?: string
  commentBody?: string
}> {
  if (!eventPath)
    return {}
  const raw = await readFile(eventPath, 'utf8').catch(() => '')
  if (!raw)
    return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    return {}
  }
  if (!isPlainObject(parsed))
    return {}

  const pr = isPlainObject(parsed.pull_request) ? parsed.pull_request : null
  const issue = isPlainObject(parsed.issue) ? parsed.issue : null
  const comment = isPlainObject(parsed.comment) ? parsed.comment : null
  const repo = isPlainObject(parsed.repository) ? parsed.repository : null
  const prHead = pr && isPlainObject(pr.head) ? pr.head : null
  const prBase = pr && isPlainObject(pr.base) ? pr.base : null
  const prHeadRepo = prHead && isPlainObject(prHead.repo) ? prHead.repo : null

  const prNumber = typeof pr?.number === 'number'
    ? pr.number
    : typeof issue?.number === 'number' && isPlainObject(issue.pull_request)
      ? issue.number
      : undefined
  const issueNumber = typeof issue?.number === 'number' && !isPlainObject(issue.pull_request)
    ? issue.number
    : undefined
  const headSha = typeof prHead?.sha === 'string' ? prHead.sha : undefined
  const baseRef = typeof prBase?.ref === 'string' ? prBase.ref : undefined
  const repoFull = typeof repo?.full_name === 'string' ? repo.full_name.toLowerCase() : undefined
  const headRepoFull = typeof prHeadRepo?.full_name === 'string' ? prHeadRepo.full_name.toLowerCase() : undefined
  const isFork = repoFull !== undefined && headRepoFull !== undefined && repoFull !== headRepoFull
  const prTitle = typeof pr?.title === 'string' ? pr.title : undefined
  const prBody = typeof pr?.body === 'string' ? pr.body.slice(0, 16_000) : undefined
  const issueTitle = typeof issue?.title === 'string' ? issue.title : undefined
  const issueBody = typeof issue?.body === 'string' ? issue.body.slice(0, 16_000) : undefined
  const commentBody = typeof comment?.body === 'string' ? comment.body.slice(0, 16_000) : undefined

  return {
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    ...(headSha ? { headSha } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(isFork ? { isFork } : {}),
    ...(prTitle ? { prTitle } : {}),
    ...(prBody ? { prBody } : {}),
    ...(issueTitle ? { issueTitle } : {}),
    ...(issueBody ? { issueBody } : {}),
    ...(commentBody ? { commentBody } : {}),
  }
}

async function buildPullRequestDiffContext(workspaceDir: string, baseRef: string | undefined): Promise<{ diffStat?: string, diff?: string }> {
  if (!baseRef || !/^[\w./-]{1,256}$/.test(baseRef) || baseRef.startsWith('-') || baseRef.includes('..'))
    return {}
  const candidates = baseRef.includes('/') ? [baseRef] : [`origin/${baseRef}`, baseRef]
  for (const candidate of candidates) {
    const stat = await execFileAsync('git', ['diff', '--stat', `${candidate}...HEAD`], {
      cwd: workspaceDir,
      encoding: 'utf8',
      maxBuffer: 2 * 1024 * 1024,
    }).then(r => r.stdout, () => null)
    if (stat && stat.trim().length > 0) {
      const diff = await execFileAsync('git', ['diff', '--no-color', `${candidate}...HEAD`, '--', '.', ':!dist/action.mjs'], {
        cwd: workspaceDir,
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      }).then(r => r.stdout.slice(0, 120_000), () => undefined)
      return {
        diffStat: stat.slice(0, 16_000),
        ...(diff ? { diff } : {}),
      }
    }
  }
  return {}
}

export async function runActionFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<RunActionOptions> = {},
): Promise<Result<ActionRunResult, TaskFailure>> {
  const relayUrl = overrides.relayUrl ?? env.INPUT_RELAY_URL ?? env.PULLD_RELAY_URL ?? ''
  if (!relayUrl.trim())
    return err({ _tag: 'Configuration', message: 'relay-url (INPUT_RELAY_URL or PULLD_RELAY_URL) is required.' })

  const repository = overrides.repository ?? env.INPUT_REPOSITORY ?? env.GITHUB_REPOSITORY ?? ''
  if (!repository.trim())
    return err({ _tag: 'Configuration', message: 'GITHUB_REPOSITORY is required.' })

  const eventMeta = await readEventMetadata(env.GITHUB_EVENT_PATH)
  const headSha = overrides.headSha ?? eventMeta.headSha ?? env.GITHUB_SHA ?? ''
  if (!headSha.trim())
    return err({ _tag: 'Configuration', message: 'GITHUB_SHA is required.' })

  let prompt = overrides.prompt ?? env.INPUT_PROMPT ?? ''
  const promptFile = env.INPUT_PROMPT_FILE?.trim()
  if (!prompt.trim() && promptFile) {
    const workspaceBase = overrides.workspaceDir ?? env.GITHUB_WORKSPACE ?? process.cwd()
    const fileRes = await readFile(resolve(workspaceBase, promptFile), 'utf8').then(ok, () => err<TaskFailure>({
      _tag: 'Configuration',
      message: `Cannot read prompt-file: ${promptFile}.`,
    }))
    if (fileRes._tag === 'Err')
      return fileRes
    prompt = fileRes.value
  }
  if (!prompt.trim())
    return err({ _tag: 'Configuration', message: 'prompt or prompt-file is required.' })

  const rawAgent = overrides.agent ?? (env.INPUT_AGENT?.trim() || 'auto')
  if (!VALID_BACKENDS.has(rawAgent as AgentBackend))
    return err({ _tag: 'Configuration', message: `Unsupported agent backend: "${rawAgent}".` })

  const rawTrustTier = overrides.trustTier ?? (env.INPUT_TRUST_TIER?.trim() || (eventMeta.isFork ? 'untrusted' : 'trusted'))
  if (!VALID_TRUST_TIERS.has(rawTrustTier as TrustTier))
    return err({ _tag: 'Configuration', message: `trust-tier must be trusted or untrusted, got "${rawTrustTier}".` })
  // Fork PRs are always clamped to untrusted regardless of workflow input.
  const trustTier: TrustTier = eventMeta.isFork ? 'untrusted' : (rawTrustTier as TrustTier)

  const parsedOutputs = overrides.allowedOutputs
    ? ok([...overrides.allowedOutputs])
    : parseOutputsList(env.INPUT_ALLOWED_OUTPUTS)
  if (parsedOutputs._tag === 'Err')
    return parsedOutputs

  const parseOptionalInt = (raw: string | undefined): number | undefined => {
    if (!raw || raw.trim().length === 0)
      return undefined
    const n = Number(raw)
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined
  }

  let identity = overrides.identity
  let appAuth = overrides.appAuth
  const appId = parseOptionalInt(env.INPUT_APP_ID)
  const appPrivateKey = env.INPUT_APP_PRIVATE_KEY?.trim()
  if (!identity && (env.INPUT_BOT_NAME || env.INPUT_BOT_EMAIL || env.INPUT_DISCLOSURE || appId)) {
    identity = {
      ...(env.INPUT_BOT_NAME?.trim() ? { actorLogin: env.INPUT_BOT_NAME.trim(), gitName: env.INPUT_BOT_NAME.trim() } : {}),
      ...(env.INPUT_BOT_EMAIL?.trim() ? { gitEmail: env.INPUT_BOT_EMAIL.trim() } : {}),
      ...(env.INPUT_DISCLOSURE?.trim() ? { disclosure: env.INPUT_DISCLOSURE.trim() } : {}),
      ...(appId ? { appId } : {}),
      ...(appPrivateKey ? { privateKey: appPrivateKey } : {}),
    }
  }
  if (!appAuth && appId && appPrivateKey) {
    appAuth = createGitHubAppAuth({
      appId,
      privateKey: appPrivateKey,
      ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
      ...(overrides.githubApiUrl ? { apiUrl: overrides.githubApiUrl } : {}),
    })
  }

  const baseRef = overrides.baseRef ?? env.GITHUB_BASE_REF ?? eventMeta.baseRef
  const workspaceDir = overrides.workspaceDir ?? env.GITHUB_WORKSPACE ?? process.cwd()
  const skipSnapshot = overrides.skipSnapshot ?? (env.INPUT_SKIP_SNAPSHOT === 'true')
  const verifyCommand = overrides.verifyCommand ?? (env.INPUT_VERIFY?.trim() || undefined)
  const maxVerifyRounds = overrides.maxVerifyRounds ?? parseOptionalInt(env.INPUT_MAX_VERIFY_ROUNDS) ?? 2
  const waitForDaemonSec = overrides.waitForDaemonSec ?? parseOptionalInt(env.INPUT_WAIT_FOR_DAEMON_SEC ?? env.INPUT_WAIT_FOR_DAEMON) ?? 30
  const timeoutSec = overrides.timeoutSec ?? parseOptionalInt(env.INPUT_TIMEOUT_SEC) ?? 900
  const dryRun = overrides.dryRun ?? (env.INPUT_DRY_RUN === 'true')
  const model = overrides.model ?? (env.INPUT_MODEL?.trim() || undefined)
  const oidcAudience = overrides.oidcAudience ?? (env.INPUT_OIDC_AUDIENCE?.trim() || undefined)
  const relayToken = overrides.relayToken ?? (env.PULLD_CLIENT_TOKEN?.trim() || undefined)
  const githubToken = overrides.githubToken ?? (env.INPUT_GITHUB_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || undefined)
  const summaryPath = overrides.summaryPath ?? (env.GITHUB_STEP_SUMMARY?.trim() || undefined)
  const prNumber = overrides.prNumber ?? eventMeta.prNumber
  const issueNumber = overrides.issueNumber ?? eventMeta.issueNumber

  let priority = overrides.priority
  const rawPriority = env.INPUT_PRIORITY?.trim()
  if (priority === undefined && rawPriority) {
    if (!/^[+-]?\d+$/.test(rawPriority))
      return err({ _tag: 'Configuration', message: 'priority must be an integer between -1000 and 1000.' })
    const parsedPriority = Number(rawPriority)
    if (!Number.isSafeInteger(parsedPriority) || parsedPriority < -1000 || parsedPriority > 1000)
      return err({ _tag: 'Configuration', message: 'priority must be an integer between -1000 and 1000.' })
    priority = parsedPriority === 0 ? 0 : parsedPriority
  }

  const rawStateKey = overrides.stateKey !== undefined ? overrides.stateKey : env.INPUT_STATE_KEY
  const normalizedStateKey = rawStateKey ? normalizeStateKey(rawStateKey) : ''
  const stateKey = normalizedStateKey && normalizedStateKey !== 'none' ? normalizedStateKey : undefined
  if (stateKey !== undefined && !isValidStateKey(stateKey))
    return err({ _tag: 'Configuration', message: `Invalid state-key: "${rawStateKey ?? ''}".` })

  let metadata = overrides.metadata
  const rawMetadataJson = env.INPUT_METADATA_JSON?.trim()
  if (metadata === undefined && rawMetadataJson) {
    let parsedMetadata: unknown
    try {
      parsedMetadata = JSON.parse(rawMetadataJson)
    }
    catch {
      return err({ _tag: 'Configuration', message: 'metadata-json must be valid JSON.' })
    }
    if (!isPlainObject(parsedMetadata) || !isJsonValue(parsedMetadata))
      return err({ _tag: 'Configuration', message: 'metadata-json must be a JSON object.' })
    metadata = parsedMetadata as JsonObject
  }

  let trigger: JobTrigger
  if (overrides.trigger !== undefined) {
    trigger = overrides.trigger
  }
  else {
    const rawTrigger = env.INPUT_TRIGGER?.trim()
    if (rawTrigger) {
      if (!VALID_TRIGGERS.has(rawTrigger as JobTrigger))
        return err({ _tag: 'Configuration', message: `Unsupported trigger: "${rawTrigger}".` })
      trigger = rawTrigger as JobTrigger
    }
    else {
      trigger = inferTriggerFromEvent(env.GITHUB_EVENT_NAME)
    }
  }

  let fileContextJson: JsonObject | undefined
  const rawContextFile = env.INPUT_CONTEXT_FILE?.trim()
  if (rawContextFile) {
    const fileRes = await readFile(resolve(workspaceDir, rawContextFile), 'utf8').then(ok, () => err<TaskFailure>({
      _tag: 'Configuration',
      message: `Cannot read context-file: ${rawContextFile}.`,
    }))
    if (fileRes._tag === 'Err')
      return fileRes
    let parsedContext: unknown
    try {
      parsedContext = JSON.parse(fileRes.value)
    }
    catch {
      return err({ _tag: 'Configuration', message: 'context-file must contain valid JSON.' })
    }
    if (!isPlainObject(parsedContext) || !isJsonValue(parsedContext))
      return err({ _tag: 'Configuration', message: 'context-file must contain a JSON object.' })
    fileContextJson = parsedContext as JsonObject
  }

  const smokeOutput = env.INPUT_SMOKE_OUTPUT?.trim()

  const prDiffContext = !skipSnapshot && prNumber !== undefined
    ? await buildPullRequestDiffContext(workspaceDir, baseRef)
    : {}
  const eventContextJson: JsonObject = {
    ...(env.GITHUB_EVENT_NAME ? { eventName: env.GITHUB_EVENT_NAME } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    ...(eventMeta.prTitle ? { prTitle: eventMeta.prTitle } : {}),
    ...(eventMeta.prBody ? { prBody: eventMeta.prBody } : {}),
    ...(eventMeta.issueTitle ? { issueTitle: eventMeta.issueTitle } : {}),
    ...(eventMeta.issueBody ? { issueBody: eventMeta.issueBody } : {}),
    ...(eventMeta.commentBody ? { commentBody: eventMeta.commentBody } : {}),
    ...(prDiffContext.diffStat ? { diffStat: prDiffContext.diffStat } : {}),
    ...(prDiffContext.diff ? { diff: prDiffContext.diff } : {}),
    ...(fileContextJson ?? {}),
    ...(smokeOutput ? { smokeOutput: smokeOutput.slice(0, MAX_VERIFY_OUTPUT_CHARS) } : {}),
  }
  const mergedContextJson = overrides.contextJson
    ?? (Object.keys(eventContextJson).length > 0 ? eventContextJson : undefined)

  return runAction({
    ...overrides,
    relayUrl,
    repository,
    headSha,
    prompt,
    trigger,
    trustTier,
    agent: rawAgent as AgentBackend,
    allowedOutputs: parsedOutputs.value,
    workspaceDir,
    skipSnapshot,
    maxVerifyRounds,
    waitForDaemonSec,
    timeoutSec,
    dryRun,
    ...(baseRef ? { baseRef } : {}),
    ...(model ? { model } : {}),
    ...(verifyCommand ? { verifyCommand } : {}),
    ...(oidcAudience ? { oidcAudience } : {}),
    ...(relayToken ? { relayToken } : {}),
    ...(env.ACTIONS_ID_TOKEN_REQUEST_URL ? { oidcRequestUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL } : {}),
    ...(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ? { oidcRequestToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN } : {}),
    ...(githubToken ? { githubToken } : {}),
    ...(appAuth ? { appAuth } : {}),
    ...(identity ? { identity } : {}),
    ...(summaryPath ? { summaryPath } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(stateKey !== undefined ? { stateKey } : {}),
    ...(mergedContextJson ? { contextJson: mergedContextJson } : {}),
    ...(metadata ? { metadata } : {}),
  })
}
