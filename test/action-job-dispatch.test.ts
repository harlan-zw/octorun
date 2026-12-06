import type { ReviewReport } from '../src/review.ts'
import { Buffer } from 'node:buffer'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ACTION_ARTIFACT_VERSION,
  parseActionArtifact,
  providerFromActionEnv,
  publishActionArtifact,
  runActionFromEnv,
  runGitHubAction,
} from '../src/action.ts'
import { parseReviewJobRequestPayload } from '../src/bridge-protocol.ts'
import { findingMarker, overviewMarker } from '../src/github-publication.ts'
import { findingFingerprint } from '../src/review.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

interface RecordedRequest {
  method: string
  url: string
  path: string
  auth: string | null
  body: Record<string, unknown> | null
}

function encodeContentFile(text: string) {
  return {
    encoding: 'base64',
    content: Buffer.from(text, 'utf8').toString('base64'),
    size: Buffer.byteLength(text, 'utf8'),
  }
}

function buildActionableReport(headSha: string, baseSha: string): ReviewReport {
  const path = 'src/auth.ts'
  const side = 'RIGHT' as const
  const evidence = 'if (path.startsWith(\'/public\')) return true'
  const fingerprint = findingFingerprint({ path, side, evidence })
  return {
    headSha,
    baseSha,
    scope: { _tag: 'Full', reason: 'initial' },
    coverage: 'complete',
    outcome: 'actionable',
    findings: [{
      id: 'finding-1',
      path,
      side,
      line: 2,
      title: 'Prefix allowlist bypass',
      body: 'Matching with startsWith(\'/public\') also allows /public-admin paths to skip authentication.',
      evidence,
      severity: 'high',
      confidence: 94,
      suggestion: '  if (path === \'/public\' || path.startsWith(\'/public/\')) return true',
      fingerprint,
      evidenceKind: 'static',
    }],
    fingerprints: [fingerprint],
    repeated: 0,
    rejected: 0,
    omittedFiles: 0,
    omittedFindings: 0,
    previousFingerprints: [],
  }
}

function createCombinedMockFetch(options: {
  repository: string
  pullRequestNumber: number
  headSha: string
  baseSha: string
  trustedFiles?: Record<string, string>
  onRelayRequest: (req: RecordedRequest) => Response | Promise<Response>
}) {
  const githubRequests: RecordedRequest[] = []
  const relayRequests: RecordedRequest[] = []
  const [owner, name] = options.repository.split('/')
  const repo = { id: 77, full_name: options.repository, default_branch: 'main', private: false, archived: false }
  const actor = { id: 21, login: 'contributor', type: 'User' }
  const filename = 'src/auth.ts'
  const patch = '@@ -1,2 +1,3 @@\n export function allow(path: string) {\n+  if (path.startsWith(\'/public\')) return true\n   return false\n }\n'
  const trustedFiles = options.trustedFiles ?? {}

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
      relayRequests.push(recorded)
      return await options.onRelayRequest(recorded)
    }

    githubRequests.push(recorded)

    if (method === 'GET' && path === `/repos/${owner}/${name}`)
      return new Response(JSON.stringify(repo), { status: 200 })
    if (method === 'GET' && path === `/repos/${owner}/${name}/commits/main`)
      return new Response(JSON.stringify({ sha: options.baseSha }), { status: 200 })
    if (method === 'GET' && path.startsWith(`/repos/${owner}/${name}/contents/`)) {
      const filePath = decodeURIComponent(path.slice(`/repos/${owner}/${name}/contents/`.length))
      const content = trustedFiles[filePath]
      if (content !== undefined)
        return new Response(JSON.stringify(encodeContentFile(content)), { status: 200 })
      return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 })
    }
    if (method === 'GET' && path === `/repos/${owner}/${name}/pulls/${options.pullRequestNumber}`) {
      return new Response(JSON.stringify({
        number: options.pullRequestNumber,
        title: 'Add public route allowlist',
        body: 'Allows /public routes.',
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
        filename,
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch,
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

  return { fetch: mockFetch, githubRequests, relayRequests }
}

describe('gitHub Action Job-Dispatch relay mode', () => {
  it.each(['job', 'chat'])('requires a dedicated credential in %s relay mode before network access', async (mode) => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-credential-'))
    dirs.push(dir)
    const eventPath = join(dir, 'event.json')
    await writeFile(eventPath, JSON.stringify({ repository: { full_name: 'acme/repo' }, pull_request: { number: 14 } }))
    const headSha = 'a'.repeat(40)
    const baseSha = 'b'.repeat(40)
    const mock = createCombinedMockFetch({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
      onRelayRequest: () => new Response(JSON.stringify(mode === 'job'
        ? { ok: true, report: buildActionableReport(headSha, baseSha) }
        : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"findings":[]}' } }] })),
    })
    const result = await runActionFromEnv({
      GITHUB_TOKEN: 'fixture-github',
      GITHUB_EVENT_PATH: eventPath,
      INPUT_RELAY_URL: 'https://relay.example.net',
      INPUT_RELAY_MODE: mode,
      INPUT_API_KEY: 'fixture-provider',
      PULLD_API_KEY: 'fixture-provider',
      INPUT_DRY_RUN: 'true',
    }, { fetch: mock.fetch })
    expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration' } })
    expect(mock.githubRequests).toEqual([])
    expect(mock.relayRequests).toEqual([])
  })

  it.each(['http://relay.example.net', 'http://127.0.0.1.example.net'])('rejects insecure job transport %s before network access', async (relayUrl) => {
    let requests = 0
    const result = await runGitHubAction({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      token: 'fixture-github',
      relayUrl,
      relayToken: 'fixture-client',
      relayMode: 'job',
      fetch: async () => {
        requests++
        return new Response('{}', { status: 500 })
      },
    })
    expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration' } })
    expect(requests).toBe(0)
  })

  it('dispatches the explicit matrix PR using the real schedule event', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-schedule-'))
    dirs.push(dir)
    const eventPath = join(dir, 'schedule.json')
    await writeFile(eventPath, JSON.stringify({ schedule: '0 9 * * 1', repository: { full_name: 'acme/repo' } }))
    const headSha = 'a'.repeat(40)
    const baseSha = 'b'.repeat(40)
    const mock = createCombinedMockFetch({ repository: 'acme/repo', pullRequestNumber: 29, headSha, baseSha, onRelayRequest: () => new Response(JSON.stringify({ ok: true, report: buildActionableReport(headSha, baseSha) })) })
    const result = await runActionFromEnv({
      GITHUB_TOKEN: 'fixture-github',
      GITHUB_EVENT_PATH: eventPath,
      INPUT_PULL_REQUEST_NUMBER: '29',
      INPUT_RELAY_URL: 'https://relay.example.net',
      PULLD_CLIENT_TOKEN: 'fixture-client',
      INPUT_DRY_RUN: 'true',
    }, { fetch: mock.fetch })
    expect(result._tag).toBe('Ok')
    expect(mock.relayRequests[0]?.body?.pullRequestNumber).toBe(29)
  })

  it('bounds serialized multibyte snapshots and records omitted coverage', async () => {
    const headSha = 'a'.repeat(40)
    const baseSha = 'b'.repeat(40)
    const mock = createCombinedMockFetch({ repository: 'acme/repo', pullRequestNumber: 14, headSha, baseSha, onRelayRequest: () => new Response(JSON.stringify({ ok: true, report: buildActionableReport(headSha, baseSha) })) })
    let transmittedBytes = 0
    const files = Array.from({ length: 300 }, (_, i) => ({
      filename: `src/file${i}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: `@@ -0,0 +1 @@\n+${'界\\"'.repeat(2000)}\n`,
    }))
    expect(Buffer.byteLength(JSON.stringify(files))).toBeGreaterThan(2 * 1024 * 1024)
    const result = await runGitHubAction({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      token: 'fixture-github',
      relayUrl: 'https://relay.example.net',
      relayToken: 'fixture-client',
      relayMode: 'job',
      postToGitHub: false,
      fetch: async (url, init) => {
        if (new URL(String(url)).pathname.endsWith('/files')) {
          const page = Number(new URL(String(url)).searchParams.get('page') ?? 1)
          return new Response(JSON.stringify(files.slice((page - 1) * 100, page * 100)))
        }
        if (new URL(String(url)).hostname === 'relay.example.net') {
          transmittedBytes = Buffer.byteLength(String(init?.body))
          if (transmittedBytes > 2 * 1024 * 1024)
            return new Response('{}', { status: 413 })
        }
        return mock.fetch(url, init)
      },
    })
    expect(result._tag).toBe('Ok')
    expect(transmittedBytes).toBeGreaterThan(0)
    expect(transmittedBytes).toBeLessThanOrEqual(2 * 1024 * 1024)
    if (result._tag === 'Ok') {
      expect(result.value.report.coverage).toBe('incomplete')
      expect(result.value.report.omittedFiles).toBeGreaterThan(0)
    }
  })

  it('filters ignorePaths files before bounding the relay job dispatch payload', async () => {
    const headSha = 'a'.repeat(40)
    const baseSha = 'b'.repeat(40)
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
      previousFingerprints: [],
    }
    let receivedSnapshotFiles: string[] = []
    const mock = createCombinedMockFetch({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
      trustedFiles: {
        '.pulld.yaml': 'version: 1\nreview:\n  ignorePaths:\n    - "dist/**"\n',
      },
      onRelayRequest(req) {
        const snapshot = req.body?.snapshot as { files: Array<{ path: string }>, omittedFiles?: number } | undefined
        receivedSnapshotFiles = snapshot?.files.map(file => file.path) ?? []
        return new Response(JSON.stringify({ ok: true, repository: 'acme/repo', pullRequestNumber: 14, report: cleanReport }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    const files = [
      {
        filename: 'dist/action.mjs',
        status: 'modified',
        additions: 10000,
        deletions: 9000,
        patch: `@@ -0,0 +1 @@\n+${'a'.repeat(800_000)}\n`,
      },
      {
        filename: 'dist/chunk-1.mjs',
        status: 'modified',
        additions: 10000,
        deletions: 9000,
        patch: `@@ -0,0 +1 @@\n+${'b'.repeat(800_000)}\n`,
      },
      {
        filename: 'dist/chunk-2.mjs',
        status: 'modified',
        additions: 10000,
        deletions: 9000,
        patch: `@@ -0,0 +1 @@\n+${'c'.repeat(800_000)}\n`,
      },
      {
        filename: 'src/app.ts',
        status: 'modified',
        additions: 2,
        deletions: 1,
        patch: '@@ -1 +1,2 @@\n export const ok = true\n+export const next = 1\n',
      },
    ]
    const result = await runGitHubAction({
      repository: 'acme/repo',
      pullRequestNumber: 14,
      token: 'fixture-github',
      relayUrl: 'https://relay.example.net',
      relayToken: 'fixture-client',
      relayMode: 'job',
      postToGitHub: false,
      fetch: async (url, init) => {
        if (new URL(String(url)).pathname.endsWith('/files'))
          return new Response(JSON.stringify(files))
        return mock.fetch(url, init)
      },
    })
    expect(result._tag).toBe('Ok')
    expect(receivedSnapshotFiles).toEqual(['src/app.ts'])
    if (result._tag === 'Ok') {
      expect(result.value.report.coverage).toBe('complete')
      expect(result.value.report.omittedFiles).toBe(0)
      expect(result.value.report.outcome).toBe('clean')
    }
  })

  it('dispatches one verified POST /v1/jobs/review with trusted context and publishes exact overview and inline comments', async () => {
    const headSha = 'a'.repeat(40)
    const baseSha = 'b'.repeat(40)
    const report = buildActionableReport(headSha, baseSha)

    const mock = createCombinedMockFetch({
      repository: 'acme/public-repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
      trustedFiles: {
        '.pulld.yaml': 'version: 1\ngate:\n  enabled: true\nreview:\n  roles:\n    - security\n',
        'AGENTS.md': 'Keep auth checks strict.',
        '.pulld/learnings.md': 'Never allow prefix matches without trailing slash.',
        'VISION.md': 'Strict zero-trust routing.',
      },
      onRelayRequest() {
        return new Response(JSON.stringify({
          ok: true,
          repository: 'acme/public-repo',
          pullRequestNumber: 14,
          report,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })

    const result = await runGitHubAction({
      repository: 'acme/public-repo',
      pullRequestNumber: 14,
      token: 'ghs_write_token',
      relayUrl: 'https://pulld-relay.example.workers.dev/v1/',
      relayToken: 'oct_client_job_token',
      relayMode: 'job',
      model: 'claude-opus-5-5',
      failOnActionable: true,
      fetch: mock.fetch,
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return

    expect(result.value.published).toBe(true)
    expect(result.value.shouldFail).toBe(true)
    expect(result.value.report.findings).toHaveLength(1)

    expect(mock.relayRequests).toHaveLength(1)
    const dispatchReq = mock.relayRequests[0]!
    expect(dispatchReq.method).toBe('POST')
    expect(dispatchReq.url).toBe('https://pulld-relay.example.workers.dev/v1/jobs/review')
    expect(dispatchReq.auth).toBe('Bearer oct_client_job_token')

    const parsedPayload = parseReviewJobRequestPayload(dispatchReq.body)
    expect(parsedPayload._tag).toBe('Ok')
    if (parsedPayload._tag === 'Ok') {
      expect(parsedPayload.value).toMatchObject({
        repository: 'acme/public-repo',
        pullRequestNumber: 14,
        headSha,
        baseSha,
        useGate: true,
        model: 'claude-opus-5-5',
      })
      expect(parsedPayload.value.snapshot).toMatchObject({
        headSha,
        baseSha,
        title: 'Add public route allowlist',
      })
      expect(parsedPayload.value.repoContext).toMatchObject({
        agentsInstructions: 'Keep auth checks strict.',
        learnings: 'Never allow prefix matches without trailing slash.',
      })
      expect(parsedPayload.value.projectValues).toMatchObject({
        valuesSource: 'vision',
        vision: 'Strict zero-trust routing.',
        agents: 'Keep auth checks strict.',
      })
    }

    const writes = mock.githubRequests.filter(req => (req.method === 'POST' || req.method === 'PATCH') && req.path !== '/graphql')
    expect(writes).toHaveLength(2)

    const overviewPost = writes.find(req => req.path === '/repos/acme/public-repo/issues/14/comments')
    expect(overviewPost?.method).toBe('POST')
    const overviewBody = String(overviewPost?.body?.body ?? '')
    expect(overviewBody).toContain('### Adversarial review\n\n1 finding to address.')
    expect(overviewBody).toContain(`Commit \`${headSha.slice(0, 12)}\`. Compared with the base branch.`)
    expect(overviewBody).toContain('For a full review, mention Pulld in a comment followed by `review full`. Reply to a review comment to ask about that finding.')
    expect(overviewBody).toContain(overviewMarker('review'))

    const reviewPost = writes.find(req => req.path === '/repos/acme/public-repo/pulls/14/reviews')
    expect(reviewPost?.method).toBe('POST')
    expect(reviewPost?.body?.commit_id).toBe(headSha)
    expect(reviewPost?.body?.event).toBe('COMMENT')
    expect(String(reviewPost?.body?.body ?? '')).toContain('1 new finding from reading the diff.')

    const inlineComments = reviewPost?.body?.comments as Array<Record<string, unknown>>
    expect(inlineComments).toHaveLength(1)
    expect(inlineComments[0]).toMatchObject({
      path: 'src/auth.ts',
      line: 2,
      side: 'RIGHT',
    })
    const inlineBody = String(inlineComments[0]?.body ?? '')
    expect(inlineBody).toContain('**Prefix allowlist bypass** (high, 94% confidence)')
    expect(inlineBody).toContain('Matching with startsWith(\'/public\') also allows /public-admin paths to skip authentication.')
    expect(inlineBody).toContain('Evidence: if (path.startsWith(\'/public\')) return true')
    expect(inlineBody).toContain('```suggestion\n  if (path === \'/public\' || path.startsWith(\'/public/\')) return true\n```')
    expect(inlineBody).toContain(findingMarker(report.findings[0]!.fingerprint))
  })

  it('retries cleanly on HTTP 503 with Retry-After and stops after max 2 retries', async () => {
    const headSha = 'c'.repeat(40)
    const baseSha = 'd'.repeat(40)
    const report = buildActionableReport(headSha, baseSha)

    let attempts = 0
    const mock = createCombinedMockFetch({
      repository: 'acme/retry-repo',
      pullRequestNumber: 9,
      headSha,
      baseSha,
      onRelayRequest() {
        attempts++
        if (attempts === 1) {
          return new Response(JSON.stringify({ error: { message: 'Worker reconnecting', type: 'service_unavailable' } }), {
            status: 503,
            headers: { 'content-type': 'application/json', 'retry-after': '0.02' },
          })
        }
        return new Response(JSON.stringify({ ok: true, report }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })

    const recovered = await runGitHubAction({
      repository: 'acme/retry-repo',
      pullRequestNumber: 9,
      token: 'ghs_write',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      relayToken: 'oct_client_token',
      relayMode: 'job',
      postToGitHub: false,
      fetch: mock.fetch,
    })

    expect(recovered._tag).toBe('Ok')
    expect(attempts).toBe(2)

    let exhaustedAttempts = 0
    const always503 = createCombinedMockFetch({
      repository: 'acme/retry-repo',
      pullRequestNumber: 9,
      headSha,
      baseSha,
      onRelayRequest() {
        exhaustedAttempts++
        return new Response(JSON.stringify({ error: { message: 'No bridge worker connected.' } }), {
          status: 503,
          headers: { 'content-type': 'application/json', 'retry-after': '0' },
        })
      },
    })

    const failed = await runGitHubAction({
      repository: 'acme/retry-repo',
      pullRequestNumber: 9,
      token: 'ghs_write',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      relayToken: 'oct_client_token',
      relayMode: 'job',
      postToGitHub: false,
      fetch: always503.fetch,
    })

    expect(failed._tag).toBe('Err')
    expect(exhaustedAttempts).toBe(3)
    if (failed._tag === 'Err') {
      expect(failed.error._tag).toBe('Transient')
      expect(failed.error.message).toContain('No bridge worker connected.')
    }
  })

  it('rejects mismatched headSha or repository from the relay without publishing to GitHub', async () => {
    const headSha = '1'.repeat(40)
    const wrongHeadSha = '2'.repeat(40)
    const baseSha = '3'.repeat(40)

    const badHeadMock = createCombinedMockFetch({
      repository: 'acme/public-repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
      onRelayRequest() {
        return new Response(JSON.stringify({
          ok: true,
          report: buildActionableReport(wrongHeadSha, baseSha),
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })

    const headMismatch = await runGitHubAction({
      repository: 'acme/public-repo',
      pullRequestNumber: 14,
      token: 'ghs_write',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      relayToken: 'oct_client_token',
      relayMode: 'job',
      fetch: badHeadMock.fetch,
    })

    expect(headMismatch._tag).toBe('Err')
    if (headMismatch._tag === 'Err') {
      expect(headMismatch.error._tag).toBe('Authorization')
      expect(headMismatch.error.message).toContain('headSha')
    }
    expect(badHeadMock.githubRequests.filter(req => req.method !== 'GET')).toHaveLength(0)

    const badRepoMock = createCombinedMockFetch({
      repository: 'acme/public-repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
      onRelayRequest() {
        return new Response(JSON.stringify({
          ok: true,
          report: {
            ...buildActionableReport(headSha, baseSha),
            repository: 'victim/other-repo',
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })

    const repoMismatch = await runGitHubAction({
      repository: 'acme/public-repo',
      pullRequestNumber: 14,
      token: 'ghs_write',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      relayToken: 'oct_client_token',
      relayMode: 'job',
      fetch: badRepoMock.fetch,
    })

    expect(repoMismatch._tag).toBe('Err')
    if (repoMismatch._tag === 'Err') {
      expect(repoMismatch.error._tag).toBe('Authorization')
      expect(repoMismatch.error.message).toContain('repository')
    }
    expect(badRepoMock.githubRequests.filter(req => req.method !== 'GET')).toHaveLength(0)
  })

  it('defaults runActionFromEnv to relayMode job, writes fork-safe dry-run artifact, and preserves chat and claude modes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-job-dispatch-'))
    dirs.push(dir)
    const eventPath = join(dir, 'event.json')
    const artifactPath = join(dir, 'artifacts', 'pulld-review.json')
    const headSha = 'e'.repeat(40)
    const baseSha = 'f'.repeat(40)
    const report = buildActionableReport(headSha, baseSha)

    await writeFile(eventPath, JSON.stringify({
      repository: { full_name: 'acme/public-repo' },
      pull_request: { number: 14 },
    }), 'utf8')

    const stage1Mock = createCombinedMockFetch({
      repository: 'acme/public-repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
      onRelayRequest() {
        return new Response(JSON.stringify({ ok: true, report }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })

    // INPUT_RELAY_URL without INPUT_RELAY_MODE defaults to job-dispatch mode and writes dry-run artifact cleanly.
    const stage1 = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_readonly',
      GITHUB_EVENT_PATH: eventPath,
      INPUT_RELAY_URL: 'https://pulld-relay.example.workers.dev',
      PULLD_CLIENT_TOKEN: 'oct_env_client_token',
      INPUT_DRY_RUN: 'true',
      INPUT_OUTPUT_FILE: artifactPath,
      INPUT_FAIL_ON_ACTIONABLE: 'true',
    }, { fetch: stage1Mock.fetch })

    expect(stage1._tag).toBe('Ok')
    if (stage1._tag !== 'Ok')
      return

    expect(stage1.value.published).toBe(false)
    expect(stage1.value.shouldFail).toBe(true)
    expect(stage1.value.outputFile).toBe(artifactPath)
    expect(stage1Mock.relayRequests).toHaveLength(1)
    expect(stage1Mock.relayRequests[0]!.url).toBe('https://pulld-relay.example.workers.dev/v1/jobs/review')
    expect(stage1Mock.githubRequests.filter(req => req.method !== 'GET')).toHaveLength(0)

    const artifact = parseActionArtifact(JSON.parse(await readFile(artifactPath, 'utf8')))
    expect(artifact._tag).toBe('Ok')
    if (artifact._tag === 'Ok') {
      expect(artifact.value).toMatchObject({
        version: ACTION_ARTIFACT_VERSION,
        repository: 'acme/public-repo',
        pullRequestNumber: 14,
        headSha,
        baseSha,
      })
    }

    // Stage 2 trusted publishActionArtifact publishes the Job-Dispatch artifact cleanly.
    const stage2Mock = createCombinedMockFetch({
      repository: 'acme/public-repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
      onRelayRequest() {
        throw new Error('Stage 2 publish must not call the relay')
      },
    })
    const stage2 = await publishActionArtifact({
      artifactPath,
      token: 'ghs_trusted_write',
      expectedRepository: 'acme/public-repo',
      fetch: stage2Mock.fetch,
    })
    expect(stage2._tag).toBe('Ok')
    expect(stage2Mock.githubRequests.filter(req => req.method === 'POST' && req.path !== '/graphql')).toHaveLength(2)

    // Explicit relayMode: chat preserves OpenAI-compatible /v1/chat/completions path.
    const chatMock = createCombinedMockFetch({
      repository: 'acme/public-repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
      onRelayRequest() {
        return new Response(JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"findings":[]}' } }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    const chatRun = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_readonly',
      GITHUB_EVENT_PATH: eventPath,
      INPUT_RELAY_URL: 'https://pulld-relay.example.workers.dev',
      INPUT_RELAY_MODE: 'chat',
      INPUT_API_KEY: 'sk-provider-secret-must-not-leak',
      PULLD_CLIENT_TOKEN: 'oct_chat_token',
      INPUT_DRY_RUN: 'true',
    }, { fetch: chatMock.fetch })

    expect(chatRun._tag).toBe('Ok')
    expect(chatMock.relayRequests.length).toBeGreaterThanOrEqual(1)
    expect(chatMock.relayRequests.every(req => req.url === 'https://pulld-relay.example.workers.dev/v1/chat/completions')).toBe(true)
    expect(chatMock.relayRequests.every(req => req.auth === 'Bearer oct_chat_token')).toBe(true)

    const jobTokenMock = createCombinedMockFetch({
      repository: 'acme/public-repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
      onRelayRequest() {
        return new Response(JSON.stringify({ ok: true, report: buildActionableReport(headSha, baseSha) }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    const jobRun = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_readonly',
      GITHUB_EVENT_PATH: eventPath,
      INPUT_RELAY_URL: 'https://pulld-relay.example.workers.dev',
      INPUT_API_KEY: 'sk-provider-secret-must-not-leak',
      PULLD_CLIENT_TOKEN: 'oct_job_token',
      INPUT_DRY_RUN: 'true',
    }, { fetch: jobTokenMock.fetch })
    expect(jobRun._tag).toBe('Ok')
    expect(jobTokenMock.relayRequests).toHaveLength(1)
    expect(jobTokenMock.relayRequests[0]?.auth).toBe('Bearer oct_job_token')

    // Missing token in job mode and invalid relay mode fail at boundary with Configuration error.
    const missingToken = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_readonly',
      GITHUB_EVENT_PATH: eventPath,
      INPUT_RELAY_URL: 'https://pulld-relay.example.workers.dev',
    })
    expect(missingToken._tag).toBe('Err')
    if (missingToken._tag === 'Err')
      expect(missingToken.error._tag).toBe('Configuration')

    const badMode = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_readonly',
      GITHUB_EVENT_PATH: eventPath,
      INPUT_RELAY_URL: 'https://pulld-relay.example.workers.dev',
      INPUT_RELAY_MODE: 'invalid',
      PULLD_CLIENT_TOKEN: 'oct_token',
    })
    expect(badMode._tag).toBe('Err')
    if (badMode._tag === 'Err')
      expect(badMode.error._tag).toBe('Configuration')

    // provider: claude accepts CLAUDE_CODE_OAUTH_TOKEN cleanly.
    const claudeProvider = providerFromActionEnv({
      INPUT_PROVIDER: 'claude',
      INPUT_MODEL: 'claude-opus-5-5',
      CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-test-token',
    })
    expect(claudeProvider._tag).toBe('Ok')
  })

  it('acquires GitHub Actions OIDC JWT automatically when PULLD_CLIENT_TOKEN is unset and executes runner-side proofs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-action-oidc-proof-'))
    dirs.push(dir)
    const eventPath = join(dir, 'event.json')
    const headSha = '7'.repeat(40)
    const baseSha = '8'.repeat(40)
    await writeFile(eventPath, JSON.stringify({
      repository: { full_name: 'harlan-zw/pulld' },
      pull_request: { number: 33, head: { sha: headSha }, base: { sha: baseSha } },
    }))
    await writeFile(join(dir, 'auth.ts'), 'export function allow(path: string) { return path.startsWith("/public") }\n')

    const oidcRequests: Array<{ url: string, auth: string | null }> = []
    const relayPayloads: Array<Record<string, unknown>> = []
    const mock = createCombinedMockFetch({
      repository: 'harlan-zw/pulld',
      pullRequestNumber: 33,
      headSha,
      baseSha,
      onRelayRequest(req) {
        if (req.url.startsWith('https://vstoken.actions.githubusercontent.com/')) {
          oidcRequests.push({ url: req.url, auth: req.auth })
          return new Response(JSON.stringify({ value: 'hdr.payload.sig' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (req.body)
          relayPayloads.push(req.body)
        return new Response(JSON.stringify({
          ok: true,
          repository: 'harlan-zw/pulld',
          pullRequestNumber: 33,
          report: buildActionableReport(headSha, baseSha),
          proofScript: 'import { readFileSync } from "node:fs"; const src = readFileSync("auth.ts", "utf8"); if (!src.includes("startsWith")) process.exit(1);',
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })

    const result = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_readonly',
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_WORKSPACE: dir,
      INPUT_RELAY_URL: 'https://pulld-relay.example.workers.dev',
      INPUT_PROOF_MODE: 'node-permission',
      INPUT_DRY_RUN: 'true',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://vstoken.actions.githubusercontent.com/oidc?api-version=2.0',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'actions-request-token',
    }, { fetch: mock.fetch })

    expect(result._tag).toBe('Ok')
    expect(oidcRequests).toHaveLength(1)
    expect(oidcRequests[0]?.auth).toBe('Bearer actions-request-token')
    expect(new URL(oidcRequests[0]!.url).searchParams.get('audience')).toBe('https://pulld-relay.example.workers.dev')
    expect(relayPayloads).toHaveLength(1)
    expect(relayPayloads[0]?.proofEnabled).toBe(true)
    expect(mock.relayRequests.at(-1)?.auth).toBe('Bearer hdr.payload.sig')
    if (result._tag === 'Ok') {
      expect(result.value.report?.proof?.status).toBe('Passed')
      expect(result.value.report?.proof?.sandboxMode).toBe('node-permission')
      expect(result.value.report?.findings[0]?.evidenceKind).toBe('proof')
    }

    // Multi-finding report: passing untargeted proofScript records report.proof without falsely tagging all findings as proof.
    const baseReport = buildActionableReport(headSha, baseSha)
    const secondEvidence = 'return false'
    const secondFingerprint = findingFingerprint({ path: 'src/auth.ts', side: 'RIGHT', evidence: secondEvidence })
    const multiReport: ReviewReport = {
      ...baseReport,
      findings: [
        ...baseReport.findings,
        {
          ...baseReport.findings[0]!,
          id: 'finding-2',
          line: 3,
          title: 'Second issue',
          evidence: secondEvidence,
          fingerprint: secondFingerprint,
          evidenceKind: 'static',
        },
      ],
      fingerprints: [baseReport.fingerprints[0]!, secondFingerprint],
    }
    const multiMock = createCombinedMockFetch({
      repository: 'harlan-zw/pulld',
      pullRequestNumber: 33,
      headSha,
      baseSha,
      onRelayRequest(req) {
        if (req.url.startsWith('https://vstoken.actions.githubusercontent.com/')) {
          return new Response(JSON.stringify({ value: 'hdr.payload.sig' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({
          ok: true,
          repository: 'harlan-zw/pulld',
          pullRequestNumber: 33,
          report: multiReport,
          proofScript: 'import { readFileSync } from "node:fs"; readFileSync("auth.ts", "utf8");',
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    const multiResult = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_readonly',
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_WORKSPACE: dir,
      INPUT_RELAY_URL: 'https://pulld-relay.example.workers.dev',
      INPUT_PROOF_MODE: 'node-permission',
      INPUT_DRY_RUN: 'true',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://vstoken.actions.githubusercontent.com/oidc?api-version=2.0',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'actions-request-token',
    }, { fetch: multiMock.fetch })
    expect(multiResult._tag).toBe('Ok')
    if (multiResult._tag === 'Ok') {
      expect(multiResult.value.report?.proof?.status).toBe('Passed')
      expect(multiResult.value.report?.findings.every(finding => finding.evidenceKind === 'static')).toBe(true)
    }
  })
})
