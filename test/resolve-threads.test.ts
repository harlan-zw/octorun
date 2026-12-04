import type { GitHubAppAuth } from '../src/github-auth.ts'
import type { ReviewReport } from '../src/review.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  publishActionArtifact,
  runGitHubAction,
  writeActionArtifact,
} from '../src/action.ts'
import {
  createGitHubClient,
  findingMarker,
  publicationMarker,
} from '../src/github.ts'
import { findingFingerprint } from '../src/review.ts'
import { ok } from '../src/types.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function octorunThreadBody(text: string, fingerprint: string, publicationId = 'pub-1'): string {
  return `${text}\n\n${findingMarker(fingerprint)}\n${publicationMarker(publicationId)}`
}

function makeAuth(token = 'ghs_test_token'): GitHubAppAuth {
  return {
    appId: 7,
    async identity() {
      return ok({ id: 7, slug: 'octorun' })
    },
    async token() {
      return ok({ token, expiresAt: '2099-01-01T00:00:00.000Z', installationId: 20 })
    },
    invalidate() {},
  }
}

interface GraphQLCall {
  url: string
  query: string
  variables: Record<string, unknown> | undefined
  headers: Headers
}

function createGraphQLFetch(handler: (call: GraphQLCall) => Response | Promise<Response>) {
  const calls: GraphQLCall[] = []
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const payload = typeof init?.body === 'string'
      ? JSON.parse(init.body) as { query: string, variables?: Record<string, unknown> }
      : { query: '' }
    const call: GraphQLCall = {
      url: String(url),
      query: payload.query,
      variables: payload.variables,
      headers: new Headers(init?.headers),
    }
    calls.push(call)
    return await handler(call)
  }
  return { fetch, calls }
}

function buildActionReviewFetch(options: {
  repository: string
  pullRequestNumber: number
  headSha: string
  baseSha: string
  graphqlResponse: (payload: { query: string, variables?: Record<string, unknown> }) => Response
  relayResponse?: () => Response
  fork?: boolean
}) {
  const [owner, name] = options.repository.split('/')
  const repo = { id: 77, full_name: options.repository, default_branch: 'main', private: false, archived: false }
  const actor = { id: 21, login: 'contributor', type: 'User' }
  const graphqlCalls: Array<{ query: string, variables?: Record<string, unknown> }> = []

  const fetch: typeof globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    const parsedUrl = new URL(String(url))
    const path = parsedUrl.pathname

    if (parsedUrl.hostname !== 'api.github.com') {
      if (options.relayResponse)
        return options.relayResponse()
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    }

    if (method === 'POST' && path === '/graphql') {
      const payload = typeof init?.body === 'string'
        ? JSON.parse(init.body) as { query: string, variables?: Record<string, unknown> }
        : { query: '' }
      graphqlCalls.push(payload)
      return options.graphqlResponse(payload)
    }
    if (method === 'GET' && path === `/repos/${owner}/${name}`)
      return new Response(JSON.stringify(repo), { status: 200 })
    if (method === 'GET' && path === `/repos/${owner}/${name}/commits/main`)
      return new Response(JSON.stringify({ sha: options.baseSha }), { status: 200 })
    if (method === 'GET' && path === `/repos/${owner}/${name}/pulls/${options.pullRequestNumber}`) {
      return new Response(JSON.stringify({
        number: options.pullRequestNumber,
        title: 'Fix route allowlist',
        body: 'Fixes previous finding.',
        state: 'open',
        draft: false,
        changed_files: 1,
        updated_at: '2026-12-04T00:00:00Z',
        user: actor,
        labels: [],
        head: { sha: options.headSha, repo: options.fork ? { ...repo, id: 78, full_name: 'contributor/repo', fork: true } : repo },
        base: { sha: options.baseSha, repo },
      }), { status: 200 })
    }
    if (method === 'GET' && path === `/repos/${owner}/${name}/pulls/${options.pullRequestNumber}/files`) {
      return new Response(JSON.stringify([{
        filename: 'src/auth.ts',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch: '@@ -1,3 +1,3 @@\n export function allow(path: string) {\n-  if (path.startsWith(\'/public\')) return true\n+  if (path === \'/public\' || path.startsWith(\'/public/\')) return true\n   return false\n }\n',
      }]), { status: 200 })
    }
    if (method === 'GET' && (
      path === `/repos/${owner}/${name}/issues/${options.pullRequestNumber}/comments`
      || path === `/repos/${owner}/${name}/pulls/${options.pullRequestNumber}/reviews`
      || path === `/repos/${owner}/${name}/pulls/${options.pullRequestNumber}/comments`
    )) {
      return new Response(JSON.stringify([]), { status: 200 })
    }
    if (method === 'POST' && path === `/repos/${owner}/${name}/issues/${options.pullRequestNumber}/comments`) {
      return new Response(JSON.stringify({
        id: 1001,
        html_url: `https://github.com/${options.repository}/pull/${options.pullRequestNumber}#issuecomment-1001`,
      }), { status: 201 })
    }
    if (method === 'POST' && path === `/repos/${owner}/${name}/pulls/${options.pullRequestNumber}/reviews`) {
      return new Response(JSON.stringify({
        id: 2002,
        html_url: `https://github.com/${options.repository}/pull/${options.pullRequestNumber}#pullrequestreview-2002`,
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 })
  }

  return { fetch, graphqlCalls }
}

describe('gitHubClient.graphql', () => {
  it('resolves GraphQL URL for github.com and GitHub Enterprise /api/v3 and sends required headers', async () => {
    const publicMock = createGraphQLFetch(() => new Response(JSON.stringify({ data: { viewer: { login: 'bot' } } }), { status: 200 }))
    const publicClient = createGitHubClient({ auth: makeAuth('tok-public'), fetch: publicMock.fetch })
    const res1 = await publicClient.graphql!('acme/repo', 'read', 'query { viewer { login } }', { n: 1 })
    expect(res1).toEqual(ok({ viewer: { login: 'bot' } }))
    expect(publicMock.calls[0]?.url).toBe('https://api.github.com/graphql')
    expect(publicMock.calls[0]?.headers.get('authorization')).toBe('Bearer tok-public')
    expect(publicMock.calls[0]?.headers.get('accept')).toBe('application/vnd.github+json')
    expect(publicMock.calls[0]?.headers.get('content-type')).toBe('application/json')
    expect(publicMock.calls[0]?.headers.get('user-agent')).toBe('octorun')
    expect(publicMock.calls[0]?.variables).toEqual({ n: 1 })

    const gheMock = createGraphQLFetch(() => new Response(JSON.stringify({ data: { ok: true } }), { status: 200 }))
    const gheClient = createGitHubClient({ auth: makeAuth('tok-ghe'), apiUrl: 'https://ghe.example.com/api/v3/', fetch: gheMock.fetch })
    const res2 = await gheClient.graphql!('acme/repo', 'review', 'query { viewer { login } }')
    expect(res2).toEqual(ok({ ok: true }))
    expect(gheMock.calls[0]?.url).toBe('https://ghe.example.com/api/graphql')
  })

  it('validates repository names and classifies GraphQL and HTTP errors accurately', async () => {
    const mock = createGraphQLFetch(() => new Response(JSON.stringify({ data: {} }), { status: 200 }))
    const client = createGitHubClient({ auth: makeAuth(), fetch: mock.fetch })

    const invalidRepo = await client.graphql!('invalid-repo-name', 'read', 'query { viewer { login } }')
    expect(invalidRepo._tag).toBe('Err')
    if (invalidRepo._tag === 'Err')
      expect(invalidRepo.error._tag).toBe('Configuration')
    expect(mock.calls).toHaveLength(0)

    const forbiddenClient = createGitHubClient({
      auth: makeAuth(),
      fetch: createGraphQLFetch(() => new Response(JSON.stringify({
        errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }],
      }), { status: 200 })).fetch,
    })
    const forbidden = await forbiddenClient.graphql!('acme/repo', 'review', 'mutation { resolveReviewThread }')
    expect(forbidden._tag).toBe('Err')
    if (forbidden._tag === 'Err')
      expect(forbidden.error._tag).toBe('Authorization')

    const rateLimitClient = createGitHubClient({
      auth: makeAuth(),
      fetch: createGraphQLFetch(() => new Response(JSON.stringify({
        errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }],
      }), { status: 200 })).fetch,
    })
    const rateLimited = await rateLimitClient.graphql!('acme/repo', 'read', 'query { viewer { login } }')
    expect(rateLimited._tag).toBe('Err')
    if (rateLimited._tag === 'Err')
      expect(rateLimited.error._tag).toBe('Capacity')

    const permanentClient = createGitHubClient({
      auth: makeAuth(),
      fetch: createGraphQLFetch(() => new Response(JSON.stringify({
        errors: [{ type: 'NOT_FOUND', message: 'Could not resolve thread ID' }],
      }), { status: 200 })).fetch,
    })
    const permanent = await permanentClient.graphql!('acme/repo', 'review', 'mutation { resolveReviewThread }')
    expect(permanent._tag).toBe('Err')
    if (permanent._tag === 'Err')
      expect(permanent.error._tag).toBe('Permanent')

    const http403Client = createGitHubClient({
      auth: makeAuth(),
      fetch: createGraphQLFetch(() => new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 })).fetch,
    })
    const http403 = await http403Client.graphql!('acme/repo', 'review', 'mutation { resolveReviewThread }')
    expect(http403._tag).toBe('Err')
    if (http403._tag === 'Err')
      expect(http403.error._tag).toBe('Authorization')
  })
})

const headSha = 'a'.repeat(40)
const baseSha = 'b'.repeat(40)
const existingFingerprint = findingFingerprint({ path: 'src/auth.ts', side: 'RIGHT', evidence: 'unsafe()' })

function cleanReport(): ReviewReport {
  return {
    headSha,
    baseSha,
    scope: { _tag: 'Full', reason: 'initial' },
    coverage: 'complete',
    outcome: 'clean',
    findings: [],
    fingerprints: [],
    repeated: 0,
    rejected: 0,
    omittedFiles: 0,
    omittedFindings: 0,
    previousFingerprints: [existingFingerprint],
  }
}

function publicationFixture(threadHead = headSha, fork = false) {
  const resolutions: unknown[] = []
  const mock = buildActionReviewFetch({
    repository: 'acme/repo',
    pullRequestNumber: 14,
    headSha,
    baseSha,
    fork,
    relayResponse: () => new Response(JSON.stringify({ ok: true, report: cleanReport() })),
    graphqlResponse: (payload) => {
      if (payload.query.includes('reviewThreads')) {
        return new Response(JSON.stringify({ data: { repository: { pullRequest: {
          headRefOid: threadHead,
          baseRefOid: baseSha,
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{
              id: 'PRRT_existing',
              isResolved: false,
              path: 'src/auth.ts',
              comments: { nodes: [{
                body: octorunThreadBody('Existing defect', existingFingerprint),
                author: { login: 'github-actions' },
                databaseId: 501,
                originalCommit: { oid: threadHead },
                commit: { oid: threadHead },
              }] },
            }],
          },
        } } } }))
      }
      resolutions.push(payload)
      return new Response(JSON.stringify({ data: { resolveReviewThread: { thread: {
        id: payload.variables?.threadId,
        isResolved: true,
      } } } }))
    },
  })
  return { ...mock, resolutions }
}

async function publishReport(report: ReviewReport, fixture: ReturnType<typeof publicationFixture>) {
  const dir = await mkdtemp(join(tmpdir(), 'octorun-resolution-boundary-'))
  dirs.push(dir)
  const artifactPath = join(dir, 'review.json')
  expect(await writeActionArtifact(artifactPath, {
    repository: 'acme/repo',
    pullRequestNumber: 14,
    headSha,
    baseSha,
    report,
  })).toMatchObject({ _tag: 'Ok' })
  const result = await publishActionArtifact({
    artifactPath,
    token: 'fixture-token',
    expectedRepository: 'acme/repo',
    fetch: fixture.fetch,
  })
  expect(result).toMatchObject({ _tag: 'Ok', value: { published: true } })
}

describe('review publication preserves existing findings', () => {
  it('does not let a schema-valid fork artifact resolve an existing thread', async () => {
    const fixture = publicationFixture(headSha, true)
    await publishReport(cleanReport(), fixture)
    expect(fixture.resolutions).toEqual([])
  })

  it.each(['direct', 'job'] as const)('keeps unchanged findings open after an empty %s review', async (mode) => {
    const fixture = publicationFixture()
    const result = await runGitHubAction({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      token: 'fixture-token',
      full: true,
      postToGitHub: true,
      fetch: fixture.fetch,
      ...(mode === 'job'
        ? { relayUrl: 'https://relay.example.net', relayToken: 'fixture-relay', relayMode: 'job' as const }
        : { provider: {
            id: 'empty-provider',
            async generate() {
              return ok({ text: JSON.stringify({ findings: [] }), usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 } })
            },
          } }),
    })
    expect(result).toMatchObject({ _tag: 'Ok', value: {
      published: true,
      report: { headSha, baseSha, coverage: 'complete', findings: [] },
    } })
    expect(fixture.resolutions).toEqual([])
  })

  it.each(['gate', 'direction', 'ignored path'])('keeps unassessed findings open after %s exclusion', async (reason) => {
    const fixture = publicationFixture()
    const report = cleanReport()
    if (reason !== 'ignored path') {
      report.plan = {
        checksRun: reason === 'direction' ? ['direction'] : [],
        skippedByGate: reason === 'gate',
        skipReason: reason === 'gate' ? 'No detailed review required.' : null,
        shortCircuitedByDirection: reason === 'direction',
        mergeProofEligible: false,
      }
    }
    // An ignored path is absent from the report, with no assessment provenance.
    await publishReport(report, fixture)
    expect(fixture.resolutions).toEqual([])
  })

  it('does not resolve a newer-head thread returned after older review publication', async () => {
    const fixture = publicationFixture('c'.repeat(40))
    await publishReport(cleanReport(), fixture)
    expect(fixture.resolutions).toEqual([])
  })
})
