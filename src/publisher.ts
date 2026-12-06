import type { GitHubAccess, GitHubAppAuth } from './github-auth.ts'
import type { PublisherIdentity } from './profile.ts'
import type { SafeOutputProposal, SafeOutputType } from './protocol.ts'
import type { Result, TaskFailure } from './types.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import { isBlockingFinding } from './presets/scoring.ts'
import { isProtectedPath } from './profile.ts'
import { isValidStateKey, normalizeStateKey } from './protocol.ts'
import {
  cleanFindingSummary,
  extractBlockingSummaries,
  extractFindingFingerprints,
  findingFingerprint,
  formatFindingMarker,
  formatOverviewMarker,
  isListedFollowUpFinding,
  renderCanonicalReviewComment,
  renderInlineFindingComment,
  renderLegacyReviewComment,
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
  /** Optional target PR/issue numbers permitted for comment, post_review, and set_labels proposals. */
  allowedTargetNumbers?: readonly number[]
  workspaceDir?: string
  baseRef?: string
  headSha?: string
  backend?: string
  model?: string
  idempotencyKey?: string
  jobId?: string
  /** Whether post_review is allowed to emit event: 'APPROVE' (default false; clamped to COMMENT). */
  allowApprove?: boolean
  fetch?: typeof globalThis.fetch
  apiUrl?: string
  runGit?: (args: string[], cwd: string) => Promise<Result<string, TaskFailure>>
}

export type PublishedOutput
  = | { type: 'comment', id: number, url?: string, updated: boolean }
    | { type: 'post_review', id: number, url?: string, reviewId?: number, updated?: boolean }
    | { type: 'set_labels', number: number, added: string[], removed: string[] }
    | { type: 'create_issue', number: number, url?: string, created: boolean }
    | { type: 'upsert_issue', number: number, stateKey: string, url?: string, action: 'created' | 'updated' | 'closed' | 'noop' }
    | { type: 'propose_patch', branch: string, prNumber: number, url?: string, created: boolean, draft: boolean }

export interface SafeOutputsPublisher {
  publish: (proposal: SafeOutputProposal, signal?: AbortSignal) => Promise<Result<PublishedOutput, TaskFailure>>
  publishAll: (proposals: readonly SafeOutputProposal[], signal?: AbortSignal) => Promise<Result<PublishedOutput[], TaskFailure>>
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\t/g, '\t')
      .replace(/\\n/g, '\n')
      .replace(/\\\\/g, '\\')
  }
  return trimmed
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
    if (proposal.type === 'set_labels' && !options.allowedTargetNumbers.includes(proposal.number)) {
      return err({
        _tag: 'Authorization',
        message: `set_labels target #${proposal.number} is not permitted for this job.`,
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

function normalizeBaseBranch(baseRef?: string): string {
  const trimmed = baseRef?.trim()
  if (!trimmed)
    return 'main'
  return trimmed
    .replace(/^refs\/remotes\/origin\//, '')
    .replace(/^refs\/heads\//, '')
    .replace(/^origin\//, '')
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
          const listed = await githubRequest('comment', `${repoPath}/issues/${scrubbed.number}/comments?per_page=100`, { signal })
          if (listed._tag === 'Err')
            return listed
          if (Array.isArray(listed.value.data)) {
            const existing = listed.value.data
              .map(githubObject)
              .find(item => item !== null && githubId(item.id) && typeof item.body === 'string' && item.body.includes(marker))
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
        const trustAppId = derivedAppAuth?.appId ?? options.identity?.appId
        const trustOptions: TrustedStateAuthorOptions = {
          ...(options.identity?.actorLogin ? { actorLogin: options.identity.actorLogin } : {}),
          ...(trustAppId !== undefined ? { appId: trustAppId } : {}),
        }
        const overviewMarker = formatOverviewMarker(scrubbed.prNumber)
        const baseBranch = options.baseRef ? normalizeBaseBranch(options.baseRef) : undefined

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
        if (scrubbed.findings !== undefined && existingOverview && typeof existingOverview.body === 'string') {
          const previousBlocking = extractBlockingSummaries(existingOverview.body)
          if (previousBlocking.length > 0) {
            const currentBlocking = new Set(
              scrubbed.findings
                .filter(isBlockingFinding)
                .map(f => cleanFindingSummary(f.summary).toLowerCase()),
            )
            const fixed = previousBlocking.filter(summary => !currentBlocking.has(summary.toLowerCase()))
            if (fixed.length > 0)
              previousFixedSummaries = fixed
          }
        }

        const overviewBody = scrubbed.findings !== undefined
          ? renderCanonicalReviewComment({
              repository: options.repository,
              ...(options.headSha ? { headSha: options.headSha } : {}),
              ...(baseBranch ? { baseRef: baseBranch } : {}),
              prNumber: scrubbed.prNumber,
              findings: scrubbed.findings,
              ...(scrubbed.worth !== undefined ? { worth: scrubbed.worth } : {}),
              ...(scrubbed.visionFit !== undefined ? { visionFit: scrubbed.visionFit } : {}),
              ...(scrubbed.scopeFit !== undefined ? { scopeFit: scrubbed.scopeFit } : {}),
              ...(scrubbed.body.trim() ? { summaryNote: scrubbed.body.trim() } : {}),
              ...(options.backend ? { backend: options.backend } : {}),
              ...(options.model ? { model: options.model } : {}),
              ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
              ...(previousFixedSummaries ? { previousFixedSummaries } : {}),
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
              ...(options.identity?.disclosure ? { disclosure: options.identity.disclosure } : {}),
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
        if (scrubbed.findings !== undefined) {
          for (const finding of scrubbed.findings) {
            if (!isBlockingFinding(finding) && !isListedFollowUpFinding(finding))
              continue
            if (finding.path === undefined || finding.line === undefined)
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

        let reviewId: number | undefined
        if (candidates.length > 0) {
          const existingFingerprints = new Set<string>()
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
                for (const fp of extractFindingFingerprints(item.body))
                  existingFingerprints.add(fp)
              }
            }
            const links = parseGitHubLinkHeader(listed.value.linkHeader)
            nextCommentsPath = links.next ? toSameOriginApiPath(links.next, apiBase) : null
          }

          const toPost = candidates
            .filter(candidate => !existingFingerprints.has(candidate.fingerprint))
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

        // 3. Submit explicit APPROVE review only when allowApprove is enabled and zero blocking findings or hard rejections remain.
        const hasBlockingFindings = scrubbed.findings?.some(isBlockingFinding) === true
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
          const listed = await githubRequest('comment', `${repoPath}/issues?state=open&per_page=100`, { signal })
          if (listed._tag === 'Err')
            return listed
          if (Array.isArray(listed.value.data)) {
            const existing = listed.value.data
              .map(githubObject)
              .find(item => item !== null && !('pull_request' in item) && githubId(item.number) && typeof item.body === 'string' && item.body.includes(marker))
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
        const trustAppId = derivedAppAuth?.appId ?? options.identity?.appId
        const trustOptions: TrustedStateAuthorOptions = {
          ...(options.identity?.actorLogin ? { actorLogin: options.identity.actorLogin } : {}),
          ...(trustAppId !== undefined ? { appId: trustAppId } : {}),
        }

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
        const branchName = resolvePatchBranchName(scrubbed.branchName, scrubbed.title, options.jobId)
        const baseBranch = normalizeBaseBranch(options.baseRef)
        const gitName = options.identity?.gitName ?? options.identity?.actorLogin ?? 'pulld[bot]'
        const gitEmail = options.identity?.gitEmail ?? `${gitName.replace(/[^\w.+-]/g, '-')}@users.noreply.github.com`

        const checkoutArgs = options.baseRef
          ? ['checkout', '-B', branchName, options.baseRef]
          : ['checkout', '-B', branchName]
        const checkout = await runGit(checkoutArgs, options.workspaceDir)
        if (checkout._tag === 'Err')
          return checkout

        const tempDir = await mkdtemp(join(tmpdir(), 'pulld-patch-'))
        const patchFile = join(tempDir, 'proposal.patch')
        try {
          await writeFile(patchFile, scrubbed.diff, 'utf8')
          const applied = await runGit(['apply', '--index', patchFile], options.workspaceDir)
          if (applied._tag === 'Err')
            return applied
        }
        finally {
          await rm(tempDir, { recursive: true, force: true }).catch(() => {
            // Best-effort cleanup of temp patch file.
          })
        }

        const committed = await runGit(
          ['-c', `user.name=${gitName}`, '-c', `user.email=${gitEmail}`, 'commit', '-m', scrubbed.title],
          options.workspaceDir,
        )
        if (committed._tag === 'Err')
          return committed

        const pushed = await runGit(
          ['push', '--force-with-lease', 'origin', `HEAD:refs/heads/${branchName}`],
          options.workspaceDir,
        )
        if (pushed._tag === 'Err')
          return pushed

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
