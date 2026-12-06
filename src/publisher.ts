import type { GitHubAccess, GitHubAppAuth } from './github-auth.ts'
import type { MergeRiskPolicy, PullRequestFile } from './presets/merge-risk.ts'
import type { ReviewPolicy } from './presets/policy.ts'
import type { PublisherIdentity } from './profile.ts'
import type { SafeOutputProposal, SafeOutputType } from './protocol.ts'
import type { ReviewRiskFlag, ReviewScoreBreakdown } from './review-format.ts'
import type { Result, TaskFailure } from './types.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { classifyFindingScope, parseAddedDiffLines } from './finding-scope.ts'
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
import { evaluateIssueScore, isBlockingFinding } from './presets/scoring.ts'
import { isProtectedPath } from './profile.ts'
import { isValidStateKey, normalizeStateKey } from './protocol.ts'
import {
  cleanFindingSummary,
  extractBlockingSummaries,
  extractFindingFingerprints,
  findingFingerprint,
  formatFindingMarker,
  formatOverviewMarker,
  formatReviewFooter,
  formatTriageMarker,
  isListedFollowUpFinding,
  renderCanonicalReviewComment,
  renderInlineFindingComment,
  renderIssueTriageComment,
  renderLegacyReviewComment,
  renderResolvedThreadBody,
} from './review-format.ts'
import { scrubProposal } from './scrubber.ts'
import { err, ok } from './types.ts'

export * from './review-format.ts'

const execFileAsync = promisify(execFile)

export interface SafePublisherOptions {
  repository: string
  allowedOutputs: readonly SafeOutputType[]
  token?: string
  appAuth?: GitHubAppAuth
  identity?: PublisherIdentity
  protectedPaths?: readonly string[]
  privateDetails?: readonly string[]
  /** Required when publishing `upsert_issue`: binds the job to one normalized stateKey. */
  allowedStateKey?: string
  /** Optional target PR/issue numbers permitted for comment, post_review, reply_review_comment, set_labels, enable_auto_merge, triage_issue, and update_pr proposals. */
  allowedTargetNumbers?: readonly number[]
  workspaceDir?: string
  baseRef?: string
  headSha?: string
  backend?: string
  model?: string
  /** Optional HTTPS GitHub Actions run URL linked in review comment footers. */
  runUrl?: string
  /** Optional HTTPS AI policy URL linked in comment footers. */
  policyUrl?: string
  /** Allowed GitHub author logins for `update_pr` PR conformance edits (required when publishing `update_pr`). */
  allowedPrConformanceAuthors?: readonly string[]
  idempotencyKey?: string
  jobId?: string
  /** Whether post_review is allowed to emit event: 'APPROVE' (default false; clamped to COMMENT). */
  allowApprove?: boolean
  /** Whether post_review posts inline review threads for non-blocking follow-up findings (default false; blocking only). */
  inlineFollowUps?: boolean
  /** Whether propose_patch with targetPrNumber may push verified commits directly to a same-repo PR head branch (default false). */
  allowPushToPrBranch?: boolean
  /** Optional unified diff text used to deterministically classify finding.scope on post_review. */
  diffText?: string
  /** Optional dismissed finding fingerprints suppressed from canonical review comments and inline threads. */
  dismissedFingerprints?: ReadonlySet<string>
  /** Whether structured PR overview comments render 1-click follow-up action checkboxes (default true). */
  showControls?: boolean
  /** Optional accepted `@pulld` commands rendered in the review comment footer. */
  commands?: readonly string[]
  /** Optional risk flag displayed in canonical PR overview headlines when zero blocking findings exist. */
  riskFlag?: ReviewRiskFlag
  /** Optional score breakdown rendered in a collapsed `<details>` block above the review comment footer. */
  scoreBreakdown?: ReviewScoreBreakdown
  /** True when auto-merge is enabled for this pull request review. */
  autoMergeEnabled?: boolean
  /** Optional merge risk policy enforced on direct `enable_auto_merge` publication. */
  mergeRiskPolicy?: MergeRiskPolicy
  /** Optional review policy used for deterministic `triage_issue` outcome clamping and label syncing. */
  reviewPolicy?: ReviewPolicy
  fetch?: typeof globalThis.fetch
  graphql?: (query: string, variables?: Record<string, unknown>, signal?: AbortSignal) => Promise<Result<unknown, TaskFailure>>
  apiUrl?: string
  runGit?: (args: string[], cwd: string) => Promise<Result<string, TaskFailure>>
}

export type PublishedOutput
  = | { type: 'comment', id: number, url?: string, updated: boolean }
    | { type: 'post_review', id: number, url?: string, reviewId?: number, updated?: boolean, resolvedThreads?: number }
    | { type: 'reply_review_comment', id: number, prNumber: number, commentId: number, url?: string }
    | { type: 'set_labels', number: number, added: string[], removed: string[] }
    | { type: 'create_issue', number: number, url?: string, created: boolean }
    | { type: 'upsert_issue', number: number, stateKey: string, url?: string, action: 'created' | 'updated' | 'closed' | 'noop' }
    | { type: 'propose_patch', branch: string, prNumber: number, url?: string, created: boolean, draft: boolean, pushedToPrBranch?: boolean }
    | { type: 'enable_auto_merge', prNumber: number, mergeMethod: 'SQUASH' | 'MERGE' | 'REBASE', enabled: boolean }
    | { type: 'triage_issue', issueNumber: number, commentId: number, url?: string, updated: boolean, labels: string[] }
    | { type: 'update_pr', prNumber: number, url?: string, updated: boolean }

export interface SafeOutputsPublisher {
  publish: (proposal: SafeOutputProposal, signal?: AbortSignal) => Promise<Result<PublishedOutput, TaskFailure>>
  publishAll: (proposals: readonly SafeOutputProposal[], signal?: AbortSignal) => Promise<Result<PublishedOutput[], TaskFailure>>
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"'))
    return trimmed

  const inner = trimmed.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (ch === '\\' && i + 1 < inner.length) {
      const oct = inner.slice(i + 1, i + 4)
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(Number.parseInt(oct, 8) & 0xFF)
        i += 3
        continue
      }
      const next = inner[i + 1]!
      switch (next) {
        case 'a':
          bytes.push(0x07)
          i++
          continue
        case 'b':
          bytes.push(0x08)
          i++
          continue
        case 'f':
          bytes.push(0x0C)
          i++
          continue
        case 'n':
          bytes.push(0x0A)
          i++
          continue
        case 'r':
          bytes.push(0x0D)
          i++
          continue
        case 't':
          bytes.push(0x09)
          i++
          continue
        case 'v':
          bytes.push(0x0B)
          i++
          continue
        case '\\':
          bytes.push(0x5C)
          i++
          continue
        case '"':
          bytes.push(0x22)
          i++
          continue
        case '\'':
          bytes.push(0x27)
          i++
          continue
        default: {
          for (const b of Buffer.from(next, 'utf8'))
            bytes.push(b)
          i++
          continue
        }
      }
    }
    const code = inner.codePointAt(i)!
    const charStr = code > 0xFFFF ? inner.slice(i, i + 2) : ch
    if (code > 0xFFFF)
      i++
    for (const b of Buffer.from(charStr, 'utf8'))
      bytes.push(b)
  }
  return Buffer.from(bytes).toString('utf8')
}

function extractDiffCandidatePaths(rawPath: string, prefixes: readonly string[], allowP1Strip = true): string[] {
  const unquoted = unquoteGitPath(rawPath)
  if (unquoted.length === 0 || unquoted === '/dev/null')
    return []
  const candidates: string[] = []
  let matchedExplicit = false
  for (const prefix of prefixes) {
    if (unquoted.startsWith(prefix)) {
      candidates.push(unquoted.slice(prefix.length))
      matchedExplicit = true
      break
    }
  }
  if (!matchedExplicit) {
    candidates.push(unquoted)
    // `git apply` defaults to `-p1` on diff/---/+++ headers, stripping ANY first path component (e.g. `z/.pulld.yaml` -> `.pulld.yaml`).
    if (allowP1Strip) {
      const slashIdx = unquoted.indexOf('/')
      if (slashIdx > 0 && slashIdx < unquoted.length - 1) {
        const p1Stripped = unquoted.slice(slashIdx + 1)
        if (!candidates.includes(p1Stripped))
          candidates.push(p1Stripped)
      }
    }
  }
  return candidates
}

function splitDiffGitPaths(rest: string): [string, string] | null {
  const tokens: string[] = []
  let i = 0
  while (i < rest.length && tokens.length < 2) {
    while (i < rest.length && rest[i] === ' ')
      i++
    if (i >= rest.length)
      break
    if (rest[i] === '"') {
      let end = i + 1
      while (end < rest.length) {
        if (rest[end] === '\\') {
          end += 2
          continue
        }
        if (rest[end] === '"') {
          end++
          break
        }
        end++
      }
      tokens.push(rest.slice(i, end))
      i = end
    }
    else {
      const nextSpace = rest.indexOf(' ', i)
      if (nextSpace === -1) {
        tokens.push(rest.slice(i))
        i = rest.length
      }
      else {
        tokens.push(rest.slice(i, nextSpace))
        i = nextSpace + 1
      }
    }
  }
  if (tokens.length === 2)
    return [tokens[0]!, tokens[1]!]
  return null
}

/**
 * Extracts every file path referenced by a unified diff (`diff --git`, `---`, `+++`,
 * `rename from/to`, `copy from/to`).
 */
export function extractPatchPaths(diff: string): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  const addAll = (candidates: readonly string[]) => {
    for (const candidate of candidates) {
      if (!candidate || seen.has(candidate))
        continue
      seen.add(candidate)
      paths.push(candidate)
    }
  }

  for (const rawLine of diff.replace(/\r\n/g, '\n').split('\n')) {
    if (rawLine.startsWith('diff --git ')) {
      const pair = splitDiffGitPaths(rawLine.slice('diff --git '.length).trim())
      if (pair) {
        addAll(extractDiffCandidatePaths(pair[0], ['a/']))
        addAll(extractDiffCandidatePaths(pair[1], ['b/']))
      }
      continue
    }
    if (rawLine.startsWith('--- ')) {
      const value = rawLine.slice(4).split('\t')[0] ?? ''
      addAll(extractDiffCandidatePaths(value, ['a/']))
      continue
    }
    if (rawLine.startsWith('+++ ')) {
      const value = rawLine.slice(4).split('\t')[0] ?? ''
      addAll(extractDiffCandidatePaths(value, ['b/']))
      continue
    }
    if (rawLine.startsWith('rename from ')) {
      addAll(extractDiffCandidatePaths(rawLine.slice('rename from '.length), ['a/'], false))
      continue
    }
    if (rawLine.startsWith('rename to ')) {
      addAll(extractDiffCandidatePaths(rawLine.slice('rename to '.length), ['b/'], false))
      continue
    }
    if (rawLine.startsWith('copy from ')) {
      addAll(extractDiffCandidatePaths(rawLine.slice('copy from '.length), ['a/'], false))
      continue
    }
    if (rawLine.startsWith('copy to ')) {
      addAll(extractDiffCandidatePaths(rawLine.slice('copy to '.length), ['b/'], false))
    }
  }

  return paths
}

function isUnsafeRawDiffPath(filePath: string): boolean {
  if (filePath.length === 0 || filePath.includes('\0'))
    return true
  if (filePath.startsWith('/') || filePath.startsWith('\\') || /^[a-z]:/i.test(filePath))
    return true
  const segments = filePath.replace(/\\/g, '/').split('/')
  return segments.includes('..')
}

export function validateProposalPolicy(
  proposal: SafeOutputProposal,
  options: {
    allowedOutputs: readonly SafeOutputType[]
    protectedPaths?: readonly string[]
    allowedStateKey?: string
    allowedTargetNumbers?: readonly number[]
  },
): Result<void, TaskFailure> {
  if (!options.allowedOutputs.includes(proposal.type)) {
    return err({
      _tag: 'Authorization',
      message: `Output type "${proposal.type}" is not permitted by allowedOutputs.`,
    })
  }

  if (proposal.type === 'propose_patch') {
    const normalizedDiff = proposal.diff.replace(/\r\n/g, '\n')
    if (/^GIT binary patch$/m.test(normalizedDiff)) {
      return err({
        _tag: 'Authorization',
        message: 'Patch proposal cannot contain binary patches (GIT binary patch).',
      })
    }
    if (/^new (?:file )?mode 120000$/m.test(normalizedDiff)) {
      return err({
        _tag: 'Authorization',
        message: 'Patch proposal cannot create or modify symlinks (mode 120000).',
      })
    }
    const paths = extractPatchPaths(proposal.diff)
    if (paths.length === 0) {
      return err({
        _tag: 'Configuration',
        message: 'Patch proposal diff modifies no files.',
      })
    }
    const blocked = paths.filter(path => isUnsafeRawDiffPath(path) || isProtectedPath(path, options.protectedPaths))
    if (blocked.length > 0) {
      return err({
        _tag: 'Authorization',
        message: `Patch proposal touches protected path(s): ${blocked.join(', ')}.`,
      })
    }
  }

  if (proposal.type === 'upsert_issue') {
    const normalizedProposalKey = normalizeStateKey(proposal.stateKey)
    if (!isValidStateKey(normalizedProposalKey)) {
      return err({
        _tag: 'Configuration',
        message: `Invalid stateKey for upsert_issue: "${proposal.stateKey}".`,
      })
    }
    const normalizedAllowedKey = options.allowedStateKey ? normalizeStateKey(options.allowedStateKey) : ''
    if (!normalizedAllowedKey || !isValidStateKey(normalizedAllowedKey)) {
      return err({
        _tag: 'Authorization',
        message: 'upsert_issue requires allowedStateKey to be configured for this job.',
      })
    }
    if (normalizedProposalKey !== normalizedAllowedKey) {
      return err({
        _tag: 'Authorization',
        message: `upsert_issue stateKey "${normalizedProposalKey}" does not match allowedStateKey "${normalizedAllowedKey}".`,
      })
    }
  }

  if (options.allowedTargetNumbers !== undefined) {
    if (proposal.type === 'comment' && !options.allowedTargetNumbers.includes(proposal.number)) {
      return err({
        _tag: 'Authorization',
        message: `comment target #${proposal.number} is not permitted for this job.`,
      })
    }
    if (proposal.type === 'post_review' && !options.allowedTargetNumbers.includes(proposal.prNumber)) {
      return err({
        _tag: 'Authorization',
        message: `post_review target #${proposal.prNumber} is not permitted for this job.`,
      })
    }
    if (proposal.type === 'reply_review_comment' && !options.allowedTargetNumbers.includes(proposal.prNumber)) {
      return err({
        _tag: 'Authorization',
        message: `reply_review_comment target #${proposal.prNumber} is not permitted for this job.`,
      })
    }
    if (proposal.type === 'set_labels' && !options.allowedTargetNumbers.includes(proposal.number)) {
      return err({
        _tag: 'Authorization',
        message: `set_labels target #${proposal.number} is not permitted for this job.`,
      })
    }
    if (proposal.type === 'enable_auto_merge' && !options.allowedTargetNumbers.includes(proposal.prNumber)) {
      return err({
        _tag: 'Authorization',
        message: `enable_auto_merge target #${proposal.prNumber} is not permitted for this job.`,
      })
    }
    if (proposal.type === 'propose_patch' && proposal.targetPrNumber !== undefined && !options.allowedTargetNumbers.includes(proposal.targetPrNumber)) {
      return err({
        _tag: 'Authorization',
        message: `propose_patch target #${proposal.targetPrNumber} is not permitted for this job.`,
      })
    }
    if (proposal.type === 'triage_issue' && !options.allowedTargetNumbers.includes(proposal.issueNumber)) {
      return err({
        _tag: 'Authorization',
        message: `triage_issue target #${proposal.issueNumber} is not permitted for this job.`,
      })
    }
    if (proposal.type === 'update_pr' && !options.allowedTargetNumbers.includes(proposal.prNumber)) {
      return err({
        _tag: 'Authorization',
        message: `update_pr target #${proposal.prNumber} is not permitted for this job.`,
      })
    }
  }

  return ok(undefined)
}

export function formatIdempotencyMarker(key: string): string {
  return `<!-- pulld:idempotency:${key} -->`
}

export function formatStateMarker(stateKey: string): string {
  return `<!-- pulld:state:${normalizeStateKey(stateKey)} -->`
}

export const MAX_STATE_ISSUE_PAGES = 10

const TRUSTED_AUTHOR_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])
const BUILTIN_TRUSTED_BOT_LOGINS = new Set(['github-actions[bot]'])

export interface TrustedStateAuthorOptions {
  actorLogin?: string
  appId?: number
}

export function isTrustedMaintainerAuthor(item: Record<string, unknown>): boolean {
  return typeof item.author_association === 'string' && TRUSTED_AUTHOR_ASSOCIATIONS.has(item.author_association.toUpperCase())
}

export function isTrustedBotAuthor(
  item: Record<string, unknown>,
  options: TrustedStateAuthorOptions = {},
): boolean {
  const user = githubObject(item.user)
  if (typeof user?.login === 'string') {
    const login = user.login.trim().toLowerCase()
    if (BUILTIN_TRUSTED_BOT_LOGINS.has(login))
      return true
    const configuredLogin = options.actorLogin?.trim().toLowerCase()
    if (configuredLogin && login === configuredLogin)
      return true
  }

  if (options.appId !== undefined && githubId(options.appId)) {
    const performedVia = githubObject(item.performed_via_github_app)
    if (performedVia && githubId(performedVia.id) && performedVia.id === options.appId)
      return true
  }

  return false
}

export function isTrustedStateAuthor(
  item: Record<string, unknown>,
  options: TrustedStateAuthorOptions = {},
): boolean {
  if (isTrustedMaintainerAuthor(item))
    return true
  return isTrustedBotAuthor(item, options)
}

export function parseGitHubLinkHeader(header: string | null): Partial<Record<'next' | 'last' | 'prev' | 'first', string>> {
  if (!header)
    return {}
  const links: Partial<Record<'next' | 'last' | 'prev' | 'first', string>> = {}
  for (const part of header.split(',')) {
    const match = /<([^>]+)>[^,]*;\s*rel="(next|last|prev|first)"/i.exec(part.trim())
    if (match?.[1] && match[2]) {
      const rel = match[2].toLowerCase() as 'next' | 'last' | 'prev' | 'first'
      links[rel] = match[1]
    }
  }
  return links
}

export function toSameOriginApiPath(linkUrl: string, apiBase: string): string | null {
  try {
    const base = new URL(apiBase)
    const target = new URL(linkUrl, base)
    if (target.origin !== base.origin)
      return null
    const basePath = base.pathname.replace(/\/+$/, '')
    if (basePath && !target.pathname.startsWith(`${basePath}/`) && target.pathname !== basePath)
      return null
    const relativePath = basePath ? target.pathname.slice(basePath.length) : target.pathname
    return `${relativePath}${target.search}`
  }
  catch {
    return null
  }
}

function formatSubtleDisclosure(disclosure: string): string {
  const trimmed = disclosure.trim()
  if (!trimmed)
    return ''
  if (/^<sub\b[^>]*>[\s\S]*<\/sub>$/i.test(trimmed))
    return trimmed
  return `<sub>${trimmed}</sub>`
}

function decorateBody(body: string, markers: readonly (string | undefined)[], disclosure?: string): string {
  const parts: string[] = [body.trimEnd()]
  const rawDisclosure = disclosure?.trim()
  const formattedDisclosure = rawDisclosure ? formatSubtleDisclosure(rawDisclosure) : ''
  if (formattedDisclosure && rawDisclosure && !body.includes(rawDisclosure) && !body.includes(formattedDisclosure))
    parts.push(formattedDisclosure)
  const seen = new Set<string>()
  for (const marker of markers) {
    if (marker && !seen.has(marker) && !body.includes(marker)) {
      seen.add(marker)
      parts.push(marker)
    }
  }
  return parts.filter(part => part.length > 0).join('\n\n')
}

function resolvePatchBranchName(branchName: string | undefined, title: string, jobId?: string): string {
  const raw = branchName?.trim() || title.trim()
  const withoutPrefix = raw.replace(/^pulld\//i, '')
  const slug = withoutPrefix
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-/]+|[-/]+$/g, '')
    .slice(0, 64)
  if (slug.length > 0)
    return `pulld/${slug}`
  const fallback = (jobId ?? 'change').toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 32)
  return `pulld/patch-${fallback || 'change'}`
}

function applyFooterCommands(
  renderedBody: string,
  options: {
    backend?: string
    model?: string
    runUrl?: string
    policyUrl?: string
    disclosure?: string
    commands?: readonly string[]
  },
): string {
  if (!options.commands || options.commands.length === 0)
    return renderedBody
  const baseFooter = formatReviewFooter({
    ...(options.backend ? { backend: options.backend } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.runUrl ? { runUrl: options.runUrl } : {}),
    ...(options.policyUrl ? { policyUrl: options.policyUrl } : {}),
    ...(options.disclosure ? { disclosure: options.disclosure } : {}),
  })
  const footerWithCommands = formatReviewFooter({
    ...(options.backend ? { backend: options.backend } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.runUrl ? { runUrl: options.runUrl } : {}),
    ...(options.policyUrl ? { policyUrl: options.policyUrl } : {}),
    ...(options.disclosure ? { disclosure: options.disclosure } : {}),
    commands: options.commands,
  })
  if (footerWithCommands === baseFooter || !renderedBody.endsWith(baseFooter))
    return renderedBody
  return `${renderedBody.slice(0, renderedBody.length - baseFooter.length)}${footerWithCommands}`
}

function unwrapGraphqlData(raw: unknown): Result<Record<string, unknown> | null, TaskFailure> {
  const payload = githubObject(raw)
  if (!payload)
    return ok(null)
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    const messages = payload.errors
      .map(githubObject)
      .map(item => (typeof item?.message === 'string' ? item.message.trim() : ''))
      .filter(message => message.length > 0)
    const combined = messages.join('; ') || 'unknown GraphQL error'
    const isAuth = payload.errors.some((entry) => {
      const errorType = typeof githubObject(entry)?.type === 'string' ? String(githubObject(entry)?.type).toUpperCase() : ''
      return errorType === 'FORBIDDEN' || errorType === 'UNAUTHORIZED'
    })
    return err({
      _tag: isAuth ? 'Authorization' : 'Permanent',
      message: `GitHub GraphQL error: ${combined}.`,
    })
  }
  if ('data' in payload)
    return ok(githubObject(payload.data))
  return ok(payload)
}

function normalizeGraphqlAuthorLogin(author: Record<string, unknown> | null): string | undefined {
  if (!author || typeof author.login !== 'string')
    return undefined
  const trimmed = author.login.trim()
  if (!trimmed)
    return undefined
  const typename = typeof author.__typename === 'string' ? author.__typename.trim() : ''
  if (typename === 'Bot' && !trimmed.toLowerCase().endsWith('[bot]'))
    return `${trimmed}[bot]`
  return trimmed
}

const PR_REVIEW_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id
          isResolved
          comments(first: 1) {
            nodes {
              databaseId
              body
              author {
                __typename
                login
              }
            }
          }
        }
      }
    }
  }
}`

const RESOLVE_REVIEW_THREAD_MUTATION = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread {
      id
      isResolved
    }
  }
}`

const ENABLE_AUTO_MERGE_MUTATION = `mutation($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!) {
  enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod }) {
    pullRequest {
      id
      autoMergeRequest {
        enabledAt
        mergeMethod
      }
    }
  }
}`

function normalizeBaseBranch(baseRef?: string): string {
  const trimmed = baseRef?.trim()
  if (!trimmed)
    return 'main'
  return trimmed
    .replace(/^refs\/remotes\/origin\//, '')
    .replace(/^refs\/heads\//, '')
    .replace(/^origin\//, '')
}

const LEADING_PULLD_MARKER_LINE = /^<!--\s*pulld:[^>]+-->$/
const RESOLVED_FINDING_LINE = /^🟢\s+\*\*Fixed in /u

function isResolvedFindingBody(body: string): boolean {
  const lines = body.replaceAll('\r\n', '\n').split('\n')
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '' || LEADING_PULLD_MARKER_LINE.test(trimmed))
      continue
    return RESOLVED_FINDING_LINE.test(trimmed)
  }
  return false
}

function normalizeInlinePath(rawPath: string): string {
  let normalized = rawPath.trim().replaceAll('\\', '/')
  while (normalized.startsWith('./'))
    normalized = normalized.slice(2)
  while (normalized.startsWith('/'))
    normalized = normalized.slice(1)
  return normalized
}

function createDefaultGitRunner(authToken?: string): (args: string[], cwd: string) => Promise<Result<string, TaskFailure>> {
  return async (args, cwd) => {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    if (authToken) {
      const encoded = Buffer.from(`x-access-token:${authToken}`, 'utf8').toString('base64')
      env.GIT_CONFIG_COUNT = '1'
      env.GIT_CONFIG_KEY_0 = 'http.extraheader'
      env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${encoded}`
    }
    return execFileAsync('git', args, {
      cwd,
      env,
      maxBuffer: 4 * 1024 * 1024,
    }).then(
      ({ stdout }) => ok(stdout.trim()),
      (error: unknown) => {
        const stderr = typeof error === 'object' && error !== null && 'stderr' in error
          ? String(error.stderr).trim()
          : error instanceof Error
            ? error.message
            : String(error)
        return err<TaskFailure>({
          _tag: 'Permanent',
          message: `git ${args[0] ?? ''} failed: ${stderr || 'unknown error'}.`,
        })
      },
    )
  }
}

export function createSafeOutputsPublisher(options: SafePublisherOptions): SafeOutputsPublisher {
  const fetchFn = options.fetch ?? globalThis.fetch
  const apiBase = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '')

  let derivedAppAuth: GitHubAppAuth | undefined = options.appAuth
  if (!derivedAppAuth && options.identity?.appId && options.identity?.privateKey) {
    derivedAppAuth = createGitHubAppAuth({
      appId: options.identity.appId,
      privateKey: options.identity.privateKey,
      fetch: fetchFn,
      apiUrl: apiBase,
    })
  }

  const effectiveIdempotencyKey = options.idempotencyKey ?? (options.jobId ? `job-${options.jobId}` : undefined)
  const marker = effectiveIdempotencyKey ? formatIdempotencyMarker(effectiveIdempotencyKey) : undefined

  let resolvedAppActorLogin: string | undefined
  let appActorLoginAttempted = false

  const resolveTrustOptions = async (signal?: AbortSignal): Promise<TrustedStateAuthorOptions> => {
    const trustAppId = derivedAppAuth?.appId ?? options.identity?.appId
    let actorLogin = options.identity?.actorLogin?.trim() || undefined
    if (!actorLogin && derivedAppAuth) {
      if (!appActorLoginAttempted) {
        appActorLoginAttempted = true
        const appIdentity = await derivedAppAuth.identity(signal).catch(() =>
          err<TaskFailure>({ _tag: 'Transient', message: 'GitHub App identity lookup failed.' }),
        )
        if (appIdentity._tag === 'Ok') {
          const slug = appIdentity.value.slug.trim()
          if (slug.length > 0)
            resolvedAppActorLogin = slug.toLowerCase().endsWith('[bot]') ? slug : `${slug}[bot]`
        }
      }
      actorLogin = resolvedAppActorLogin
    }
    return {
      ...(actorLogin ? { actorLogin } : {}),
      ...(trustAppId !== undefined ? { appId: trustAppId } : {}),
    }
  }

  const resolveToken = async (access: GitHubAccess, signal?: AbortSignal): Promise<Result<string, TaskFailure>> => {
    if (derivedAppAuth) {
      const credential = await derivedAppAuth.token(options.repository, access, signal)
      if (credential._tag === 'Err')
        return credential
      return ok(credential.value.token)
    }
    if (options.token && options.token.trim().length > 0)
      return ok(options.token.trim())
    return err({
      _tag: 'Authorization',
      message: 'GitHub credentials are required to publish safe outputs.',
    })
  }

  const githubRequest = async (
    access: GitHubAccess,
    path: string,
    init: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown, signal?: AbortSignal | undefined } = {},
  ): Promise<Result<{ status: number, data: unknown, linkHeader: string | null }, TaskFailure>> => {
    const tokenResult = await resolveToken(access, init.signal)
    if (tokenResult._tag === 'Err')
      return tokenResult
    const response = await Promise.resolve().then(() => fetchFn(`${apiBase}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        'authorization': `Bearer ${tokenResult.value}`,
        'accept': 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'pulld',
        'x-github-api-version': '2022-11-28',
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      redirect: 'error',
    })).then(ok, () => err<TaskFailure>(githubTransportFailure(init.signal)))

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
    if (response.value.status === 204)
      return ok({ status: 204, data: null, linkHeader })
    const json = await readGitHubJson(response.value, undefined, init.signal)
    if (json._tag === 'Err')
      return json
    return ok({ status: response.value.status, data: json.value, linkHeader })
  }

  const githubGraphql = async (
    access: GitHubAccess,
    query: string,
    variables?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Result<Record<string, unknown> | null, TaskFailure>> => {
    if (options.graphql) {
      const custom = await options.graphql(query, variables, signal)
      if (custom._tag === 'Err')
        return custom
      return unwrapGraphqlData(custom.value)
    }
    const response = await githubRequest(access, '/graphql', {
      method: 'POST',
      body: variables === undefined ? { query } : { query, variables },
      signal,
    })
    if (response._tag === 'Err')
      return response
    return unwrapGraphqlData(response.value.data)
  }

  const publish = async (
    rawProposal: SafeOutputProposal,
    signal?: AbortSignal,
  ): Promise<Result<PublishedOutput, TaskFailure>> => {
    const parsedRepo = parseRepositoryName(options.repository)
    if (parsedRepo._tag === 'Err')
      return parsedRepo

    const policyOptions = {
      allowedOutputs: options.allowedOutputs,
      ...(options.protectedPaths ? { protectedPaths: options.protectedPaths } : {}),
      ...(options.allowedStateKey ? { allowedStateKey: options.allowedStateKey } : {}),
      ...(options.allowedTargetNumbers !== undefined ? { allowedTargetNumbers: options.allowedTargetNumbers } : {}),
    }

    const rawPolicy = validateProposalPolicy(rawProposal, policyOptions)
    if (rawPolicy._tag === 'Err')
      return rawPolicy

    const scrubbed = scrubProposal(
      rawProposal,
      options.privateDetails ? { privateDetails: options.privateDetails } : {},
    )

    const scrubbedPolicy = validateProposalPolicy(scrubbed, policyOptions)
    if (scrubbedPolicy._tag === 'Err')
      return scrubbedPolicy

    const repoPath = `/repos/${encodeURIComponent(parsedRepo.value.owner)}/${encodeURIComponent(parsedRepo.value.name)}`

    switch (scrubbed.type) {
      case 'comment': {
        const body = decorateBody(scrubbed.body, [marker], options.identity?.disclosure)
        if (marker) {
          const trustOptions = await resolveTrustOptions(signal)
          const listed = await githubRequest('comment', `${repoPath}/issues/${scrubbed.number}/comments?per_page=100`, { signal })
          if (listed._tag === 'Err')
            return listed
          if (Array.isArray(listed.value.data)) {
            const existing = listed.value.data
              .map(githubObject)
              .find(item =>
                item !== null
                && githubId(item.id)
                && typeof item.body === 'string'
                && item.body.includes(marker)
                && isTrustedBotAuthor(item, trustOptions),
              )
            if (existing && githubId(existing.id)) {
              const updated = await githubRequest('comment', `${repoPath}/issues/comments/${existing.id}`, {
                method: 'PATCH',
                body: { body },
                signal,
              })
              if (updated._tag === 'Err')
                return updated
              const obj = githubObject(updated.value.data)
              const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
              return ok({ type: 'comment', id: existing.id, ...(url ? { url } : {}), updated: true })
            }
          }
        }
        const created = await githubRequest('comment', `${repoPath}/issues/${scrubbed.number}/comments`, {
          method: 'POST',
          body: { body },
          signal,
        })
        if (created._tag === 'Err')
          return created
        const obj = githubObject(created.value.data)
        const id = githubId(obj?.id) ? obj.id : 0
        const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
        return ok({ type: 'comment', id, ...(url ? { url } : {}), updated: false })
      }

      case 'post_review': {
        const trustOptions = await resolveTrustOptions(signal)
        const overviewMarker = formatOverviewMarker(scrubbed.prNumber)
        const baseBranch = options.baseRef ? normalizeBaseBranch(options.baseRef) : undefined

        const addedLines = options.diffText ? parseAddedDiffLines(options.diffText) : undefined
        const scopedFindings = scrubbed.findings !== undefined
          ? (addedLines
              ? scrubbed.findings.map(finding => ({
                  ...finding,
                  scope: classifyFindingScope(finding, addedLines),
                }))
              : scrubbed.findings)
          : undefined
        const dismissed = options.dismissedFingerprints
        const activeScopedFindings = scopedFindings !== undefined && dismissed && dismissed.size > 0
          ? scopedFindings.filter(finding => !dismissed.has(findingFingerprint(finding)))
          : scopedFindings

        // 1. Find existing bot-owned canonical PR overview comment (never overwrite a human comment).
        let existingOverview: Record<string, unknown> | undefined
        let nextOverviewPath: string | null = `${repoPath}/issues/${scrubbed.prNumber}/comments?per_page=100`
        for (let page = 1; page <= MAX_STATE_ISSUE_PAGES && nextOverviewPath; page++) {
          const listed = await githubRequest('comment', nextOverviewPath, { signal })
          if (listed._tag === 'Err')
            return listed
          if (Array.isArray(listed.value.data)) {
            existingOverview = listed.value.data
              .map(githubObject)
              .find(item =>
                item !== null
                && githubId(item.id)
                && typeof item.body === 'string'
                && item.body.trimStart().startsWith(overviewMarker)
                && isTrustedBotAuthor(item, trustOptions),
              ) ?? undefined
          }
          if (existingOverview)
            break
          const links = parseGitHubLinkHeader(listed.value.linkHeader)
          nextOverviewPath = links.next ? toSameOriginApiPath(links.next, apiBase) : null
        }

        let previousFixedSummaries: string[] | undefined
        if (activeScopedFindings !== undefined && existingOverview && typeof existingOverview.body === 'string') {
          const previousBlocking = extractBlockingSummaries(existingOverview.body)
          if (previousBlocking.length > 0) {
            const currentBlocking = new Set(
              activeScopedFindings
                .filter(isBlockingFinding)
                .map(f => cleanFindingSummary(f.summary).toLowerCase()),
            )
            const fixed = previousBlocking.filter(summary => !currentBlocking.has(summary.toLowerCase()))
            if (fixed.length > 0)
              previousFixedSummaries = fixed
          }
        }

        const renderedOverviewBody = scopedFindings !== undefined
          ? renderCanonicalReviewComment({
              repository: options.repository,
              ...(options.headSha ? { headSha: options.headSha } : {}),
              ...(baseBranch ? { baseRef: baseBranch } : {}),
              prNumber: scrubbed.prNumber,
              findings: scopedFindings,
              ...(scrubbed.worth !== undefined ? { worth: scrubbed.worth } : {}),
              ...(scrubbed.visionFit !== undefined ? { visionFit: scrubbed.visionFit } : {}),
              ...(scrubbed.scopeFit !== undefined ? { scopeFit: scrubbed.scopeFit } : {}),
              ...(options.riskFlag ? { riskFlag: options.riskFlag } : {}),
              ...(options.scoreBreakdown ? { scoreBreakdown: options.scoreBreakdown } : {}),
              ...(options.autoMergeEnabled === true ? { autoMergeEnabled: true } : {}),
              ...(scrubbed.body.trim() ? { summaryNote: scrubbed.body.trim() } : {}),
              ...(options.backend ? { backend: options.backend } : {}),
              ...(options.model ? { model: options.model } : {}),
              ...(options.runUrl ? { runUrl: options.runUrl } : {}),
              ...(options.policyUrl ? { policyUrl: options.policyUrl } : {}),
              ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
              ...(previousFixedSummaries ? { previousFixedSummaries } : {}),
              showControls: options.showControls ?? true,
              ...(dismissed ? { dismissedFingerprints: dismissed } : {}),
            })
          : renderLegacyReviewComment({
              repository: options.repository,
              ...(options.headSha ? { headSha: options.headSha } : {}),
              prNumber: scrubbed.prNumber,
              event: scrubbed.event,
              body: scrubbed.body,
              comments: scrubbed.comments,
              ...(options.backend ? { backend: options.backend } : {}),
              ...(options.model ? { model: options.model } : {}),
              ...(options.runUrl ? { runUrl: options.runUrl } : {}),
              ...(options.policyUrl ? { policyUrl: options.policyUrl } : {}),
              ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
            })
        const overviewBody = applyFooterCommands(renderedOverviewBody, {
          ...(options.backend ? { backend: options.backend } : {}),
          ...(options.model ? { model: options.model } : {}),
          ...(options.runUrl ? { runUrl: options.runUrl } : {}),
          ...(options.policyUrl ? { policyUrl: options.policyUrl } : {}),
          ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
          ...(options.commands ? { commands: options.commands } : {}),
        })

        let overviewId = 0
        let overviewUrl: string | undefined
        let overviewUpdated = false
        if (existingOverview && githubId(existingOverview.id)) {
          const updated = await githubRequest('comment', `${repoPath}/issues/comments/${existingOverview.id}`, {
            method: 'PATCH',
            body: { body: overviewBody },
            signal,
          })
          if (updated._tag === 'Err')
            return updated
          const obj = githubObject(updated.value.data)
          overviewId = existingOverview.id
          overviewUrl = typeof obj?.html_url === 'string'
            ? obj.html_url
            : typeof existingOverview.html_url === 'string'
              ? existingOverview.html_url
              : undefined
          overviewUpdated = true
        }
        else {
          const created = await githubRequest('comment', `${repoPath}/issues/${scrubbed.prNumber}/comments`, {
            method: 'POST',
            body: { body: overviewBody },
            signal,
          })
          if (created._tag === 'Err')
            return created
          const obj = githubObject(created.value.data)
          overviewId = githubId(obj?.id) ? obj.id : 0
          overviewUrl = typeof obj?.html_url === 'string' ? obj.html_url : undefined
        }

        // 2. Post deduplicated inline finding threads with an empty review body (zero duplicate timeline boxes).
        interface CandidateInlineComment {
          fingerprint: string
          path: string
          line: number
          side?: 'LEFT' | 'RIGHT'
          body: string
        }
        const candidates: CandidateInlineComment[] = []
        const seenBatchFingerprints = new Set<string>()
        const isInDiffForInline = (path: string, line: number, side?: 'LEFT' | 'RIGHT'): boolean => {
          if (addedLines === undefined || side === 'LEFT')
            return true
          const fileLines = addedLines.get(normalizeInlinePath(path))
          return fileLines !== undefined && fileLines.has(line)
        }
        if (activeScopedFindings !== undefined) {
          for (const finding of activeScopedFindings) {
            const shouldThread = isBlockingFinding(finding)
              || (options.inlineFollowUps === true && isListedFollowUpFinding(finding))
            if (!shouldThread)
              continue
            if (finding.path === undefined || finding.line === undefined)
              continue
            if (!isInDiffForInline(finding.path, finding.line, finding.side))
              continue
            const fp = findingFingerprint(finding)
            if (seenBatchFingerprints.has(fp))
              continue
            seenBatchFingerprints.add(fp)
            const body = renderInlineFindingComment(finding, {
              ...(options.headSha ? { headSha: options.headSha } : {}),
              ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
            })
            candidates.push({
              fingerprint: fp,
              path: finding.path,
              line: finding.line,
              ...(finding.side !== undefined ? { side: finding.side } : {}),
              body,
            })
          }
        }
        else {
          for (const comment of scrubbed.comments) {
            if (!isInDiffForInline(comment.path, comment.line, comment.side))
              continue
            const fp = findingFingerprint({ path: comment.path, summary: comment.body })
            if (seenBatchFingerprints.has(fp))
              continue
            seenBatchFingerprints.add(fp)
            const markerLine = formatFindingMarker(fp)
            const body = comment.body.includes(markerLine) ? comment.body : `${markerLine}\n${comment.body}`
            candidates.push({
              fingerprint: fp,
              path: comment.path,
              line: comment.line,
              ...(comment.side !== undefined ? { side: comment.side } : {}),
              body,
            })
          }
        }

        const resolvedRootCommentIds = new Set<number>()
        let reviewThreadNodes: unknown[] | undefined
        if (candidates.length > 0 || (scopedFindings !== undefined && Boolean(options.headSha))) {
          const threadsRes = await githubGraphql(
            'review',
            PR_REVIEW_THREADS_QUERY,
            {
              owner: parsedRepo.value.owner,
              name: parsedRepo.value.name,
              number: scrubbed.prNumber,
            },
            signal,
          )
          if (threadsRes._tag === 'Ok') {
            const repoObj = githubObject(threadsRes.value?.repository)
            const prObj = githubObject(repoObj?.pullRequest)
            const reviewThreadsObj = githubObject(prObj?.reviewThreads)
            reviewThreadNodes = Array.isArray(reviewThreadsObj?.nodes) ? reviewThreadsObj.nodes : []
            for (const rawThread of reviewThreadNodes) {
              const thread = githubObject(rawThread)
              if (!thread || thread.isResolved !== true)
                continue
              const commentsObj = githubObject(thread.comments)
              const firstComment = Array.isArray(commentsObj?.nodes) ? githubObject(commentsObj.nodes[0]) : null
              if (firstComment && githubId(firstComment.databaseId))
                resolvedRootCommentIds.add(firstComment.databaseId)
            }
          }
          // Best-effort GraphQL query errors (e.g. insufficient scope or mocks without /graphql) must never block posting the verdict.
        }

        let reviewId: number | undefined
        if (candidates.length > 0) {
          const existingFingerprints = new Set<string>()
          const existingBotLocations: Array<{ path: string, line: number }> = []
          let nextCommentsPath: string | null = `${repoPath}/pulls/${scrubbed.prNumber}/comments?per_page=100`
          for (let page = 1; page <= MAX_STATE_ISSUE_PAGES && nextCommentsPath; page++) {
            const listed = await githubRequest('review', nextCommentsPath, { signal })
            if (listed._tag === 'Err')
              return listed
            if (Array.isArray(listed.value.data)) {
              for (const rawItem of listed.value.data) {
                const item = githubObject(rawItem)
                if (!item || typeof item.body !== 'string' || !isTrustedBotAuthor(item, trustOptions))
                  continue
                if (item.in_reply_to_id != null)
                  continue
                if (githubId(item.id) && resolvedRootCommentIds.has(item.id))
                  continue
                if (isResolvedFindingBody(item.body))
                  continue
                const fingerprints = extractFindingFingerprints(item.body)
                if (fingerprints.length === 0)
                  continue
                for (const fp of fingerprints)
                  existingFingerprints.add(fp)
                const activeLine = typeof item.line === 'number' && Number.isSafeInteger(item.line) && item.line > 0
                  ? item.line
                  : undefined
                if (typeof item.path === 'string' && item.path.trim().length > 0 && activeLine !== undefined)
                  existingBotLocations.push({ path: normalizeInlinePath(item.path), line: activeLine })
              }
            }
            const links = parseGitHubLinkHeader(listed.value.linkHeader)
            nextCommentsPath = links.next ? toSameOriginApiPath(links.next, apiBase) : null
          }

          const toPost = candidates
            .filter((candidate) => {
              if (existingFingerprints.has(candidate.fingerprint))
                return false
              const candidatePath = normalizeInlinePath(candidate.path)
              return !existingBotLocations.some(
                existing => existing.path === candidatePath && Math.abs(existing.line - candidate.line) <= 5,
              )
            })
            .map(({ path, line, side, body }) => ({
              path,
              line,
              ...(side !== undefined ? { side } : {}),
              body,
            }))

          if (toPost.length > 0) {
            const reviewRes = await githubRequest('review', `${repoPath}/pulls/${scrubbed.prNumber}/reviews`, {
              method: 'POST',
              body: {
                ...(options.headSha ? { commit_id: options.headSha } : {}),
                event: 'COMMENT',
                body: '',
                comments: toPost,
              },
              signal,
            })
            if (reviewRes._tag === 'Ok') {
              const obj = githubObject(reviewRes.value.data)
              if (githubId(obj?.id))
                reviewId = obj.id
            }
            else if (reviewRes.error.message.includes('HTTP 422')) {
              // One or more lines sit outside the diff hunk. Try posting valid comments one by one
              // and skip out-of-diff items cleanly: every finding is already listed in the canonical overview.
              if (toPost.length > 1) {
                for (const single of toPost) {
                  const singleRes = await githubRequest('review', `${repoPath}/pulls/${scrubbed.prNumber}/reviews`, {
                    method: 'POST',
                    body: {
                      ...(options.headSha ? { commit_id: options.headSha } : {}),
                      event: 'COMMENT',
                      body: '',
                      comments: [single],
                    },
                    signal,
                  })
                  if (singleRes._tag === 'Ok') {
                    const obj = githubObject(singleRes.value.data)
                    if (reviewId === undefined && githubId(obj?.id))
                      reviewId = obj.id
                  }
                  else if (!singleRes.error.message.includes('HTTP 422')) {
                    return singleRes
                  }
                }
              }
            }
            else {
              return reviewRes
            }
          }
        }

        // 3. Best-effort GraphQL auto-resolve of fixed or dismissed bot-owned inline threads.
        let resolvedThreads = 0
        if (activeScopedFindings !== undefined && options.headSha && reviewThreadNodes !== undefined) {
          const activeFingerprints = new Set<string>(
            activeScopedFindings
              .filter(finding => isBlockingFinding(finding) || isListedFollowUpFinding(finding))
              .map(finding => findingFingerprint(finding)),
          )
          for (const rawThread of reviewThreadNodes) {
            const thread = githubObject(rawThread)
            if (!thread || thread.isResolved === true || typeof thread.id !== 'string' || thread.id.trim().length === 0)
              continue
            const commentsObj = githubObject(thread.comments)
            const firstComment = Array.isArray(commentsObj?.nodes) ? githubObject(commentsObj.nodes[0]) : null
            if (!firstComment || typeof firstComment.body !== 'string')
              continue
            const authorLogin = normalizeGraphqlAuthorLogin(githubObject(firstComment.author))
            if (!authorLogin || !isTrustedBotAuthor({ user: { login: authorLogin } }, trustOptions))
              continue
            const threadFingerprints = extractFindingFingerprints(firstComment.body)
            if (threadFingerprints.length === 0 || threadFingerprints.some(fp => activeFingerprints.has(fp)))
              continue

            if (githubId(firstComment.databaseId)) {
              const resolvedBody = renderResolvedThreadBody(firstComment.body, options.headSha, options.repository)
              if (resolvedBody !== firstComment.body) {
                const patched = await githubRequest('review', `${repoPath}/pulls/comments/${firstComment.databaseId}`, {
                  method: 'PATCH',
                  body: { body: resolvedBody },
                  signal,
                })
                if (patched._tag === 'Err') {
                  // Best-effort thread body update must never block publishing the review verdict.
                }
              }
            }

            const resolved = await githubGraphql(
              'review',
              RESOLVE_REVIEW_THREAD_MUTATION,
              { threadId: thread.id },
              signal,
            )
            if (resolved._tag === 'Ok') {
              resolvedThreads++
            }
            // Best-effort thread resolution errors (e.g. insufficient scope) must never fail review publication.
          }
        }

        // 4. Submit explicit APPROVE review only when allowApprove is enabled and zero blocking findings or hard rejections remain.
        const hasBlockingFindings = activeScopedFindings?.some(isBlockingFinding) === true
        const hasHardReject = scrubbed.worth === 0 || scrubbed.visionFit === 'Misaligned' || scrubbed.scopeFit === 'WrongPremise'
        if (options.allowApprove === true && scrubbed.event === 'APPROVE' && !hasBlockingFindings && !hasHardReject) {
          const approveRes = await githubRequest('review', `${repoPath}/pulls/${scrubbed.prNumber}/reviews`, {
            method: 'POST',
            body: {
              ...(options.headSha ? { commit_id: options.headSha } : {}),
              event: 'APPROVE',
              body: '',
            },
            signal,
          })
          if (approveRes._tag === 'Err')
            return approveRes
          const obj = githubObject(approveRes.value.data)
          if (githubId(obj?.id))
            reviewId = obj.id
        }

        return ok({
          type: 'post_review',
          id: overviewId,
          ...(overviewUrl ? { url: overviewUrl } : {}),
          ...(reviewId !== undefined ? { reviewId } : {}),
          updated: overviewUpdated,
          ...(resolvedThreads > 0 ? { resolvedThreads } : {}),
        })
      }

      case 'reply_review_comment': {
        const body = decorateBody(scrubbed.body, [marker], options.identity?.disclosure)
        const created = await githubRequest(
          'review',
          `${repoPath}/pulls/${scrubbed.prNumber}/comments/${scrubbed.commentId}/replies`,
          {
            method: 'POST',
            body: { body },
            signal,
          },
        )
        if (created._tag === 'Err')
          return created
        const obj = githubObject(created.value.data)
        const id = githubId(obj?.id) ? obj.id : 0
        const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
        return ok({
          type: 'reply_review_comment',
          id,
          prNumber: scrubbed.prNumber,
          commentId: scrubbed.commentId,
          ...(url ? { url } : {}),
        })
      }

      case 'enable_auto_merge': {
        const prRes = await githubRequest('review', `${repoPath}/pulls/${scrubbed.prNumber}`, { signal })
        if (prRes._tag === 'Err')
          return prRes
        const prObj = githubObject(prRes.value.data)
        if (!prObj) {
          return err({
            _tag: 'Permanent',
            message: `GitHub returned an invalid pull request payload for PR #${scrubbed.prNumber}.`,
          })
        }
        if (prObj.state !== 'open') {
          return err({
            _tag: 'Permanent',
            message: `Cannot enable auto-merge on PR #${scrubbed.prNumber}: pull request is not open.`,
          })
        }
        const nodeId = typeof prObj.node_id === 'string' ? prObj.node_id.trim() : ''
        if (!nodeId) {
          return err({
            _tag: 'Permanent',
            message: `GitHub did not return a node_id for PR #${scrubbed.prNumber}.`,
          })
        }
        const headObj = githubObject(prObj.head)
        const headRepoObj = githubObject(headObj?.repo)
        const headRepoFullName = typeof headRepoObj?.full_name === 'string' ? headRepoObj.full_name.trim() : ''
        if (headRepoFullName.toLowerCase() !== options.repository.toLowerCase()) {
          return err({
            _tag: 'Authorization',
            message: `Cannot enable auto-merge on PR #${scrubbed.prNumber}: fork pull requests are not eligible.`,
          })
        }

        const blockedPaths: string[] = []
        const prFiles: PullRequestFile[] = []
        const validFileStatuses = new Set<PullRequestFile['status']>([
          'added',
          'removed',
          'modified',
          'renamed',
          'copied',
          'changed',
          'unchanged',
        ])
        let nextFilesPath: string | null = `${repoPath}/pulls/${scrubbed.prNumber}/files?per_page=100`
        let filesPages = 0
        while (nextFilesPath && filesPages < MAX_STATE_ISSUE_PAGES) {
          filesPages++
          const filesRes = await githubRequest('review', nextFilesPath, { signal })
          if (filesRes._tag === 'Err')
            return filesRes
          if (!Array.isArray(filesRes.value.data)) {
            return err({
              _tag: 'Permanent',
              message: `GitHub returned an invalid file list for PR #${scrubbed.prNumber}.`,
            })
          }
          for (const rawFile of filesRes.value.data) {
            const fileObj = githubObject(rawFile)
            const filename = typeof fileObj?.filename === 'string' && fileObj.filename.trim().length > 0
              ? fileObj.filename.trim()
              : undefined
            const previousFilename = typeof fileObj?.previous_filename === 'string' && fileObj.previous_filename.trim().length > 0
              ? fileObj.previous_filename.trim()
              : null
            for (const filePath of [filename, previousFilename ?? undefined]) {
              if (filePath && isProtectedPath(filePath, options.protectedPaths) && !blockedPaths.includes(filePath))
                blockedPaths.push(filePath)
            }
            if (filename) {
              const rawStatus = typeof fileObj?.status === 'string' ? fileObj.status.trim().toLowerCase() : 'modified'
              const status: PullRequestFile['status'] = validFileStatuses.has(rawStatus as PullRequestFile['status'])
                ? (rawStatus as PullRequestFile['status'])
                : 'modified'
              const additions = typeof fileObj?.additions === 'number' && Number.isFinite(fileObj.additions) && fileObj.additions >= 0
                ? Math.trunc(fileObj.additions)
                : 0
              const deletions = typeof fileObj?.deletions === 'number' && Number.isFinite(fileObj.deletions) && fileObj.deletions >= 0
                ? Math.trunc(fileObj.deletions)
                : 0
              prFiles.push({
                path: filename,
                status,
                additions,
                deletions,
                previousFilename,
              })
            }
          }
          const links = parseGitHubLinkHeader(filesRes.value.linkHeader)
          nextFilesPath = links.next ? toSameOriginApiPath(links.next, apiBase) : null
        }
        if (nextFilesPath) {
          return err({
            _tag: 'Authorization',
            message: `Cannot enable auto-merge on PR #${scrubbed.prNumber}: pull request exceeds maximum inspectable file pages.`,
          })
        }
        if (blockedPaths.length > 0) {
          return err({
            _tag: 'Authorization',
            message: `Cannot enable auto-merge on PR #${scrubbed.prNumber}: touches protected path(s): ${blockedPaths.join(', ')}.`,
          })
        }
        if (options.mergeRiskPolicy) {
          const hasMergeConflicts = prObj.mergeable_state === 'dirty'
          const floor = evaluateMergeRiskFloor(prFiles, options.mergeRiskPolicy, {
            ...(options.protectedPaths ? { extraProtectedPaths: options.protectedPaths } : {}),
            ...(options.mergeRiskPolicy.ignorePaths ? { ignorePaths: options.mergeRiskPolicy.ignorePaths } : {}),
            ...(hasMergeConflicts ? { hasMergeConflicts: true } : {}),
          })
          if (floor.risk._tag !== 'Contained' || floor.hasProtectedPaths || floor.hasSensitivePaths || hasMergeConflicts) {
            const detail = floor.reasons[0] ?? (floor.risk._tag !== 'Contained' ? floor.risk.reason : 'Pull request is not contained.')
            return err({
              _tag: 'Authorization',
              message: `Cannot enable auto-merge on PR #${scrubbed.prNumber}: ${detail}`,
            })
          }
        }

        const mergeMethod = scrubbed.mergeMethod ?? 'SQUASH'
        const gqlRes = await githubGraphql(
          'review',
          ENABLE_AUTO_MERGE_MUTATION,
          { pullRequestId: nodeId, mergeMethod },
          signal,
        )
        if (gqlRes._tag === 'Err')
          return gqlRes

        return ok({
          type: 'enable_auto_merge',
          prNumber: scrubbed.prNumber,
          mergeMethod,
          enabled: true,
        })
      }

      case 'triage_issue': {
        const trustOptions = await resolveTrustOptions(signal)
        const triageMarker = formatTriageMarker(scrubbed.issueNumber)
        let effectiveOutcome = scrubbed.outcome
        if (options.reviewPolicy && effectiveOutcome === 'ready') {
          const hasQuestions = (scrubbed.questions?.length ?? 0) > 0
          const scored = evaluateIssueScore({
            kind: 'feature',
            worth: scrubbed.worth ?? 3,
            hasSufficientContext: true,
            confidence: 90,
            ease: scrubbed.ease ?? 4,
            needsDesignSpec: hasQuestions,
            policy: options.reviewPolicy,
          })
          if (
            scored.route === 'READY_TO_SPEC'
            || hasQuestions
            || (scrubbed.ease !== undefined && scrubbed.ease <= options.reviewPolicy.issueSpecMaxEase)
          ) {
            effectiveOutcome = 'needs_spec'
          }
        }
        const rendered = renderIssueTriageComment({
          outcome: effectiveOutcome,
          ...(scrubbed.duplicateOf !== undefined ? { duplicateOf: scrubbed.duplicateOf } : {}),
          ...(scrubbed.worth !== undefined ? { worth: scrubbed.worth } : {}),
          ...(scrubbed.ease !== undefined ? { ease: scrubbed.ease } : {}),
          ...(scrubbed.summary !== undefined ? { summary: scrubbed.summary } : {}),
          ...(scrubbed.questions !== undefined ? { questions: scrubbed.questions } : {}),
          ...(scrubbed.plan !== undefined ? { plan: scrubbed.plan } : {}),
          ...(effectiveOutcome === 'ready' && scrubbed.showImplementCheckbox !== undefined ? { showImplementCheckbox: scrubbed.showImplementCheckbox } : {}),
          ...(options.runUrl ? { runUrl: options.runUrl } : {}),
          ...(options.policyUrl ? { policyUrl: options.policyUrl } : {}),
          ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
        })
        const body = `${triageMarker}\n${rendered}`

        let existingTriage: Record<string, unknown> | undefined
        let nextTriagePath: string | null = `${repoPath}/issues/${scrubbed.issueNumber}/comments?per_page=100`
        for (let page = 1; page <= MAX_STATE_ISSUE_PAGES && nextTriagePath; page++) {
          const listed = await githubRequest('comment', nextTriagePath, { signal })
          if (listed._tag === 'Err')
            return listed
          if (Array.isArray(listed.value.data)) {
            existingTriage = listed.value.data
              .map(githubObject)
              .find(item =>
                item !== null
                && githubId(item.id)
                && typeof item.body === 'string'
                && item.body.trimStart().startsWith(triageMarker)
                && isTrustedBotAuthor(item, trustOptions),
              ) ?? undefined
          }
          if (existingTriage)
            break
          const links = parseGitHubLinkHeader(listed.value.linkHeader)
          nextTriagePath = links.next ? toSameOriginApiPath(links.next, apiBase) : null
        }

        let commentId = 0
        let url: string | undefined
        let updated = false
        if (existingTriage && githubId(existingTriage.id)) {
          const patched = await githubRequest('comment', `${repoPath}/issues/comments/${existingTriage.id}`, {
            method: 'PATCH',
            body: { body },
            signal,
          })
          if (patched._tag === 'Err')
            return patched
          const obj = githubObject(patched.value.data)
          commentId = existingTriage.id
          url = typeof obj?.html_url === 'string'
            ? obj.html_url
            : typeof existingTriage.html_url === 'string'
              ? existingTriage.html_url
              : undefined
          updated = true
        }
        else {
          const created = await githubRequest('comment', `${repoPath}/issues/${scrubbed.issueNumber}/comments`, {
            method: 'POST',
            body: { body },
            signal,
          })
          if (created._tag === 'Err')
            return created
          const obj = githubObject(created.value.data)
          commentId = githubId(obj?.id) ? obj.id : 0
          url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
        }

        const policyLabels = options.reviewPolicy?.labels
        let labels: string[]
        let staleTriageLabels: string[] = []
        if (policyLabels) {
          const managedLabels = [policyLabels.ready, policyLabels.spec, policyLabels.needsInfo]
          const managedLower = new Set(managedLabels.map(label => label.toLowerCase()))
          const targetLabel = effectiveOutcome === 'ready'
            ? policyLabels.ready
            : effectiveOutcome === 'needs_spec'
              ? policyLabels.spec
              : effectiveOutcome === 'needs_info'
                ? policyLabels.needsInfo
                : undefined
          const preserved = (scrubbed.labels ?? []).filter(label => !managedLower.has(label.toLowerCase()))
          const combined = targetLabel !== undefined ? [...preserved, targetLabel] : preserved
          const seenLabels = new Set<string>()
          labels = combined.filter((label) => {
            const lower = label.toLowerCase()
            if (seenLabels.has(lower))
              return false
            seenLabels.add(lower)
            return true
          })
          staleTriageLabels = managedLabels.filter((label, idx, arr) =>
            label.toLowerCase() !== targetLabel?.toLowerCase()
            && arr.findIndex(other => other.toLowerCase() === label.toLowerCase()) === idx,
          )
        }
        else {
          labels = scrubbed.labels && scrubbed.labels.length > 0 ? [...scrubbed.labels] : []
        }

        if (labels.length > 0) {
          const labelsRes = await githubRequest('comment', `${repoPath}/issues/${scrubbed.issueNumber}/labels`, {
            method: 'POST',
            body: { labels },
            signal,
          })
          if (labelsRes._tag === 'Err')
            return labelsRes
        }
        for (const staleLabel of staleTriageLabels) {
          const delRes = await githubRequest(
            'comment',
            `${repoPath}/issues/${scrubbed.issueNumber}/labels/${encodeURIComponent(staleLabel)}`,
            { method: 'DELETE', signal },
          )
          if (delRes._tag === 'Err' && !delRes.error.message.includes('HTTP 404')) {
            // Best-effort stale triage label cleanup must not fail triage comment publication.
          }
        }

        return ok({
          type: 'triage_issue',
          issueNumber: scrubbed.issueNumber,
          commentId,
          ...(url ? { url } : {}),
          updated,
          labels,
        })
      }

      case 'update_pr': {
        const allowedAuthors = (options.allowedPrConformanceAuthors ?? [])
          .map(author => author.trim().replace(/^@+/, '').toLowerCase())
          .filter(author => author.length > 0)
        if (allowedAuthors.length === 0) {
          return err({
            _tag: 'Authorization',
            message: 'update_pr requires allowedPrConformanceAuthors to be configured for this job.',
          })
        }

        const prRes = await githubRequest('review', `${repoPath}/pulls/${scrubbed.prNumber}`, { signal })
        if (prRes._tag === 'Err')
          return prRes
        const prObj = githubObject(prRes.value.data)
        if (!prObj) {
          return err({
            _tag: 'Permanent',
            message: `GitHub returned an invalid pull request payload for PR #${scrubbed.prNumber}.`,
          })
        }
        if (prObj.state !== 'open') {
          return err({
            _tag: 'Permanent',
            message: `Cannot update PR #${scrubbed.prNumber}: pull request is not open.`,
          })
        }
        const headObj = githubObject(prObj.head)
        const headRepoObj = githubObject(headObj?.repo)
        const headRepoFullName = typeof headRepoObj?.full_name === 'string' ? headRepoObj.full_name.trim() : ''
        if (!headRepoFullName || headRepoFullName.toLowerCase() !== options.repository.toLowerCase()) {
          return err({
            _tag: 'Authorization',
            message: `Cannot update PR #${scrubbed.prNumber}: fork pull requests are not eligible.`,
          })
        }
        const userObj = githubObject(prObj.user)
        const rawAuthor = typeof userObj?.login === 'string' ? userObj.login.trim() : ''
        const prAuthorLogin = rawAuthor.replace(/^@+/, '').toLowerCase()
        if (!prAuthorLogin || !allowedAuthors.includes(prAuthorLogin)) {
          return err({
            _tag: 'Authorization',
            message: `Cannot update PR #${scrubbed.prNumber}: author "${rawAuthor || 'unknown'}" is not in allowedPrConformanceAuthors.`,
          })
        }

        const currentTitle = typeof prObj.title === 'string' ? prObj.title : ''
        const currentBody = typeof prObj.body === 'string' ? prObj.body : ''
        const nextTitle = scrubbed.title !== undefined ? scrubbed.title.trim() : undefined
        const nextBody = scrubbed.body

        const patchPayload: { title?: string, body?: string } = {}
        if (nextTitle !== undefined && nextTitle.length > 0 && nextTitle !== currentTitle)
          patchPayload.title = nextTitle
        if (nextBody !== undefined && nextBody !== currentBody)
          patchPayload.body = nextBody

        const prUrl = typeof prObj.html_url === 'string' ? prObj.html_url : undefined
        if (patchPayload.title === undefined && patchPayload.body === undefined) {
          return ok({
            type: 'update_pr',
            prNumber: scrubbed.prNumber,
            ...(prUrl ? { url: prUrl } : {}),
            updated: false,
          })
        }

        const updatedRes = await githubRequest('review', `${repoPath}/pulls/${scrubbed.prNumber}`, {
          method: 'PATCH',
          body: patchPayload,
          signal,
        })
        if (updatedRes._tag === 'Err')
          return updatedRes
        const updatedObj = githubObject(updatedRes.value.data)
        const finalUrl = typeof updatedObj?.html_url === 'string' ? updatedObj.html_url : prUrl
        return ok({
          type: 'update_pr',
          prNumber: scrubbed.prNumber,
          ...(finalUrl ? { url: finalUrl } : {}),
          updated: true,
        })
      }

      case 'set_labels': {
        const added = scrubbed.add ?? []
        const removed = scrubbed.remove ?? []
        if (added.length > 0) {
          const res = await githubRequest('comment', `${repoPath}/issues/${scrubbed.number}/labels`, {
            method: 'POST',
            body: { labels: added },
            signal,
          })
          if (res._tag === 'Err')
            return res
        }
        for (const label of removed) {
          const res = await githubRequest('comment', `${repoPath}/issues/${scrubbed.number}/labels/${encodeURIComponent(label)}`, {
            method: 'DELETE',
            signal,
          })
          if (res._tag === 'Err' && res.error.message !== 'GitHub returned HTTP 404.')
            return res
        }
        return ok({ type: 'set_labels', number: scrubbed.number, added: [...added], removed: [...removed] })
      }

      case 'create_issue': {
        const body = decorateBody(scrubbed.body, [marker], options.identity?.disclosure)
        if (marker) {
          const trustOptions = await resolveTrustOptions(signal)
          const listed = await githubRequest('comment', `${repoPath}/issues?state=open&per_page=100`, { signal })
          if (listed._tag === 'Err')
            return listed
          if (Array.isArray(listed.value.data)) {
            const existing = listed.value.data
              .map(githubObject)
              .find(item =>
                item !== null
                && !('pull_request' in item)
                && githubId(item.number)
                && typeof item.body === 'string'
                && item.body.includes(marker)
                && isTrustedStateAuthor(item, trustOptions),
              )
            if (existing && githubId(existing.number)) {
              const url = typeof existing.html_url === 'string' ? existing.html_url : undefined
              return ok({ type: 'create_issue', number: existing.number, ...(url ? { url } : {}), created: false })
            }
          }
        }
        const created = await githubRequest('comment', `${repoPath}/issues`, {
          method: 'POST',
          body: {
            title: scrubbed.title,
            body,
            ...(scrubbed.labels ? { labels: scrubbed.labels } : {}),
          },
          signal,
        })
        if (created._tag === 'Err')
          return created
        const obj = githubObject(created.value.data)
        const number = githubId(obj?.number) ? obj.number : 0
        const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
        return ok({ type: 'create_issue', number, ...(url ? { url } : {}), created: true })
      }

      case 'upsert_issue': {
        const stateKey = normalizeStateKey(scrubbed.stateKey)
        if (!isValidStateKey(stateKey)) {
          return err({
            _tag: 'Configuration',
            message: `Invalid stateKey for upsert_issue: "${scrubbed.stateKey}".`,
          })
        }
        const stateMarker = formatStateMarker(stateKey)
        const body = decorateBody(scrubbed.body, [stateMarker, marker], options.identity?.disclosure)
        const trustOptions = await resolveTrustOptions(signal)

        let existing: Record<string, unknown> | undefined
        let nextPath: string | null = `${repoPath}/issues?state=open&per_page=100`
        for (let page = 1; page <= MAX_STATE_ISSUE_PAGES && nextPath; page++) {
          const listed = await githubRequest('comment', nextPath, { signal })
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

        if (existing && githubId(existing.number)) {
          let mergedLabels: string[] | undefined
          if (scrubbed.labels && scrubbed.labels.length > 0) {
            const existingLabels: string[] = []
            if (Array.isArray(existing.labels)) {
              for (const rawLabel of existing.labels) {
                if (typeof rawLabel === 'string' && rawLabel.trim().length > 0) {
                  existingLabels.push(rawLabel.trim())
                }
                else {
                  const labelObj = githubObject(rawLabel)
                  if (typeof labelObj?.name === 'string' && labelObj.name.trim().length > 0)
                    existingLabels.push(labelObj.name.trim())
                }
              }
            }
            const seen = new Set(existingLabels.map(l => l.toLowerCase()))
            mergedLabels = [...existingLabels]
            for (const label of scrubbed.labels) {
              if (!seen.has(label.toLowerCase())) {
                seen.add(label.toLowerCase())
                mergedLabels.push(label)
              }
            }
          }
          const updated = await githubRequest('comment', `${repoPath}/issues/${existing.number}`, {
            method: 'PATCH',
            body: {
              title: scrubbed.title,
              body,
              ...(scrubbed.state ? { state: scrubbed.state } : {}),
              ...(mergedLabels ? { labels: mergedLabels } : {}),
            },
            signal,
          })
          if (updated._tag === 'Err')
            return updated
          const obj = githubObject(updated.value.data)
          const url = typeof obj?.html_url === 'string'
            ? obj.html_url
            : typeof existing.html_url === 'string'
              ? existing.html_url
              : undefined
          return ok({
            type: 'upsert_issue',
            number: existing.number,
            stateKey,
            ...(url ? { url } : {}),
            action: scrubbed.state === 'closed' ? 'closed' : 'updated',
          })
        }

        if (scrubbed.state === 'closed') {
          return ok({
            type: 'upsert_issue',
            number: 0,
            stateKey,
            action: 'noop',
          })
        }

        const created = await githubRequest('comment', `${repoPath}/issues`, {
          method: 'POST',
          body: {
            title: scrubbed.title,
            body,
            ...(scrubbed.labels ? { labels: scrubbed.labels } : {}),
          },
          signal,
        })
        if (created._tag === 'Err')
          return created
        const obj = githubObject(created.value.data)
        const number = githubId(obj?.number) ? obj.number : 0
        const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
        return ok({
          type: 'upsert_issue',
          number,
          stateKey,
          ...(url ? { url } : {}),
          action: 'created',
        })
      }

      case 'propose_patch': {
        if (!options.workspaceDir) {
          return err({
            _tag: 'Configuration',
            message: 'workspaceDir is required to publish propose_patch outputs.',
          })
        }
        const tokenResult = await resolveToken('contents_write', signal)
        if (tokenResult._tag === 'Err')
          return tokenResult

        const runGit = options.runGit ?? createDefaultGitRunner(tokenResult.value)
        const baseBranch = normalizeBaseBranch(options.baseRef)
        const gitName = options.identity?.gitName ?? options.identity?.actorLogin ?? 'pulld[bot]'
        const gitEmail = options.identity?.gitEmail ?? `${gitName.replace(/[^\w.+-]/g, '-')}@users.noreply.github.com`

        const applyCommitAndPush = async (targetBranch: string): Promise<Result<void, TaskFailure>> => {
          const tempDir = await mkdtemp(join(tmpdir(), 'pulld-patch-'))
          const patchFile = join(tempDir, 'proposal.patch')
          try {
            await writeFile(patchFile, scrubbed.diff, 'utf8')
            const applied = await runGit(['apply', '--index', patchFile], options.workspaceDir!)
            if (applied._tag === 'Err')
              return applied
          }
          finally {
            await rm(tempDir, { recursive: true, force: true }).catch(() => {
              // Best-effort cleanup of temp patch file.
            })
          }

          const staged = await runGit(['diff', '--cached', '--name-only', '-z'], options.workspaceDir!)
          if (staged._tag === 'Err') {
            await runGit(['reset', '--hard', 'HEAD'], options.workspaceDir!)
            return staged
          }
          const stagedPaths = staged.value.split('\0').filter(path => path.length > 0)
          const blockedStaged = stagedPaths.filter(path => isUnsafeRawDiffPath(path) || isProtectedPath(path, options.protectedPaths))
          if (blockedStaged.length > 0) {
            await runGit(['reset', '--hard', 'HEAD'], options.workspaceDir!)
            return err({
              _tag: 'Authorization',
              message: `Staged patch touches protected path(s): ${blockedStaged.join(', ')}.`,
            })
          }

          const committed = await runGit(
            ['-c', `user.name=${gitName}`, '-c', `user.email=${gitEmail}`, 'commit', '-m', scrubbed.title],
            options.workspaceDir!,
          )
          if (committed._tag === 'Err')
            return committed

          const pushed = await runGit(
            ['push', '--force-with-lease', 'origin', `HEAD:refs/heads/${targetBranch}`],
            options.workspaceDir!,
          )
          if (pushed._tag === 'Err')
            return pushed

          return ok(undefined)
        }

        if (scrubbed.targetPrNumber !== undefined && options.allowPushToPrBranch === true) {
          const prRes = await githubRequest('contents_write', `${repoPath}/pulls/${scrubbed.targetPrNumber}`, { signal })
          if (prRes._tag === 'Err')
            return prRes
          const prObj = githubObject(prRes.value.data)
          if (!prObj) {
            return err({
              _tag: 'Permanent',
              message: `GitHub returned an invalid pull request payload for PR #${scrubbed.targetPrNumber}.`,
            })
          }
          if (prObj.state !== 'open') {
            return err({
              _tag: 'Permanent',
              message: `Cannot push patch to PR #${scrubbed.targetPrNumber}: pull request is not open.`,
            })
          }
          const headObj = githubObject(prObj.head)
          const headRepoObj = githubObject(headObj?.repo)
          const headRepoFullName = typeof headRepoObj?.full_name === 'string' ? headRepoObj.full_name.trim() : ''
          if (headRepoFullName.toLowerCase() !== options.repository.toLowerCase()) {
            return err({
              _tag: 'Authorization',
              message: `Cannot push patch to PR #${scrubbed.targetPrNumber}: fork pull requests cannot be pushed to.`,
            })
          }
          const headRef = typeof headObj?.ref === 'string' ? headObj.ref.trim() : ''
          const prBaseObj = githubObject(prObj.base)
          const prBaseRef = typeof prBaseObj?.ref === 'string' ? normalizeBaseBranch(prBaseObj.ref) : undefined
          const forbiddenBranches = new Set(
            ['main', 'master', baseBranch, prBaseRef]
              .filter((ref): ref is string => Boolean(ref))
              .map(ref => ref.toLowerCase()),
          )
          if (!headRef || headRef.startsWith('-') || headRef.includes('..') || /\s/.test(headRef)) {
            return err({
              _tag: 'Authorization',
              message: `Cannot push patch to PR #${scrubbed.targetPrNumber}: invalid head branch ref.`,
            })
          }
          if (forbiddenBranches.has(headRef.toLowerCase())) {
            return err({
              _tag: 'Authorization',
              message: `Cannot push patch to PR #${scrubbed.targetPrNumber}: refusing to push directly to protected branch "${headRef}".`,
            })
          }

          const fetched = await runGit(
            ['fetch', 'origin', `refs/heads/${headRef}:refs/remotes/origin/${headRef}`],
            options.workspaceDir,
          )
          if (fetched._tag === 'Err')
            return fetched

          const checkout = await runGit(['checkout', '-B', headRef, `origin/${headRef}`], options.workspaceDir)
          if (checkout._tag === 'Err')
            return checkout

          const pushedResult = await applyCommitAndPush(headRef)
          if (pushedResult._tag === 'Err')
            return pushedResult

          const url = typeof prObj.html_url === 'string' ? prObj.html_url : undefined
          return ok({
            type: 'propose_patch',
            branch: headRef,
            prNumber: scrubbed.targetPrNumber,
            ...(url ? { url } : {}),
            created: false,
            draft: Boolean(prObj.draft),
            pushedToPrBranch: true,
          })
        }

        const branchName = resolvePatchBranchName(scrubbed.branchName, scrubbed.title, options.jobId)
        const checkoutArgs = options.baseRef
          ? ['checkout', '-B', branchName, options.baseRef]
          : ['checkout', '-B', branchName]
        const checkout = await runGit(checkoutArgs, options.workspaceDir)
        if (checkout._tag === 'Err')
          return checkout

        const pushedResult = await applyCommitAndPush(branchName)
        if (pushedResult._tag === 'Err')
          return pushedResult

        const body = decorateBody(scrubbed.body, [marker], options.identity?.disclosure)
        const draft = scrubbed.draft ?? true

        const existingPrs = await githubRequest(
          'contents_write',
          `${repoPath}/pulls?state=open&head=${encodeURIComponent(`${parsedRepo.value.owner}:${branchName}`)}`,
          { signal },
        )
        if (existingPrs._tag === 'Err')
          return existingPrs

        if (Array.isArray(existingPrs.value.data)) {
          const existing = existingPrs.value.data
            .map(githubObject)
            .find(item => item !== null && githubId(item.number))
          if (existing && githubId(existing.number)) {
            const updated = await githubRequest('contents_write', `${repoPath}/pulls/${existing.number}`, {
              method: 'PATCH',
              body: { title: scrubbed.title, body },
              signal,
            })
            if (updated._tag === 'Err')
              return updated
            const obj = githubObject(updated.value.data)
            const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
            const isDraft = typeof obj?.draft === 'boolean' ? obj.draft : draft
            return ok({
              type: 'propose_patch',
              branch: branchName,
              prNumber: existing.number,
              ...(url ? { url } : {}),
              created: false,
              draft: isDraft,
            })
          }
        }

        const opened = await githubRequest('contents_write', `${repoPath}/pulls`, {
          method: 'POST',
          body: {
            title: scrubbed.title,
            body,
            head: branchName,
            base: baseBranch,
            draft,
          },
          signal,
        })
        if (opened._tag === 'Err')
          return opened
        const obj = githubObject(opened.value.data)
        const prNumber = githubId(obj?.number) ? obj.number : 0
        const url = typeof obj?.html_url === 'string' ? obj.html_url : undefined
        return ok({
          type: 'propose_patch',
          branch: branchName,
          prNumber,
          ...(url ? { url } : {}),
          created: true,
          draft,
        })
      }
    }
  }

  return {
    publish,
    async publishAll(proposals, signal) {
      const results: PublishedOutput[] = []
      for (const proposal of proposals) {
        const res = await publish(proposal, signal)
        if (res._tag === 'Err')
          return res
        results.push(res.value)
      }
      return ok(results)
    },
  }
}
