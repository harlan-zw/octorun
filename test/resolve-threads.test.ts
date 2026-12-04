import type { GitHubAppAuth } from '../src/github-auth.ts'
import type { ReviewReport } from '../src/review.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createStaticTokenGitHubClient,
  publishActionArtifact,
  runGitHubAction,
  writeActionArtifact,
} from '../src/action.ts'
import {
  createGitHubClient,
  findingMarker,
  publicationMarker,
  resolveFixedOctorunThreads,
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
        head: { sha: options.headSha, repo },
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

describe('resolveFixedOctorunThreads', () => {
  it('resolves fixed Octorun threads on Full + complete reviews while keeping active, human, CodeRabbit, and already-resolved threads untouched', async () => {
    const fixedFp = findingFingerprint({ path: 'src/auth.ts', side: 'RIGHT', evidence: 'startsWith("/public")' })
    const activeFp = findingFingerprint({ path: 'src/db.ts', side: 'RIGHT', evidence: 'SELECT * FROM ' })
    const resolvedThreadIds: string[] = []

    const mock = createGraphQLFetch((call) => {
      if (call.query.includes('reviewThreads')) {
        return new Response(JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    // Fixed Octorun thread — GraphQL login 'github-actions' matches REST 'github-actions[bot]'
                    {
                      id: 'PRRT_fixed_1',
                      isResolved: false,
                      path: 'src/auth.ts',
                      comments: {
                        nodes: [{
                          body: octorunThreadBody('Prefix allowlist bypass', fixedFp, 'pub-old'),
                          author: { login: 'github-actions' },
                          databaseId: 101,
                        }],
                      },
                    },
                    // Still-active Octorun thread — must remain open
                    {
                      id: 'PRRT_active_2',
                      isResolved: false,
                      path: 'src/db.ts',
                      comments: {
                        nodes: [{
                          body: octorunThreadBody('SQL injection risk', activeFp, 'pub-old'),
                          author: { login: 'github-actions' },
                          databaseId: 102,
                        }],
                      },
                    },
                    // Already-resolved Octorun thread — must NOT be mutated
                    {
                      id: 'PRRT_already_resolved_3',
                      isResolved: true,
                      path: 'src/auth.ts',
                      comments: {
                        nodes: [{
                          body: octorunThreadBody('Old resolved finding', fixedFp, 'pub-0'),
                          author: { login: 'github-actions' },
                          databaseId: 103,
                        }],
                      },
                    },
                    // Human review thread — even if it quotes markers, author is not the bot
                    {
                      id: 'PRRT_human_4',
                      isResolved: false,
                      path: 'src/auth.ts',
                      comments: {
                        nodes: [{
                          body: octorunThreadBody('Can we rename this helper?', fixedFp, 'pub-spoof'),
                          author: { login: 'alice' },
                          databaseId: 104,
                        }],
                      },
                    },
                    // CodeRabbit review thread — different bot login and no Octorun markers
                    {
                      id: 'PRRT_coderabbit_5',
                      isResolved: false,
                      path: 'src/auth.ts',
                      comments: {
                        nodes: [{
                          body: 'Consider simplifying this condition.\n\n<!-- coderabbit:comment -->',
                          author: { login: 'coderabbitai' },
                          databaseId: 105,
                        }],
                      },
                    },
                    // Same bot login but without Octorun markers (e.g., another GitHub Actions workflow)
                    {
                      id: 'PRRT_other_action_6',
                      isResolved: false,
                      path: 'src/auth.ts',
                      comments: {
                        nodes: [{
                          body: 'Lint warning from another workflow',
                          author: { login: 'github-actions' },
                          databaseId: 106,
                        }],
                      },
                    },
                  ],
                },
              },
            },
          },
        }), { status: 200 })
      }
      if (call.query.includes('resolveReviewThread')) {
        const threadId = String(call.variables?.threadId ?? '')
        resolvedThreadIds.push(threadId)
        return new Response(JSON.stringify({
          data: {
            resolveReviewThread: {
              thread: { id: threadId, isResolved: true },
            },
          },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ errors: [{ message: 'Unexpected query' }] }), { status: 400 })
    })

    const client = createStaticTokenGitHubClient({ token: 'ghs_test', fetch: mock.fetch })
    const result = await resolveFixedOctorunThreads({
      client,
      repository: 'acme/repo',
      pullRequestNumber: 14,
      activeFingerprints: [activeFp],
      coverage: 'complete',
      scope: { _tag: 'Full' },
    })

    expect(result).toEqual(ok({ resolved: 1, skipped: 1 }))
    expect(resolvedThreadIds).toEqual(['PRRT_fixed_1'])
  })

  it('on Incremental + complete resolves ONLY threads on changedPaths and leaves untouched files open', async () => {
    const changedFp = findingFingerprint({ path: 'src/changed.ts', side: 'RIGHT', evidence: 'bugA()' })
    const untouchedFp = findingFingerprint({ path: 'src/untouched.ts', side: 'RIGHT', evidence: 'bugB()' })
    const resolvedThreadIds: string[] = []

    const mock = createGraphQLFetch((call) => {
      if (call.query.includes('reviewThreads')) {
        return new Response(JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: 'PRRT_changed',
                      isResolved: false,
                      path: 'src/changed.ts',
                      comments: {
                        nodes: [{
                          body: octorunThreadBody('Fixed bug in changed file', changedFp),
                          author: { login: 'github-actions' },
                          databaseId: 201,
                        }],
                      },
                    },
                    {
                      id: 'PRRT_untouched',
                      isResolved: false,
                      path: 'src/untouched.ts',
                      comments: {
                        nodes: [{
                          body: octorunThreadBody('Existing finding in untouched file', untouchedFp),
                          author: { login: 'github-actions' },
                          databaseId: 202,
                        }],
                      },
                    },
                  ],
                },
              },
            },
          },
        }), { status: 200 })
      }
      const threadId = String(call.variables?.threadId ?? '')
      resolvedThreadIds.push(threadId)
      return new Response(JSON.stringify({
        data: { resolveReviewThread: { thread: { id: threadId, isResolved: true } } },
      }), { status: 200 })
    })

    const client = createStaticTokenGitHubClient({ token: 'ghs_test', fetch: mock.fetch })
    const result = await resolveFixedOctorunThreads({
      client,
      repository: 'acme/repo',
      pullRequestNumber: 14,
      activeFingerprints: [],
      coverage: 'complete',
      scope: { _tag: 'Incremental', changedPaths: ['src/changed.ts'] },
    })

    expect(result).toEqual(ok({ resolved: 1, skipped: 1 }))
    expect(resolvedThreadIds).toEqual(['PRRT_changed'])
  })

  it('makes ZERO GraphQL calls and resolves nothing when coverage is incomplete', async () => {
    const mock = createGraphQLFetch(() => {
      throw new Error('GraphQL must not be called when coverage is incomplete')
    })
    const client = createStaticTokenGitHubClient({ token: 'ghs_test', fetch: mock.fetch })
    const result = await resolveFixedOctorunThreads({
      client,
      repository: 'acme/repo',
      pullRequestNumber: 14,
      activeFingerprints: [],
      coverage: 'incomplete',
      scope: { _tag: 'Full' },
    })

    expect(result).toEqual(ok({ resolved: 0, skipped: 0 }))
    expect(mock.calls).toHaveLength(0)
  })

  it('paginates across 2 pages of reviewThreads and resolves fixed threads from both pages', async () => {
    const fpPage1 = findingFingerprint({ path: 'src/a.ts', side: 'RIGHT', evidence: 'issueA()' })
    const fpPage2 = findingFingerprint({ path: 'src/b.ts', side: 'RIGHT', evidence: 'issueB()' })
    const cursors: Array<unknown> = []
    const resolvedThreadIds: string[] = []

    const mock = createGraphQLFetch((call) => {
      if (call.query.includes('reviewThreads')) {
        cursors.push(call.variables?.cursor ?? null)
        if (!call.variables?.cursor) {
          return new Response(JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: true, endCursor: 'CURSOR_PAGE_2' },
                    nodes: [{
                      id: 'PRRT_page1',
                      isResolved: false,
                      path: 'src/a.ts',
                      comments: {
                        nodes: [{
                          body: octorunThreadBody('Page 1 finding', fpPage1),
                          author: { login: 'github-actions' },
                          databaseId: 301,
                        }],
                      },
                    }],
                  },
                },
              },
            },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [{
                    id: 'PRRT_page2',
                    isResolved: false,
                    path: 'src/b.ts',
                    comments: {
                      nodes: [{
                        body: octorunThreadBody('Page 2 finding', fpPage2),
                        author: { login: 'github-actions' },
                        databaseId: 302,
                      }],
                    },
                  }],
                },
              },
            },
          },
        }), { status: 200 })
      }
      const threadId = String(call.variables?.threadId ?? '')
      resolvedThreadIds.push(threadId)
      return new Response(JSON.stringify({
        data: { resolveReviewThread: { thread: { id: threadId, isResolved: true } } },
      }), { status: 200 })
    })

    const client = createStaticTokenGitHubClient({ token: 'ghs_test', fetch: mock.fetch })
    const result = await resolveFixedOctorunThreads({
      client,
      repository: 'acme/repo',
      pullRequestNumber: 14,
      activeFingerprints: [],
      coverage: 'complete',
      scope: { _tag: 'Full' },
    })

    expect(cursors).toEqual([null, 'CURSOR_PAGE_2'])
    expect(result).toEqual(ok({ resolved: 2, skipped: 0 }))
    expect(resolvedThreadIds).toEqual(['PRRT_page1', 'PRRT_page2'])
  })

  it('returns a non-fatal warning on GraphQL Authorization / 403 errors', async () => {
    const fixedFp = findingFingerprint({ path: 'src/auth.ts', side: 'RIGHT', evidence: 'bad()' })

    const query403Mock = createGraphQLFetch(() => new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 }))
    const query403Client = createStaticTokenGitHubClient({ token: 'ghs_ro', fetch: query403Mock.fetch })
    const query403 = await resolveFixedOctorunThreads({
      client: query403Client,
      repository: 'acme/repo',
      pullRequestNumber: 14,
      activeFingerprints: [],
      coverage: 'complete',
      scope: { _tag: 'Full' },
    })
    expect(query403._tag).toBe('Ok')
    if (query403._tag === 'Ok') {
      expect(query403.value.resolved).toBe(0)
      expect(query403.value.warning).toContain('403')
    }

    const mutationForbiddenMock = createGraphQLFetch((call) => {
      if (call.query.includes('reviewThreads')) {
        return new Response(JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [{
                    id: 'PRRT_blocked',
                    isResolved: false,
                    path: 'src/auth.ts',
                    comments: {
                      nodes: [{
                        body: octorunThreadBody('Fixed finding', fixedFp),
                        author: { login: 'github-actions' },
                        databaseId: 401,
                      }],
                    },
                  }],
                },
              },
            },
          },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }],
      }), { status: 200 })
    })
    const mutationClient = createStaticTokenGitHubClient({ token: 'ghs_limited', fetch: mutationForbiddenMock.fetch })
    const mutationRes = await resolveFixedOctorunThreads({
      client: mutationClient,
      repository: 'acme/repo',
      pullRequestNumber: 14,
      activeFingerprints: [],
      coverage: 'complete',
      scope: { _tag: 'Full' },
    })
    expect(mutationRes._tag).toBe('Ok')
    if (mutationRes._tag === 'Ok') {
      expect(mutationRes.value.resolved).toBe(0)
      expect(mutationRes.value.warning).toContain('Resource not accessible by integration')
    }
  })

  it('wires thread resolution into publishActionArtifact and runGitHubAction without failing on GraphQL 403', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'octorun-resolve-action-'))
    dirs.push(dir)
    const artifactPath = join(dir, 'review.json')
    const headSha = 'a'.repeat(40)
    const baseSha = 'b'.repeat(40)
    const fixedFp = findingFingerprint({ path: 'src/auth.ts', side: 'RIGHT', evidence: 'startsWith("/public")' })

    const cleanReport: ReviewReport = {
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
      previousFingerprints: [fixedFp],
    }

    const written = await writeActionArtifact(artifactPath, {
      repository: 'acme/repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
      report: cleanReport,
    })
    expect(written._tag).toBe('Ok')

    // 1. Fork-safe publishActionArtifact resolves the fixed thread and sets resolvedThreads: 1
    const forkSafeMock = buildActionReviewFetch({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
      graphqlResponse: (payload) => {
        if (payload.query.includes('reviewThreads')) {
          return new Response(JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{
                      id: 'PRRT_fixed_fork',
                      isResolved: false,
                      path: 'src/auth.ts',
                      comments: {
                        nodes: [{
                          body: octorunThreadBody('Old prefix bug', fixedFp),
                          author: { login: 'github-actions' },
                          databaseId: 501,
                        }],
                      },
                    }],
                  },
                },
              },
            },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          data: { resolveReviewThread: { thread: { id: payload.variables?.threadId, isResolved: true } } },
        }), { status: 200 })
      },
    })

    const forkSafeOutcome = await publishActionArtifact({
      artifactPath,
      token: 'ghs_trusted',
      expectedRepository: 'acme/repo',
      fetch: forkSafeMock.fetch,
    })
    expect(forkSafeOutcome._tag).toBe('Ok')
    if (forkSafeOutcome._tag === 'Ok') {
      expect(forkSafeOutcome.value.published).toBe(true)
      expect(forkSafeOutcome.value.resolvedThreads).toBe(1)
    }

    // 2. Fork-safe publishActionArtifact succeeds even if GraphQL returns HTTP 403
    const forbiddenForkSafeMock = buildActionReviewFetch({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
      graphqlResponse: () => new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 }),
    })
    const forbiddenForkSafe = await publishActionArtifact({
      artifactPath,
      token: 'ghs_limited',
      expectedRepository: 'acme/repo',
      fetch: forbiddenForkSafeMock.fetch,
    })
    expect(forbiddenForkSafe._tag).toBe('Ok')
    if (forbiddenForkSafe._tag === 'Ok') {
      expect(forbiddenForkSafe.value.published).toBe(true)
      expect(forbiddenForkSafe.value.resolvedThreads).toBeUndefined()
    }

    // 3. runGitHubAction Job-Dispatch mode resolves fixed thread and reports resolvedThreads: 1
    const jobDispatchMock = buildActionReviewFetch({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
      relayResponse: () => new Response(JSON.stringify({ ok: true, report: cleanReport }), { status: 200 }),
      graphqlResponse: (payload) => {
        if (payload.query.includes('reviewThreads')) {
          return new Response(JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{
                      id: 'PRRT_fixed_job',
                      isResolved: false,
                      path: 'src/auth.ts',
                      comments: {
                        nodes: [{
                          body: octorunThreadBody('Old prefix bug', fixedFp),
                          author: { login: 'github-actions' },
                          databaseId: 502,
                        }],
                      },
                    }],
                  },
                },
              },
            },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          data: { resolveReviewThread: { thread: { id: payload.variables?.threadId, isResolved: true } } },
        }), { status: 200 })
      },
    })
    const jobOutcome = await runGitHubAction({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      token: 'ghs_job',
      relayUrl: 'https://relay.example.net',
      relayToken: 'oct_client_token',
      relayMode: 'job',
      postToGitHub: true,
      fetch: jobDispatchMock.fetch,
    })
    expect(jobOutcome._tag).toBe('Ok')
    if (jobOutcome._tag === 'Ok') {
      expect(jobOutcome.value.published).toBe(true)
      expect(jobOutcome.value.resolvedThreads).toBe(1)
    }

    // 4. runGitHubAction direct mode resolves fixed thread and survives GraphQL 403
    const directMock = buildActionReviewFetch({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
      graphqlResponse: (payload) => {
        if (payload.query.includes('reviewThreads')) {
          return new Response(JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{
                      id: 'PRRT_fixed_direct',
                      isResolved: false,
                      path: 'src/auth.ts',
                      comments: {
                        nodes: [{
                          body: octorunThreadBody('Old prefix bug', fixedFp),
                          author: { login: 'github-actions' },
                          databaseId: 503,
                        }],
                      },
                    }],
                  },
                },
              },
            },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          data: { resolveReviewThread: { thread: { id: payload.variables?.threadId, isResolved: true } } },
        }), { status: 200 })
      },
    })
    const directOutcome = await runGitHubAction({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      token: 'ghs_direct',
      postToGitHub: true,
      fetch: directMock.fetch,
      provider: {
        id: 'mock-clean',
        async generate() {
          return ok({ text: JSON.stringify({ findings: [] }), usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 } })
        },
      },
    })
    expect(directOutcome._tag).toBe('Ok')
    if (directOutcome._tag === 'Ok') {
      expect(directOutcome.value.published).toBe(true)
      expect(directOutcome.value.resolvedThreads).toBe(1)
    }

    const directForbiddenMock = buildActionReviewFetch({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
      graphqlResponse: () => new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 }),
    })
    const directForbiddenOutcome = await runGitHubAction({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      token: 'ghs_direct_limited',
      postToGitHub: true,
      fetch: directForbiddenMock.fetch,
      provider: {
        id: 'mock-clean',
        async generate() {
          return ok({ text: JSON.stringify({ findings: [] }), usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 } })
        },
      },
    })
    expect(directForbiddenOutcome._tag).toBe('Ok')
    if (directForbiddenOutcome._tag === 'Ok') {
      expect(directForbiddenOutcome.value.published).toBe(true)
      expect(directForbiddenOutcome.value.resolvedThreads).toBeUndefined()
    }
  })
})
