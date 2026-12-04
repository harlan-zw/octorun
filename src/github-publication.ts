import type { GitHubClient } from './github.ts'
import type { PublicationContext, PublicationEffect, PublicationPublisher, PublicationReceipt, Result } from './types.ts'
import { githubId, githubObject, parseRepositoryName } from './github-auth.ts'
import { githubDigest, githubRepositoryPath } from './github.ts'
import { err, ok } from './types.ts'

export const publicationMarker = (key: string): string => `<!-- octorun:publication:${githubDigest(key)} -->`
export const overviewMarker = (namespace: string): string => `<!-- octorun:overview:${githubDigest(namespace)} -->`
export const findingMarker = (fingerprint: string): string => `<!-- octorun:finding:${githubDigest(fingerprint)} -->`

const bodyWith = (body: string, ...markers: string[]): string => `${body.trim()}\n\n${markers.join('\n')}`
const ownedBy = (value: unknown, actorId: number): boolean => githubObject(githubObject(value)?.user)?.id === actorId
export function isOctorunFinding(value: unknown, actorId: number): boolean {
  const comment = githubObject(value)
  return ownedBy(value, actorId) && !githubId(comment?.in_reply_to_id) && typeof comment?.body === 'string'
    && /\n<!-- octorun:finding:[a-f0-9]{64} -->\n<!-- octorun:publication:[a-f0-9]{64} -->$/.test(comment.body.trimEnd())
}
function hasFinding(value: unknown, actorId: number, fingerprint: string, path: string, headSha: string): boolean {
  const object = githubObject(value)
  return ownedBy(value, actorId) && !githubId(object?.in_reply_to_id) && object?.path === path && object.original_commit_id === headSha
    && typeof object.body === 'string' && object.body.trimEnd().split('\n').at(-2) === findingMarker(fingerprint)
}
function receipt(value: unknown, extra: Record<string, string | number | string[]> = {}): Result<PublicationReceipt> {
  const object = githubObject(value)
  return githubId(object?.id)
    ? ok({ id: String(object.id), url: typeof object.html_url === 'string' ? object.html_url : null, data: { ...extra } })
    : err({ _tag: 'Transient', message: 'GitHub accepted a write without a valid publication identity.' })
}

const MAX_REVIEW_THREAD_PAGES = 10
const OCTORUN_FINDING_MARKER_RE = /\r?\n<!-- octorun:finding:([a-f0-9]{64}) -->\r?\n<!-- octorun:publication:[a-f0-9]{64} -->$/
const normalizeBotLogin = (login: string): string => login.trim().toLowerCase().replace(/\[bot\]$/i, '')

const REVIEW_THREADS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          isResolved
          path
          comments(first: 1) {
            nodes {
              body
              author {
                login
              }
              databaseId
            }
          }
        }
      }
    }
  }
}
`.trim()

const RESOLVE_REVIEW_THREAD_MUTATION = `
mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread {
      id
      isResolved
    }
  }
}
`.trim()

export interface ResolveThreadsOptions {
  client: GitHubClient
  repository: string
  pullRequestNumber: number
  activeFingerprints: readonly string[]
  coverage: 'complete' | 'incomplete'
  scope: { _tag: 'Full' } | { _tag: 'Incremental', changedPaths: readonly string[] }
  signal?: AbortSignal
}

export interface ResolveThreadsResult {
  resolved: number
  skipped: number
  warning?: string
}

/**
 * Resolves outdated Octorun-owned inline review threads whose findings are no longer active.
 *
 * Strictly skips when review coverage is incomplete, never touches non-Octorun threads,
 * restricts incremental reviews to `changedPaths`, and treats GraphQL errors as non-fatal warnings.
 */
export async function resolveFixedOctorunThreads(options: ResolveThreadsOptions): Promise<Result<ResolveThreadsResult>> {
  if (options.coverage !== 'complete')
    return ok({ resolved: 0, skipped: 0 })
  if (!options.client.graphql)
    return ok({ resolved: 0, skipped: 0 })
  if (options.scope._tag === 'Incremental' && options.scope.changedPaths.length === 0)
    return ok({ resolved: 0, skipped: 0 })

  const parsedRepo = parseRepositoryName(options.repository)
  if (parsedRepo._tag === 'Err')
    return ok({ resolved: 0, skipped: 0, warning: parsedRepo.error.message })
  if (!githubId(options.pullRequestNumber))
    return ok({ resolved: 0, skipped: 0, warning: 'A positive pull request number is required.' })

  const bot = await options.client.botIdentity(options.repository, options.signal)
  if (bot._tag === 'Err')
    return ok({ resolved: 0, skipped: 0, warning: bot.error.message })

  const { owner, name } = parsedRepo.value
  const threads: unknown[] = []
  let cursor: string | null = null

  for (let page = 0; page < MAX_REVIEW_THREAD_PAGES; page++) {
    const queryResult = await options.client.graphql(
      options.repository,
      'read',
      REVIEW_THREADS_QUERY,
      { owner, name, number: options.pullRequestNumber, cursor },
      options.signal,
    )
    if (queryResult._tag === 'Err')
      return ok({ resolved: 0, skipped: 0, warning: queryResult.error.message })

    const root = githubObject(queryResult.value)
    const reviewThreads = githubObject(githubObject(githubObject(root?.repository)?.pullRequest)?.reviewThreads)
    if (!reviewThreads || !Array.isArray(reviewThreads.nodes))
      return ok({ resolved: 0, skipped: 0, warning: 'GitHub returned an invalid reviewThreads GraphQL response.' })

    threads.push(...reviewThreads.nodes)

    const pageInfo = githubObject(reviewThreads.pageInfo)
    const hasNextPage = pageInfo?.hasNextPage === true
    const endCursor = typeof pageInfo?.endCursor === 'string' && pageInfo.endCursor.length > 0 ? pageInfo.endCursor : null
    if (!hasNextPage || !endCursor)
      break
    cursor = endCursor
  }

  const expectedBotLogin = normalizeBotLogin(bot.value.login)
  const activeMarkerDigests = new Set(options.activeFingerprints.map(fp => githubDigest(fp)))
  const changedPathSet = options.scope._tag === 'Incremental' ? new Set(options.scope.changedPaths) : null

  let resolved = 0
  let skipped = 0

  for (const raw of threads) {
    const thread = githubObject(raw)
    if (!thread || thread.isResolved !== false || typeof thread.id !== 'string' || thread.id.length === 0)
      continue

    const comments = githubObject(thread.comments)
    const firstComment = Array.isArray(comments?.nodes) ? githubObject(comments.nodes[0]) : null
    const authorLogin = typeof githubObject(firstComment?.author)?.login === 'string'
      ? githubObject(firstComment?.author)!.login as string
      : null
    const body = typeof firstComment?.body === 'string' ? firstComment.body : null
    if (!authorLogin || normalizeBotLogin(authorLogin) !== expectedBotLogin || !body)
      continue

    const markerMatch = OCTORUN_FINDING_MARKER_RE.exec(body.trimEnd())
    if (!markerMatch)
      continue
    const findingDigest = markerMatch[1]!

    if (changedPathSet && (typeof thread.path !== 'string' || !changedPathSet.has(thread.path))) {
      skipped++
      continue
    }
    if (activeMarkerDigests.has(findingDigest)) {
      skipped++
      continue
    }

    const mutation = await options.client.graphql(
      options.repository,
      'review',
      RESOLVE_REVIEW_THREAD_MUTATION,
      { threadId: thread.id },
      options.signal,
    )
    if (mutation._tag === 'Err')
      return ok({ resolved, skipped, warning: mutation.error.message })

    const resolvedThread = githubObject(githubObject(githubObject(mutation.value)?.resolveReviewThread)?.thread)
    if (resolvedThread?.isResolved === false)
      skipped++
    else
      resolved++
  }

  return ok({ resolved, skipped })
}

/** Enable native check actions only when signed check run webhooks reach this controller. */
export function createGitHubPublisher(options: { client: GitHubClient, nativeCheckActions?: boolean, authorize?: (context: PublicationContext) => Promise<Result<void>> }): PublicationPublisher {
  const client = options.client
  const checkRuns = async (context: PublicationContext): Promise<Result<unknown[]>> => {
    const effect = context.publication.effect
    if (effect._tag !== 'Check')
      return ok([])
    const checks: unknown[] = []
    for (let page = 1; page <= 100; page++) {
      const result = await client.request(effect.repository, 'read', `${githubRepositoryPath(effect.repository)}/commits/${effect.headSha}/check-runs?filter=all&per_page=100&page=${page}`, { signal: context.signal })
      if (result._tag === 'Err')
        return result
      const values = githubObject(result.value)?.check_runs
      if (!Array.isArray(values))
        return err({ _tag: 'Permanent', message: 'GitHub returned an invalid check run listing.' })
      checks.push(...values)
      if (values.length < 100)
        return ok(checks)
    }
    return err({ _tag: 'Capacity', message: 'Check run reconciliation exceeds the page limit.' })
  }
  const readExisting = async (context: PublicationContext): Promise<Result<{ objects: unknown[], botId: number }>> => {
    const effect = context.publication.effect
    const bot = await client.botIdentity(effect.repository, context.signal)
    if (bot._tag === 'Err')
      return bot
    const root = githubRepositoryPath(effect.repository)
    const objects = effect._tag === 'Check'
      ? await checkRuns(context)
      : await client.paginate(effect.repository, effect._tag === 'Review' ? `${root}/pulls/${effect.number}/reviews` : effect._tag === 'Reply' ? `${root}/pulls/${effect.number}/comments` : `${root}/issues/${effect.number}/comments`, context.signal)
    return objects._tag === 'Err' ? objects : ok({ objects: objects.value, botId: bot.value.id })
  }
  const matches = (effect: PublicationEffect, object: unknown, context: PublicationContext, botId: number): boolean => {
    const value = githubObject(object)
    const marker = publicationMarker(context.publication.id)
    if (effect._tag === 'Check') {
      const output = githubObject(value?.output)
      return githubObject(value?.app)?.id === client.auth.appId && value?.external_id === `octorun:${context.run.id}` && value?.name === effect.name && value?.head_sha === effect.headSha && value?.status === effect.phase.status && (effect.phase.status !== 'completed' || value?.conclusion === effect.phase.conclusion) && typeof output?.text === 'string' && output.text.includes(marker)
    }
    return ownedBy(object, botId) && typeof value?.body === 'string' && value.body.trimEnd().endsWith(marker) && (effect._tag !== 'Review' || value.commit_id === effect.headSha)
  }
  const authorize: PublicationPublisher['authorize'] = async (context) => {
    context.signal.throwIfAborted()
    if (options.authorize) {
      const permission = await options.authorize(context)
      if (permission._tag === 'Err')
        return permission
    }
    const effect = context.publication.effect
    if (effect.repository.toLowerCase() !== context.run.event.repository.fullName.toLowerCase())
      return err({ _tag: 'Authorization', message: 'The publication leaves its workflow repository.' })
    const metadata = await client.repository(effect.repository, context.signal)
    if (metadata._tag === 'Err')
      return metadata
    if (metadata.value.ref.id !== context.run.event.repository.id || metadata.value.ref.installationId !== context.run.event.repository.installationId || metadata.value.archived)
      return err({ _tag: 'Authorization', message: 'The installed repository no longer permits this publication.' })
    const target = context.run.event.target
    if (target._tag === 'PullRequest') {
      if (effect._tag !== 'Check' && effect.number !== target.number)
        return err({ _tag: 'Authorization', message: 'The publication leaves its workflow pull request.' })
      const current = await client.snapshot(effect.repository, target.number, context.signal)
      if (current._tag === 'Err')
        return current
      const closesOldCheck = effect._tag === 'Check' && effect.phase.status === 'completed' && ['cancelled', 'skipped'].includes(effect.phase.conclusion)
      if (!closesOldCheck && (current.value.headSha !== target.headSha || current.value.baseSha !== target.baseSha || current.value.state !== 'open'))
        return err({ _tag: 'Authorization', message: 'The pull request changed or closed before publication.' })
      if ((effect._tag === 'Review' || effect._tag === 'Check') && effect.headSha !== target.headSha)
        return err({ _tag: 'Authorization', message: 'The publication head does not match its workflow run.' })
    }
    else if (effect._tag === 'Review' || effect._tag === 'Reply') {
      return err({ _tag: 'Authorization', message: 'This publication requires a pinned pull request.' })
    }
    else if (target._tag === 'Issue' && (effect._tag !== 'Comment' || effect.number !== target.number)) {
      return err({ _tag: 'Authorization', message: 'The publication leaves its workflow issue.' })
    }
    else if (target._tag === 'Revision' && (effect._tag !== 'Check' || effect.headSha !== target.sha)) {
      return err({ _tag: 'Authorization', message: 'The publication leaves its workflow revision.' })
    }
    const body = effect._tag === 'Check' ? effect.summary : effect.body
    if (body.length > 60_000 || (effect._tag === 'Review' && (effect.comments.length > 50 || effect.comments.some(comment => comment.body.length > 10_000 || !Number.isSafeInteger(comment.line) || comment.line < 1 || (comment.startLine !== undefined && (comment.startLine < 1 || comment.startLine > comment.line))))))
      return err({ _tag: 'Permanent', message: 'The publication exceeds GitHub content or location limits.' })
    const token = await client.auth.token(effect.repository, effect._tag === 'Check' ? 'check' : effect._tag === 'Review' || effect._tag === 'Reply' ? 'review' : 'comment', context.signal)
    return token._tag === 'Err' ? token : ok(undefined)
  }
  const reconcile: PublicationPublisher['reconcile'] = async (context) => {
    const existing = await readExisting(context)
    if (existing._tag === 'Err')
      return existing
    const match = existing.value.objects.find(object => matches(context.publication.effect, object, context, existing.value.botId))
    if (!match)
      return ok(null)
    const effect = context.publication.effect
    if (effect._tag === 'Review') {
      const comments = await client.paginate(effect.repository, `${githubRepositoryPath(effect.repository)}/pulls/${effect.number}/comments`, context.signal)
      if (comments._tag === 'Err')
        return comments
      const missing = effect.comments.filter(comment => !comments.value.some(raw => hasFinding(raw, existing.value.botId, comment.fingerprint, comment.path, effect.headSha)))
      if (missing.length > 0)
        return ok(null)
    }
    return receipt(match)
  }
  const publish: PublicationPublisher['publish'] = async (context) => {
    const permission = await authorize(context)
    if (permission._tag === 'Err')
      return permission
    const recovered = await reconcile(context)
    if (recovered._tag === 'Err')
      return recovered
    if (recovered.value !== null)
      return ok(recovered.value)
    const effect = context.publication.effect
    const root = githubRepositoryPath(effect.repository)
    const marker = publicationMarker(context.publication.id)
    let path: string
    let method: 'POST' | 'PATCH' = 'POST'
    let body: unknown
    let access: 'comment' | 'review' | 'check'
    if (effect._tag === 'Comment') {
      access = 'comment'
      const existing = await readExisting(context)
      if (existing._tag === 'Err')
        return existing
      const overview = overviewMarker(effect.namespace)
      const previous = existing.value.objects.find(raw => ownedBy(raw, existing.value.botId) && String(githubObject(raw)?.body).trimEnd().split('\n').at(-2) === overview)
      const id = githubObject(previous)?.id
      if (githubId(id)) {
        path = `${root}/issues/comments/${id}`
        method = 'PATCH'
      }
      else {
        path = `${root}/issues/${effect.number}/comments`
      }
      body = { body: bodyWith(effect.body, overview, marker) }
    }
    else if (effect._tag === 'Check') {
      access = 'check'
      const existing = await checkRuns(context)
      if (existing._tag === 'Err')
        return existing
      const previous = existing.value.find(raw => githubObject(githubObject(raw)?.app)?.id === client.auth.appId && githubObject(raw)?.external_id === `octorun:${context.run.id}` && githubObject(raw)?.name === effect.name && githubObject(raw)?.head_sha === effect.headSha)
      const id = githubObject(previous)?.id
      path = githubId(id) ? `${root}/check-runs/${id}` : `${root}/check-runs`
      method = githubId(id) ? 'PATCH' : 'POST'
      const actions = effect.phase.status === 'completed'
        ? [{ label: 'Run again', description: 'Run this workflow again.', identifier: 'rerun' }]
        : [{ label: 'Cancel', description: 'Cancel this workflow run.', identifier: 'cancel' }]
      body = { name: effect.name, head_sha: effect.headSha, external_id: `octorun:${context.run.id}`, ...effect.phase, ...(options.nativeCheckActions === true ? { actions } : {}), output: { title: effect.name.slice(0, 255), summary: effect.summary, text: marker }, ...(effect.detailsUrl === undefined ? {} : { details_url: effect.detailsUrl }) }
    }
    else if (effect._tag === 'Reply') {
      access = 'review'
      const original = await client.request(effect.repository, 'read', `${root}/pulls/comments/${effect.commentId}`, { signal: context.signal })
      if (original._tag === 'Err')
        return original
      const comment = githubObject(original.value)
      const rootId = githubId(comment?.in_reply_to_id) ? comment.in_reply_to_id : effect.commentId
      const parent = rootId === effect.commentId ? original : await client.request(effect.repository, 'read', `${root}/pulls/comments/${rootId}`, { signal: context.signal })
      if (parent._tag === 'Err')
        return parent
      const bot = await client.botIdentity(effect.repository, context.signal)
      if (bot._tag === 'Err')
        return bot
      const pullRequestUrl = String(githubObject(parent.value)?.pull_request_url)
      if (!isOctorunFinding(parent.value, bot.value.id) || !pullRequestUrl.endsWith(`${root}/pulls/${effect.number}`))
        return err({ _tag: 'Authorization', message: 'Replies require an App-owned finding in this pull request.' })
      path = `${root}/pulls/${effect.number}/comments/${rootId}/replies`
      body = { body: bodyWith(effect.body, marker) }
    }
    else {
      access = 'review'
      const bot = await client.botIdentity(effect.repository, context.signal)
      if (bot._tag === 'Err')
        return bot
      const existing = await client.paginate(effect.repository, `${root}/pulls/${effect.number}/comments`, context.signal)
      if (existing._tag === 'Err')
        return existing
      const comments = effect.comments.filter(comment => !existing.value.some(raw => hasFinding(raw, bot.value.id, comment.fingerprint, comment.path, effect.headSha)))
      path = `${root}/pulls/${effect.number}/reviews`
      body = { commit_id: effect.headSha, event: 'COMMENT', body: bodyWith(effect.body, marker), comments: comments.map(comment => ({ path: comment.path, line: comment.line, side: comment.side, ...(comment.startLine === undefined ? {} : { start_line: comment.startLine, start_side: comment.side }), body: bodyWith(comment.body, findingMarker(comment.fingerprint), marker) })) }
    }
    // Recheck current authority after reconciliation and immediately before the mutation.
    const finalPermission = await authorize(context)
    if (finalPermission._tag === 'Err')
      return finalPermission
    const response = await client.request(effect.repository, access, path, { method, body, signal: context.signal })
    return response._tag === 'Err' ? response : receipt(response.value)
  }
  return { authorize, reconcile, publish }
}
