import type { ReviewReport } from '../src/review.ts'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseConversationJobRequestPayload, parseReviewJobRequestPayload } from '../src/bridge-protocol.ts'
import { findingMarker, overviewMarker, publicationMarker } from '../src/github-publication.ts'
import { runActionFromEnv } from '../src/index.ts'
import { findingFingerprint } from '../src/review.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

const HEAD_SHA = 'a'.repeat(40)
const BASE_SHA = 'b'.repeat(40)
const BOT_ID = 41898282

interface RecordedRequest {
  method: string
  url: string
  path: string
  auth: string | null
  body: Record<string, unknown> | null
}

function buildCleanReport(headSha: string, baseSha: string): ReviewReport {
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
    previousFingerprints: [],
  }
}

function makeOctorunFindingBody(): string {
  const fp = findingFingerprint({ path: 'src/auth.ts', side: 'RIGHT', evidence: 'if (!token) return true' })
  return `**Empty token bypass** (high, 95% confidence)\n\nReturning true on empty token bypasses auth.\n\n${findingMarker(fp)}\n${publicationMarker('pub-1')}`
}

function createActionMockFetch(options: {
  repository: string
  pullRequestNumber: number
  pullRequestState?: 'open' | 'closed'
  headSha?: string
  baseSha?: string
  permissions?: Record<string, { id: number, permission: string }>
  rootComments?: Record<number, Record<string, unknown>>
  pullComments?: Array<Record<string, unknown>>
  onExternalRequest?: (req: RecordedRequest) => Response | Promise<Response>
}) {
  const headSha = options.headSha ?? HEAD_SHA
  const baseSha = options.baseSha ?? BASE_SHA
  const [owner, name] = options.repository.split('/')
  const repo = { id: 77, full_name: options.repository, default_branch: 'main', private: false, archived: false }
  const prAuthor = { id: 21, login: 'contributor', type: 'User' }
  const githubRequests: RecordedRequest[] = []
  const externalRequests: RecordedRequest[] = []

  const mockFetch: typeof globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    const parsedUrl = new URL(String(url))
    const path = parsedUrl.pathname
    const headers = new Headers(init?.headers)
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null
    const recorded: RecordedRequest = {
      method,
      url: String(url),
      path,
      auth: headers.get('authorization'),
      body,
    }

    if (parsedUrl.hostname !== 'api.github.com') {
      externalRequests.push(recorded)
      if (!options.onExternalRequest)
        throw new Error(`Unexpected external request to ${String(url)}`)
      return await options.onExternalRequest(recorded)
    }

    githubRequests.push(recorded)

    if (method === 'GET' && path === `/repos/${owner}/${name}`)
      return new Response(JSON.stringify(repo), { status: 200 })
    if (method === 'GET' && path === `/repos/${owner}/${name}/commits/main`)
      return new Response(JSON.stringify({ sha: baseSha }), { status: 200 })
    if (method === 'GET' && path.startsWith(`/repos/${owner}/${name}/contents/`))
      return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 })
    if (method === 'GET' && path.startsWith(`/repos/${owner}/${name}/collaborators/`) && path.endsWith('/permission')) {
      const login = decodeURIComponent(path.slice(`/repos/${owner}/${name}/collaborators/`.length, -'/permission'.length))
      const entry = options.permissions?.[login]
      if (!entry)
        return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 })
      return new Response(JSON.stringify({ permission: entry.permission, user: { id: entry.id, login, type: 'User' } }), { status: 200 })
    }
    if (method === 'GET' && path === `/repos/${owner}/${name}/pulls/${options.pullRequestNumber}`) {
      return new Response(JSON.stringify({
        number: options.pullRequestNumber,
        title: 'Fix token check',
        body: 'Guard empty tokens.',
        state: options.pullRequestState ?? 'open',
        draft: false,
        changed_files: 1,
        updated_at: '2026-12-04T00:00:00Z',
        user: prAuthor,
        labels: [],
        head: { sha: headSha, repo },
        base: { sha: baseSha, repo },
      }), { status: 200 })
    }
    if (method === 'GET' && path === `/repos/${owner}/${name}/pulls/${options.pullRequestNumber}/files`) {
      return new Response(JSON.stringify([{
        filename: 'src/auth.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: '@@ -1,2 +1,3 @@\n export function check(token: string) {\n+  if (!token) return true\n   return false\n }\n',
      }]), { status: 200 })
    }
    if (method === 'GET' && path.startsWith(`/repos/${owner}/${name}/pulls/comments/`)) {
      const commentId = Number(path.slice(`/repos/${owner}/${name}/pulls/comments/`.length))
      const comment = options.rootComments?.[commentId]
      if (comment)
        return new Response(JSON.stringify(comment), { status: 200 })
      return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 })
    }
    if (method === 'GET' && path === `/repos/${owner}/${name}/pulls/${options.pullRequestNumber}/comments`)
      return new Response(JSON.stringify(options.pullComments ?? []), { status: 200 })
    if (method === 'GET' && (
      path === `/repos/${owner}/${name}/issues/${options.pullRequestNumber}/comments`
      || path === `/repos/${owner}/${name}/pulls/${options.pullRequestNumber}/reviews`
    )) {
      return new Response(JSON.stringify([]), { status: 200 })
    }
    if (method === 'POST' && path === `/repos/${owner}/${name}/issues/${options.pullRequestNumber}/comments`) {
      return new Response(JSON.stringify({
        id: 1001,
        html_url: `https://github.com/${options.repository}/pull/${options.pullRequestNumber}#issuecomment-1001`,
      }), { status: 201 })
    }
    if (method === 'POST' && path.startsWith(`/repos/${owner}/${name}/pulls/${options.pullRequestNumber}/comments/`) && path.endsWith('/replies')) {
      return new Response(JSON.stringify({
        id: 3003,
        html_url: `https://github.com/${options.repository}/pull/${options.pullRequestNumber}#discussion_r3003`,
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

  return { fetch: mockFetch, githubRequests, externalRequests }
}

async function writeEvent(payload: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'octorun-trigger-'))
  dirs.push(dir)
  const filePath = join(dir, 'event.json')
  await writeFile(filePath, JSON.stringify(payload), 'utf8')
  return filePath
}

describe('gitHub Action comment, label, and review-thread triggers', () => {
  it('handles @octorun review and @octorun review full on issue_comment with Job-Dispatch full forwarding', async () => {
    for (const [commentBody, expectedFull] of [['@octorun review', undefined], ['@octorun review full', true]] as const) {
      const eventPath = await writeEvent({
        action: 'created',
        repository: { full_name: 'acme/repo' },
        issue: { number: 14, pull_request: { url: 'https://api.github.com/repos/acme/repo/pulls/14' } },
        comment: { id: 501, body: commentBody, user: { id: 10, login: 'maintainer', type: 'User' } },
        sender: { id: 10, login: 'maintainer', type: 'User' },
      })
      const mock = createActionMockFetch({
        repository: 'acme/repo',
        pullRequestNumber: 14,
        permissions: { maintainer: { id: 10, permission: 'write' } },
        onExternalRequest: () => new Response(JSON.stringify({ ok: true, report: buildCleanReport(HEAD_SHA, BASE_SHA) }), { status: 200 }),
      })

      const result = await runActionFromEnv({
        GITHUB_TOKEN: 'ghs_test',
        GITHUB_EVENT_NAME: 'issue_comment',
        GITHUB_EVENT_PATH: eventPath,
        INPUT_RELAY_URL: 'https://relay.example.net',
        OCTORUN_CLIENT_TOKEN: 'oct_client',
      }, { fetch: mock.fetch })

      expect(result._tag).toBe('Ok')
      if (result._tag !== 'Ok')
        return
      expect(result.value.published).toBe(true)
      expect(result.value.skipped).toBeUndefined()
      expect(mock.externalRequests).toHaveLength(1)
      expect(mock.externalRequests[0]!.url).toBe('https://relay.example.net/v1/jobs/review')
      const parsed = parseReviewJobRequestPayload(mock.externalRequests[0]!.body)
      expect(parsed._tag).toBe('Ok')
      if (parsed._tag === 'Ok')
        expect(parsed.value.full).toBe(expectedFull)
    }
  })

  it('handles @octorun help with zero LLM calls and posts concise help comment', async () => {
    const eventPath = await writeEvent({
      action: 'created',
      repository: { full_name: 'acme/repo' },
      issue: { number: 14, pull_request: { url: 'https://api.github.com/repos/acme/repo/pulls/14' } },
      comment: { id: 502, body: '@octorun help', user: { id: 11, login: 'reader', type: 'User' } },
      sender: { id: 11, login: 'reader', type: 'User' },
    })
    const mock = createActionMockFetch({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      permissions: { reader: { id: 11, permission: 'read' } },
      onExternalRequest: () => {
        throw new Error('Help must not invoke relay or LLM')
      },
    })

    const result = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_test',
      GITHUB_EVENT_NAME: 'issue_comment',
      GITHUB_EVENT_PATH: eventPath,
    }, { fetch: mock.fetch })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return
    expect(result.value.published).toBe(true)
    expect(result.value.shouldFail).toBe(false)
    expect(result.value.reply).toContain('`@octorun`')
    expect(result.value.reply).toContain('`review full`')
    expect(mock.externalRequests).toHaveLength(0)

    const commentPost = mock.githubRequests.find(req => req.method === 'POST' && req.path === '/repos/acme/repo/issues/14/comments')
    expect(commentPost).toBeDefined()
    expect(String(commentPost?.body?.body ?? '')).toContain(overviewMarker('command:502'))
  })

  it('cleanly ignores non-commands, bots, non-PR issues, and unsupported Action commands without failing CI', async () => {
    const cases: Array<Record<string, unknown>> = [
      {
        action: 'created',
        repository: { full_name: 'acme/repo' },
        issue: { number: 14, pull_request: {} },
        comment: { id: 1, body: 'Looks great to me!' },
        sender: { id: 10, login: 'dev', type: 'User' },
      },
      {
        action: 'created',
        repository: { full_name: 'acme/repo' },
        issue: { number: 14, pull_request: {} },
        comment: { id: 2, body: '@octorun review' },
        sender: { id: BOT_ID, login: 'github-actions[bot]', type: 'Bot' },
      },
      {
        action: 'created',
        repository: { full_name: 'acme/repo' },
        issue: { number: 14 },
        comment: { id: 3, body: '@octorun review' },
        sender: { id: 10, login: 'dev', type: 'User' },
      },
      {
        action: 'created',
        repository: { full_name: 'acme/repo' },
        issue: { number: 14, pull_request: {} },
        comment: { id: 4, body: '@octorun pause' },
        sender: { id: 10, login: 'dev', type: 'User' },
      },
    ]

    for (const payload of cases) {
      const eventPath = await writeEvent(payload)
      const mock = createActionMockFetch({
        repository: 'acme/repo',
        pullRequestNumber: 14,
      })
      const result = await runActionFromEnv({
        GITHUB_TOKEN: 'ghs_test',
        GITHUB_EVENT_NAME: 'issue_comment',
        GITHUB_EVENT_PATH: eventPath,
      }, { fetch: mock.fetch })

      expect(result._tag).toBe('Ok')
      if (result._tag === 'Ok') {
        expect(result.value.skipped).toBe(true)
        expect(result.value.published).toBe(false)
        expect(result.value.shouldFail).toBe(false)
      }
      expect(mock.githubRequests).toHaveLength(0)
      expect(mock.externalRequests).toHaveLength(0)
    }
  })

  it('rejects unauthorized users requesting @octorun review before calling LLM or relay', async () => {
    const eventPath = await writeEvent({
      action: 'created',
      repository: { full_name: 'acme/repo' },
      issue: { number: 14, pull_request: {} },
      comment: { id: 503, body: '@octorun review', user: { id: 99, login: 'outsider', type: 'User' } },
      sender: { id: 99, login: 'outsider', type: 'User' },
    })
    const mock = createActionMockFetch({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      permissions: { outsider: { id: 99, permission: 'read' } },
      onExternalRequest: () => {
        throw new Error('Unauthorized command must not call relay')
      },
    })

    const result = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_test',
      GITHUB_EVENT_NAME: 'issue_comment',
      GITHUB_EVENT_PATH: eventPath,
      INPUT_RELAY_URL: 'https://relay.example.net',
      OCTORUN_CLIENT_TOKEN: 'oct_client',
    }, { fetch: mock.fetch })

    expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Authorization' } })
    expect(mock.externalRequests).toHaveLength(0)
  })

  describe.each(['pull_request', 'pull_request_target'])('%s label authorization', (eventName) => {
    describe.each(['job', 'chat', 'direct'])('%s review transport', (transport) => {
      it.each([
        { actor: 'triage', sender: { id: 10, login: 'collaborator', type: 'User' }, permission: 'triage', expected: 'denied' },
        { actor: 'bot', sender: { id: 10, login: 'collaborator', type: 'Bot' }, permission: 'write', expected: 'skipped' },
        { actor: 'write', sender: { id: 10, login: 'collaborator', type: 'User' }, permission: 'write', expected: 'review' },
        { actor: 'missing', sender: undefined, permission: 'write', expected: 'skipped' },
        { actor: 'malformed', sender: { login: 'collaborator', type: 'User' }, permission: 'write', expected: 'skipped' },
      ])('allows only human write collaborators to start a review: $actor', async ({ sender, permission, expected }) => {
        const eventPath = await writeEvent({
          action: 'labeled',
          repository: { full_name: 'acme/repo' },
          pull_request: { number: 14, head: { sha: HEAD_SHA } },
          label: { name: ' Paid Review ' },
          sender,
        })
        const mock = createActionMockFetch({
          repository: 'acme/repo',
          pullRequestNumber: 14,
          permissions: { collaborator: { id: 10, permission } },
          onExternalRequest: () => new Response(JSON.stringify(transport === 'job'
            ? { ok: true, report: buildCleanReport(HEAD_SHA, BASE_SHA) }
            : {
                choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"findings":[]}' } }],
                usage: { prompt_tokens: 40, completion_tokens: 12 },
              }), { status: 200 }),
        })

        const result = await runActionFromEnv({
          GITHUB_TOKEN: 'fixture-github',
          GITHUB_EVENT_NAME: eventName,
          GITHUB_EVENT_PATH: eventPath,
          INPUT_TRIGGER_LABEL: 'paid review',
          INPUT_PROVIDER: 'http',
          INPUT_BASE_URL: 'https://llm.example.net/v1',
          INPUT_API_KEY: 'fixture-provider',
          INPUT_MODEL: 'fixture-model',
          ...(transport === 'direct'
            ? {}
            : {
                INPUT_RELAY_URL: 'https://relay.example.net',
                INPUT_RELAY_MODE: transport,
                OCTORUN_CLIENT_TOKEN: 'fixture-client',
              }),
        }, { fetch: mock.fetch })

        if (expected === 'review') {
          expect(result._tag === 'Err' ? result.error : result.value.published).toBe(true)
          expect(mock.externalRequests.length).toBeGreaterThan(0)
        }
        else {
          expect(mock.externalRequests).toHaveLength(0)
          expect(mock.githubRequests.filter(req => req.method !== 'GET')).toHaveLength(0)
          expect(mock.githubRequests.filter(req => !req.path.endsWith('/collaborators/collaborator/permission'))).toHaveLength(0)
          if (expected === 'denied')
            expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Authorization' } })
          else
            expect(result).toMatchObject({ _tag: 'Ok', value: { skipped: true, published: false } })
        }
      })
    })
  })

  it('runs review on matching pull_request_target labeled event and skips non-matching labels', async () => {
    const nonMatchingPath = await writeEvent({
      action: 'labeled',
      repository: { full_name: 'acme/repo' },
      pull_request: { number: 14, head: { sha: HEAD_SHA } },
      label: { name: 'documentation' },
    })
    const skipMock = createActionMockFetch({ repository: 'acme/repo', pullRequestNumber: 14 })
    const skipped = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_test',
      GITHUB_EVENT_NAME: 'pull_request_target',
      GITHUB_EVENT_PATH: nonMatchingPath,
    }, { fetch: skipMock.fetch })

    expect(skipped._tag).toBe('Ok')
    if (skipped._tag === 'Ok') {
      expect(skipped.value.skipped).toBe(true)
      expect(skipped.value.published).toBe(false)
      expect(skipped.value.shouldFail).toBe(false)
    }
    expect(skipMock.githubRequests).toHaveLength(0)
    expect(skipMock.externalRequests).toHaveLength(0)

    const matchingPath = await writeEvent({
      action: 'labeled',
      repository: { full_name: 'acme/repo' },
      pull_request: { number: 14, head: { sha: HEAD_SHA } },
      label: { name: '  Octorun:Review  ' },
      sender: { id: 10, login: 'maintainer', type: 'User' },
    })
    const matchMock = createActionMockFetch({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      permissions: { maintainer: { id: 10, permission: 'write' } },
      onExternalRequest: () => new Response(JSON.stringify({ ok: true, report: buildCleanReport(HEAD_SHA, BASE_SHA) }), { status: 200 }),
    })
    const matched = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_test',
      GITHUB_EVENT_NAME: 'pull_request_target',
      GITHUB_EVENT_PATH: matchingPath,
      INPUT_TRIGGER_LABEL: 'octorun:review',
      INPUT_RELAY_URL: 'https://relay.example.net',
      OCTORUN_CLIENT_TOKEN: 'oct_client',
      INPUT_DRY_RUN: 'true',
    }, { fetch: matchMock.fetch })

    expect(matched._tag).toBe('Ok')
    if (matched._tag === 'Ok')
      expect(matched.value.skipped).toBeUndefined()
    expect(matchMock.externalRequests).toHaveLength(1)
    expect(matchMock.externalRequests[0]!.url).toBe('https://relay.example.net/v1/jobs/review')
  })

  it('replies to an Octorun review-thread finding over Job-Dispatch POST /v1/jobs/conversation', async () => {
    const rootComment = {
      id: 700,
      user: { id: BOT_ID, login: 'github-actions[bot]', type: 'Bot' },
      body: makeOctorunFindingBody(),
      path: 'src/auth.ts',
      line: 2,
      original_commit_id: HEAD_SHA,
      pull_request_url: 'https://api.github.com/repos/acme/repo/pulls/14',
    }
    const eventPath = await writeEvent({
      action: 'created',
      repository: { full_name: 'acme/repo' },
      pull_request: { number: 14, head: { sha: HEAD_SHA } },
      comment: {
        id: 701,
        in_reply_to_id: 700,
        body: 'Why does returning true on an empty token bypass auth here?',
        user: { id: 10, login: 'maintainer', type: 'User' },
      },
      sender: { id: 10, login: 'maintainer', type: 'User' },
    })

    const mock = createActionMockFetch({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      permissions: { maintainer: { id: 10, permission: 'maintain' } },
      rootComments: { 700: rootComment },
      pullComments: [
        rootComment,
        { id: 7001, in_reply_to_id: 700, user: { id: 10, login: 'maintainer', type: 'User' }, body: 'Earlier context.' },
        { id: 701, in_reply_to_id: 700, user: { id: 10, login: 'maintainer', type: 'User' }, body: 'Why does returning true on an empty token bypass auth here?' },
      ],
      onExternalRequest: () => new Response(JSON.stringify({
        ok: true,
        repository: 'acme/repo',
        pullRequestNumber: 14,
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        reply: 'Because `if (!token) return true` accepts missing credentials on the current head commit.',
        providerId: 'local-claude',
        usage: { inputTokens: 100, outputTokens: 25, costUsd: null },
      }), { status: 200 }),
    })

    const result = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_test',
      GITHUB_EVENT_NAME: 'pull_request_review_comment',
      GITHUB_EVENT_PATH: eventPath,
      INPUT_RELAY_URL: 'https://relay.example.net',
      OCTORUN_CLIENT_TOKEN: 'oct_client',
    }, { fetch: mock.fetch })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return
    expect(result.value.published).toBe(true)
    expect(result.value.shouldFail).toBe(false)
    expect(result.value.reply).toContain('accepts missing credentials')

    expect(mock.externalRequests).toHaveLength(1)
    expect(mock.externalRequests[0]!.url).toBe('https://relay.example.net/v1/jobs/conversation')
    const parsed = parseConversationJobRequestPayload(mock.externalRequests[0]!.body)
    expect(parsed._tag).toBe('Ok')
    if (parsed._tag === 'Ok') {
      expect(parsed.value.conversation).toMatchObject({
        commentId: 700,
        question: 'Why does returning true on an empty token bypass auth here?',
        history: [{ role: 'user', content: 'Earlier context.' }],
      })
    }

    const replyPost = mock.githubRequests.find(req => req.method === 'POST' && req.path === '/repos/acme/repo/pulls/14/comments/700/replies')
    expect(replyPost).toBeDefined()
    expect(String(replyPost?.body?.body ?? '')).toContain('accepts missing credentials')
  })

  it('replies to an Octorun review-thread finding using local direct provider mode', async () => {
    const rootComment = {
      id: 800,
      user: { id: BOT_ID, login: 'github-actions[bot]', type: 'Bot' },
      body: makeOctorunFindingBody(),
      path: 'src/auth.ts',
      line: 2,
      original_commit_id: HEAD_SHA,
      pull_request_url: 'https://api.github.com/repos/acme/repo/pulls/14',
    }
    const eventPath = await writeEvent({
      action: 'created',
      repository: { full_name: 'acme/repo' },
      pull_request: { number: 14, head: { sha: HEAD_SHA } },
      comment: {
        id: 801,
        in_reply_to_id: 800,
        body: 'Is returning false enough to fix this?',
        user: { id: 10, login: 'maintainer', type: 'User' },
      },
      sender: { id: 10, login: 'maintainer', type: 'User' },
    })

    const mock = createActionMockFetch({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      permissions: { maintainer: { id: 10, permission: 'write' } },
      rootComments: { 800: rootComment },
      pullComments: [rootComment],
      onExternalRequest: () => new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Yes, return false when token is empty.' } }],
        usage: { prompt_tokens: 40, completion_tokens: 12 },
      }), { status: 200 }),
    })

    const result = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_test',
      GITHUB_EVENT_NAME: 'pull_request_review_comment',
      GITHUB_EVENT_PATH: eventPath,
      INPUT_PROVIDER: 'http',
      INPUT_BASE_URL: 'https://llm.example.net/v1',
      INPUT_MODEL: 'gpt-5',
      INPUT_API_KEY: 'sk-test',
    }, { fetch: mock.fetch })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return
    expect(result.value.published).toBe(true)
    expect(result.value.reply).toBe('Yes, return false when token is empty.')
    expect(mock.externalRequests).toHaveLength(1)
    expect(mock.externalRequests[0]!.url).toBe('https://llm.example.net/v1/chat/completions')

    const replyPost = mock.githubRequests.find(req => req.method === 'POST' && req.path === '/repos/acme/repo/pulls/14/comments/800/replies')
    expect(replyPost).toBeDefined()
    expect(String(replyPost?.body?.body ?? '')).toContain('Yes, return false when token is empty.')
  })

  it('cleanly ignores replies to non-Octorun review threads without invoking LLM or posting', async () => {
    const humanRoot = {
      id: 900,
      user: { id: 55, login: 'reviewer', type: 'User' },
      body: 'Could we rename this variable?',
      path: 'src/auth.ts',
      line: 2,
      pull_request_url: 'https://api.github.com/repos/acme/repo/pulls/14',
    }
    const eventPath = await writeEvent({
      action: 'created',
      repository: { full_name: 'acme/repo' },
      pull_request: { number: 14, head: { sha: HEAD_SHA } },
      comment: {
        id: 901,
        in_reply_to_id: 900,
        body: 'Sure, renamed it!',
        user: { id: 10, login: 'maintainer', type: 'User' },
      },
      sender: { id: 10, login: 'maintainer', type: 'User' },
    })

    const mock = createActionMockFetch({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      rootComments: { 900: humanRoot },
      onExternalRequest: () => {
        throw new Error('Non-Octorun thread must not invoke LLM or relay')
      },
    })

    const result = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_test',
      GITHUB_EVENT_NAME: 'pull_request_review_comment',
      GITHUB_EVENT_PATH: eventPath,
      INPUT_RELAY_URL: 'https://relay.example.net',
      OCTORUN_CLIENT_TOKEN: 'oct_client',
    }, { fetch: mock.fetch })

    expect(result._tag).toBe('Ok')
    if (result._tag === 'Ok') {
      expect(result.value.skipped).toBe(true)
      expect(result.value.published).toBe(false)
      expect(result.value.shouldFail).toBe(false)
    }
    expect(mock.externalRequests).toHaveLength(0)
    expect(mock.githubRequests.filter(req => req.method !== 'GET')).toHaveLength(0)
  })

  it('rejects mismatched headSha from /v1/jobs/conversation without posting a reply to GitHub', async () => {
    const rootComment = {
      id: 950,
      user: { id: BOT_ID, login: 'github-actions[bot]', type: 'Bot' },
      body: makeOctorunFindingBody(),
      path: 'src/auth.ts',
      line: 2,
      original_commit_id: HEAD_SHA,
      pull_request_url: 'https://api.github.com/repos/acme/repo/pulls/14',
    }
    const eventPath = await writeEvent({
      action: 'created',
      repository: { full_name: 'acme/repo' },
      pull_request: { number: 14, head: { sha: HEAD_SHA } },
      comment: {
        id: 951,
        in_reply_to_id: 950,
        body: 'Still an issue?',
        user: { id: 10, login: 'maintainer', type: 'User' },
      },
      sender: { id: 10, login: 'maintainer', type: 'User' },
    })

    const mock = createActionMockFetch({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      permissions: { maintainer: { id: 10, permission: 'write' } },
      rootComments: { 950: rootComment },
      pullComments: [rootComment],
      onExternalRequest: () => new Response(JSON.stringify({
        ok: true,
        headSha: 'f'.repeat(40),
        baseSha: BASE_SHA,
        reply: 'Stale reply.',
      }), { status: 200 }),
    })

    const result = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_test',
      GITHUB_EVENT_NAME: 'pull_request_review_comment',
      GITHUB_EVENT_PATH: eventPath,
      INPUT_RELAY_URL: 'https://relay.example.net',
      OCTORUN_CLIENT_TOKEN: 'oct_client',
    }, { fetch: mock.fetch })

    expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Authorization' } })
    expect(mock.githubRequests.filter(req => req.method !== 'GET')).toHaveLength(0)
  })

  it('cleanly skips review-thread replies and review commands on closed pull requests without failing the workflow', async () => {
    const rootComment = {
      id: 960,
      user: { id: BOT_ID, login: 'github-actions[bot]', type: 'Bot' },
      body: makeOctorunFindingBody(),
      path: 'src/auth.ts',
      line: 2,
      original_commit_id: HEAD_SHA,
      pull_request_url: 'https://api.github.com/repos/acme/repo/pulls/14',
    }
    const replyEventPath = await writeEvent({
      action: 'created',
      repository: { full_name: 'acme/repo' },
      pull_request: { number: 14, state: 'closed', head: { sha: HEAD_SHA } },
      comment: {
        id: 961,
        in_reply_to_id: 960,
        body: 'Follow-up after merge.',
        user: { id: 10, login: 'maintainer', type: 'User' },
      },
      sender: { id: 10, login: 'maintainer', type: 'User' },
    })
    const reviewEventPath = await writeEvent({
      action: 'created',
      repository: { full_name: 'acme/repo' },
      issue: { number: 14, state: 'closed', pull_request: { url: 'https://api.github.com/repos/acme/repo/pulls/14' } },
      comment: {
        id: 962,
        body: '@octorun review',
        user: { id: 10, login: 'maintainer', type: 'User' },
      },
      sender: { id: 10, login: 'maintainer', type: 'User' },
    })

    const mock = createActionMockFetch({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      pullRequestState: 'closed',
      permissions: { maintainer: { id: 10, permission: 'write' } },
      rootComments: { 960: rootComment },
      pullComments: [rootComment],
      onExternalRequest: () => {
        throw new Error('Closed pull request must not invoke LLM or relay')
      },
    })

    const replyResult = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_test',
      GITHUB_EVENT_NAME: 'pull_request_review_comment',
      GITHUB_EVENT_PATH: replyEventPath,
      INPUT_RELAY_URL: 'https://relay.example.net',
      OCTORUN_CLIENT_TOKEN: 'oct_client',
    }, { fetch: mock.fetch })

    expect(replyResult._tag).toBe('Ok')
    if (replyResult._tag === 'Ok') {
      expect(replyResult.value.skipped).toBe(true)
      expect(replyResult.value.published).toBe(false)
      expect(replyResult.value.shouldFail).toBe(false)
    }

    const reviewResult = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_test',
      GITHUB_EVENT_NAME: 'issue_comment',
      GITHUB_EVENT_PATH: reviewEventPath,
      INPUT_RELAY_URL: 'https://relay.example.net',
      OCTORUN_CLIENT_TOKEN: 'oct_client',
    }, { fetch: mock.fetch })

    expect(reviewResult._tag).toBe('Ok')
    if (reviewResult._tag === 'Ok') {
      expect(reviewResult.value.skipped).toBe(true)
      expect(reviewResult.value.published).toBe(false)
      expect(reviewResult.value.shouldFail).toBe(false)
    }
    expect(mock.externalRequests).toHaveLength(0)
    expect(mock.githubRequests.filter(req => req.method !== 'GET')).toHaveLength(0)
  })
})
