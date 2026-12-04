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
import { findingMarker, overviewMarker } from '../src/github-publication.ts'
import { ok } from '../src/types.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

interface RecordedGitHubRequest {
  method: string
  path: string
  body: Record<string, unknown> | null
}

function createMockGitHubFetch(options: {
  repository: string
  pullRequestNumber: number
  headSha: string
  baseSha: string
  state?: 'open' | 'closed'
  patch?: string
  filename?: string
}) {
  const requests: RecordedGitHubRequest[] = []
  const [owner, name] = options.repository.split('/')
  const repo = { id: 77, full_name: options.repository, default_branch: 'main', private: false, archived: false }
  const actor = { id: 21, login: 'contributor', type: 'User' }
  const filename = options.filename ?? 'src/auth.ts'
  const patch = options.patch ?? '@@ -1,2 +1,3 @@\n export function allow(path: string) {\n+  if (path.startsWith(\'/public\')) return true\n   return false\n }\n'

  const mockFetch: typeof globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    const parsedUrl = new URL(String(url))
    const path = parsedUrl.pathname
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null
    requests.push({ method, path, body })

    if (method === 'GET' && path === `/repos/${owner}/${name}`)
      return new Response(JSON.stringify(repo), { status: 200 })
    if (method === 'GET' && path === `/repos/${owner}/${name}/commits/main`)
      return new Response(JSON.stringify({ sha: options.baseSha }), { status: 200 })
    if (method === 'GET' && path === `/repos/${owner}/${name}/pulls/${options.pullRequestNumber}`) {
      return new Response(JSON.stringify({
        number: options.pullRequestNumber,
        title: 'Add public route allowlist',
        body: 'Allows /public routes.',
        state: options.state ?? 'open',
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

  return { fetch: mockFetch, requests }
}

describe('gitHub Action relay provider and fork-safe two-workflow publishing', () => {
  it('resolves INPUT_RELAY_URL with OCTORUN_CLIENT_TOKEN even when default INPUT_BASE_URL and empty INPUT_API_KEY are set', async () => {
    const calls: Array<{ url: string, auth: string | null, model: unknown }> = []
    const mockFetch: typeof globalThis.fetch = async (url, init) => {
      const headers = new Headers(init?.headers)
      const payload = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
      calls.push({ url: String(url), auth: headers.get('authorization'), model: payload.model })
      return new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"findings":[]}' } }],
        usage: { prompt_tokens: 12, completion_tokens: 6 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const provider = providerFromActionEnv({
      INPUT_PROVIDER: 'http',
      INPUT_BASE_URL: 'https://api.openai.com/v1',
      INPUT_RELAY_URL: 'https://octorun-relay.example.workers.dev',
      INPUT_API_KEY: '',
      INPUT_MODEL: '',
      OCTORUN_CLIENT_TOKEN: 'oct_client_secret_123',
    }, { fetch: mockFetch })

    expect(provider._tag).toBe('Ok')
    if (provider._tag !== 'Ok')
      return

    const response = await provider.value.generate({
      messages: [{ role: 'user', content: 'Review diff' }],
      maxOutputTokens: 256,
      signal: new AbortController().signal,
    })
    expect(response._tag).toBe('Ok')

    const explicitV1 = providerFromActionEnv({
      OCTORUN_RELAY_URL: 'https://octorun-relay.example.workers.dev/v1/',
      INPUT_MODEL: 'claude-opus-5-5',
      OCTORUN_CLIENT_TOKEN: 'oct_client_secret_456',
    }, { fetch: mockFetch })
    expect(explicitV1._tag).toBe('Ok')
    if (explicitV1._tag === 'Ok') {
      await explicitV1.value.generate({
        messages: [{ role: 'user', content: 'Review diff' }],
        maxOutputTokens: 256,
        signal: new AbortController().signal,
      })
    }

    expect(calls).toEqual([
      {
        url: 'https://octorun-relay.example.workers.dev/v1/chat/completions',
        auth: 'Bearer oct_client_secret_123',
        model: 'default',
      },
      {
        url: 'https://octorun-relay.example.workers.dev/v1/chat/completions',
        auth: 'Bearer oct_client_secret_456',
        model: 'claude-opus-5-5',
      },
    ])

    const missingToken = providerFromActionEnv({
      OCTORUN_RELAY_URL: 'https://octorun-relay.example.workers.dev/v1',
    })
    expect(missingToken._tag).toBe('Err')
    if (missingToken._tag === 'Err')
      expect(missingToken.error._tag).toBe('Configuration')
  })

  it('completes the full two-stage fork-safe round-trip and publishes exact overview and inline review comments', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'octorun-fork-safe-'))
    dirs.push(dir)
    const artifactPath = join(dir, 'artifacts', 'octorun-review.json')
    const headSha = 'a'.repeat(40)
    const baseSha = 'b'.repeat(40)

    // Stage 1: untrusted pull_request job with postToGitHub: false writes artifact and performs zero writes.
    const stage1GitHub = createMockGitHubFetch({
      repository: 'acme/public-repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
    })
    const stage1 = await runGitHubAction({
      repository: 'acme/public-repo',
      pullRequestNumber: 14,
      token: 'ghs_readonly_token',
      postToGitHub: false,
      failOnActionable: true,
      outputFile: artifactPath,
      fetch: stage1GitHub.fetch,
      provider: {
        id: 'mock-reviewer',
        async generate(request) {
          const system = request.messages[0]!.content
          const user = request.messages[1]!.content
          if (system.includes('Independently challenge')) {
            const parsed = JSON.parse(user) as { findings: Array<{ id: string }> }
            return ok({
              text: JSON.stringify({ accepted: parsed.findings.map(item => item.id) }),
              usage: { inputTokens: 80, outputTokens: 20, costUsd: null },
            })
          }
          if (system.includes('security specialist')) {
            return ok({
              text: JSON.stringify({
                premise: { verdict: 'sound', reason: 'Allowlist goal is valid.' },
                mergeRisk: { verdict: 'sensitive', reason: 'Changes authentication bypass boundary.' },
                findings: [{
                  path: 'src/auth.ts',
                  side: 'RIGHT',
                  line: 2,
                  title: 'Prefix allowlist bypass',
                  body: 'Matching with startsWith(\'/public\') also allows /public-admin paths to skip authentication.',
                  evidence: 'if (path.startsWith(\'/public\')) return true',
                  severity: 'high',
                  confidence: 94,
                  suggestion: '  if (path === \'/public\' || path.startsWith(\'/public/\')) return true',
                }],
              }),
              usage: { inputTokens: 120, outputTokens: 60, costUsd: null },
            })
          }
          return ok({
            text: JSON.stringify({ findings: [] }),
            usage: { inputTokens: 90, outputTokens: 10, costUsd: null },
          })
        },
      },
    })

    expect(stage1._tag).toBe('Ok')
    if (stage1._tag !== 'Ok')
      return
    expect(stage1.value.published).toBe(false)
    expect(stage1.value.shouldFail).toBe(true)
    expect(stage1.value.report.outcome).toBe('actionable')
    expect(stage1.value.report.findings).toHaveLength(1)
    expect(stage1GitHub.requests.filter(req => req.method !== 'GET')).toHaveLength(0)

    const parsedArtifact = parseActionArtifact(JSON.parse(await readFile(artifactPath, 'utf8')))
    expect(parsedArtifact._tag).toBe('Ok')
    if (parsedArtifact._tag !== 'Ok')
      return
    expect(parsedArtifact.value).toMatchObject({
      version: ACTION_ARTIFACT_VERSION,
      repository: 'acme/public-repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
    })

    // Stage 2: trusted workflow_run job publishes the artifact with zero agent turns.
    const stage2GitHub = createMockGitHubFetch({
      repository: 'acme/public-repo',
      pullRequestNumber: 14,
      headSha,
      baseSha,
    })
    const stage2 = await publishActionArtifact({
      artifactPath,
      token: 'ghs_trusted_write_token',
      expectedRepository: 'acme/public-repo',
      failOnActionable: true,
      fetch: stage2GitHub.fetch,
    })

    expect(stage2._tag).toBe('Ok')
    if (stage2._tag !== 'Ok')
      return
    expect(stage2.value.published).toBe(true)
    expect(stage2.value.shouldFail).toBe(true)

    const writes = stage2GitHub.requests.filter(req => (req.method === 'POST' || req.method === 'PATCH') && req.path !== '/graphql')
    expect(writes).toHaveLength(2)

    const overviewPost = writes.find(req => req.path === '/repos/acme/public-repo/issues/14/comments')
    expect(overviewPost?.method).toBe('POST')
    const overviewBody = String(overviewPost?.body?.body ?? '')
    expect(overviewBody).toContain('### Adversarial review\n\n1 finding to address.')
    expect(overviewBody).toContain(`Commit \`${headSha.slice(0, 12)}\`. Compared with the base branch.`)
    expect(overviewBody).toContain('For a full review, mention Octorun in a comment followed by `review full`. Reply to a review comment to ask about that finding.')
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
    expect(inlineBody).toContain(findingMarker(stage1.value.report.findings[0]!.fingerprint))
  })

  it('refuses publishing if PR head SHA moved since the artifact was generated', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'octorun-fork-safe-moved-'))
    dirs.push(dir)
    const artifactPath = join(dir, 'review.json')
    const originalHead = '1'.repeat(40)
    const movedHead = '2'.repeat(40)
    const baseSha = '3'.repeat(40)

    const stage1GitHub = createMockGitHubFetch({
      repository: 'acme/public-repo',
      pullRequestNumber: 5,
      headSha: originalHead,
      baseSha,
    })
    const generated = await runGitHubAction({
      repository: 'acme/public-repo',
      pullRequestNumber: 5,
      token: 'ghs_ro',
      postToGitHub: false,
      outputFile: artifactPath,
      fetch: stage1GitHub.fetch,
      provider: {
        id: 'mock',
        async generate() {
          return ok({ text: JSON.stringify({ findings: [] }), usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 } })
        },
      },
    })
    expect(generated._tag).toBe('Ok')

    const stage2GitHub = createMockGitHubFetch({
      repository: 'acme/public-repo',
      pullRequestNumber: 5,
      headSha: movedHead,
      baseSha,
    })
    const published = await publishActionArtifact({
      artifactPath,
      token: 'ghs_rw',
      expectedRepository: 'acme/public-repo',
      fetch: stage2GitHub.fetch,
    })

    expect(published._tag).toBe('Err')
    if (published._tag === 'Err') {
      expect(published.error._tag).toBe('Authorization')
      expect(published.error.message).toContain('head commit changed')
    }
    expect(stage2GitHub.requests.filter(req => req.method !== 'GET')).toHaveLength(0)
  })

  it('refuses publishing if artifact repository does not match expectedRepository or artifact is tampered', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'octorun-fork-safe-mismatch-'))
    dirs.push(dir)
    const artifactPath = join(dir, 'review.json')
    const headSha = '4'.repeat(40)
    const baseSha = '5'.repeat(40)

    const stage1GitHub = createMockGitHubFetch({
      repository: 'acme/public-repo',
      pullRequestNumber: 8,
      headSha,
      baseSha,
    })
    const generated = await runGitHubAction({
      repository: 'acme/public-repo',
      pullRequestNumber: 8,
      token: 'ghs_ro',
      postToGitHub: false,
      outputFile: artifactPath,
      fetch: stage1GitHub.fetch,
      provider: {
        id: 'mock',
        async generate() {
          return ok({ text: JSON.stringify({ findings: [] }), usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 } })
        },
      },
    })
    expect(generated._tag).toBe('Ok')

    let networkCalls = 0
    const guardedFetch: typeof globalThis.fetch = async () => {
      networkCalls++
      throw new Error('Unexpected GitHub API call')
    }

    const repoMismatch = await publishActionArtifact({
      artifactPath,
      token: 'ghs_rw',
      expectedRepository: 'victim/other-repo',
      fetch: guardedFetch,
    })
    expect(repoMismatch._tag).toBe('Err')
    if (repoMismatch._tag === 'Err') {
      expect(repoMismatch.error._tag).toBe('Authorization')
      expect(repoMismatch.error.message).toContain('does not match expected repository')
    }
    expect(networkCalls).toBe(0)

    // runActionFromEnv in publish-file mode works without GITHUB_EVENT_PATH and enforces GITHUB_REPOSITORY.
    const envMismatch = await runActionFromEnv({
      GITHUB_TOKEN: 'ghs_rw',
      GITHUB_REPOSITORY: 'victim/other-repo',
      INPUT_PUBLISH_FILE: artifactPath,
    }, { fetch: guardedFetch })
    expect(envMismatch._tag).toBe('Err')
    if (envMismatch._tag === 'Err')
      expect(envMismatch.error._tag).toBe('Authorization')
    expect(networkCalls).toBe(0)

    // Tampering with artifact headSha so it diverges from report.headSha fails parsing before any API call.
    const raw = JSON.parse(await readFile(artifactPath, 'utf8')) as Record<string, unknown>
    raw.headSha = '6'.repeat(40)
    const tamperedPath = join(dir, 'tampered.json')
    await writeFile(tamperedPath, JSON.stringify(raw), 'utf8')

    const tampered = await publishActionArtifact({
      artifactPath: tamperedPath,
      token: 'ghs_rw',
      expectedRepository: 'acme/public-repo',
      fetch: guardedFetch,
    })
    expect(tampered._tag).toBe('Err')
    if (tampered._tag === 'Err')
      expect(tampered.error._tag).toBe('Configuration')
    expect(networkCalls).toBe(0)
  })

  it('waits out a transient provider retry instead of exiting in state Waiting', async () => {
    const headSha = '7'.repeat(40)
    const baseSha = '8'.repeat(40)
    const github = createMockGitHubFetch({
      repository: 'acme/retry-repo',
      pullRequestNumber: 21,
      headSha,
      baseSha,
    })
    let calls = 0
    const outcome = await runGitHubAction({
      repository: 'acme/retry-repo',
      pullRequestNumber: 21,
      token: 'ghs_ro',
      postToGitHub: false,
      fetch: github.fetch,
      provider: {
        id: 'mock-transient',
        async generate() {
          calls++
          if (calls === 1) {
            return {
              _tag: 'Err',
              error: {
                _tag: 'Transient',
                message: 'Temporary bridge hiccup',
                retryAt: new Date(Date.now() + 80).toISOString(),
              },
            }
          }
          return ok({ text: JSON.stringify({ findings: [] }), usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 } })
        },
      },
    })
    expect(outcome._tag).toBe('Ok')
    expect(calls).toBeGreaterThanOrEqual(2)
    if (outcome._tag === 'Ok')
      expect(outcome.value.report.outcome).toBe('clean')
  })
})
