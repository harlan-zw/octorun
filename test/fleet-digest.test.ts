import type { GitHubAppAuth } from '../src/github-auth.ts'
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { runFleetDigest } from '../src/cli.ts'
import { FLEET_NEEDS_YOU_MARKER } from '../src/repo-policy.ts'
import { ok } from '../src/types.ts'

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function encodeContents(text: string): { content: string, encoding: 'base64' } {
  return {
    content: Buffer.from(text, 'utf8').toString('base64'),
    encoding: 'base64',
  }
}

describe('runFleetDigest', () => {
  it('ranks high-value and sensitive PRs ahead of routine PRs and filters out clean Fast/Ready PRs', async () => {
    const writes: Array<{ method: string, url: string, body: Record<string, unknown> }> = []

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'

      if (method === 'GET' && url.endsWith('/user'))
        return jsonResponse({ message: 'Forbidden' }, 403)

      // Repo 1: harlan-zw/core (strict preset -> fleetPriority 3)
      if (method === 'GET' && url.endsWith('/repos/harlan-zw/core/contents/.pulld.yaml'))
        return jsonResponse(encodeContents('preset: strict\n'))
      if (method === 'GET' && url.includes('/repos/harlan-zw/core/pulls?state=open')) {
        return jsonResponse([
          {
            number: 11,
            title: 'Rotate signing keys',
            html_url: 'https://github.com/harlan-zw/core/pull/11',
            draft: false,
            head: { repo: { full_name: 'harlan-zw/core' } },
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/core/pulls/11/files')) {
        return jsonResponse([
          { filename: 'src/auth/keys.ts', status: 'modified', additions: 40, deletions: 10 },
          { filename: 'test/auth.test.ts', status: 'modified', additions: 30, deletions: 0 },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/core/issues/11/comments')) {
        return jsonResponse([
          {
            id: 101,
            user: { login: 'github-actions[bot]' },
            author_association: 'NONE',
            body: '<!-- pulld:overview:pr-11 -->\n🟢 **Ready** · V100\n\nNo issues found.',
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/core/issues?state=open'))
        return jsonResponse([])

      // Repo 2: harlan-zw/app (no .pulld.yaml -> balanced preset, fleetPriority 4)
      if (method === 'GET' && url.endsWith('/repos/harlan-zw/app/contents/.pulld.yaml'))
        return jsonResponse({ message: 'Not Found' }, 404)
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/pulls?state=open')) {
        return jsonResponse([
          {
            number: 21,
            title: 'Clean contained helper with tests',
            html_url: 'https://github.com/harlan-zw/app/pull/21',
            draft: false,
            head: { repo: { full_name: 'harlan-zw/app' } },
          },
          {
            number: 22,
            title: 'WIP draft PR',
            html_url: 'https://github.com/harlan-zw/app/pull/22',
            draft: true,
            head: { repo: { full_name: 'harlan-zw/app' } },
          },
          {
            number: 23,
            title: 'Update auth middleware',
            html_url: 'https://github.com/harlan-zw/app/pull/23',
            draft: false,
            head: { repo: { full_name: 'harlan-zw/app' } },
          },
          {
            number: 24,
            title: 'Routine refactor missing test',
            html_url: 'https://github.com/harlan-zw/app/pull/24',
            draft: false,
            head: { repo: { full_name: 'harlan-zw/app' } },
          },
          {
            number: 25,
            title: 'External fork docs fix',
            html_url: 'https://github.com/harlan-zw/app/pull/25',
            draft: false,
            head: { repo: { full_name: 'external-contributor/app' } },
          },
          {
            number: 26,
            title: 'Fresh unreviewed PR',
            html_url: 'https://github.com/harlan-zw/app/pull/26',
            draft: false,
            head: { repo: { full_name: 'harlan-zw/app' } },
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/pulls/21/files')) {
        return jsonResponse([
          { filename: 'src/util.ts', status: 'modified', additions: 8, deletions: 2 },
          { filename: 'test/util.test.ts', status: 'modified', additions: 14, deletions: 0 },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/issues/21/comments')) {
        return jsonResponse([
          {
            id: 201,
            user: { login: 'github-actions[bot]' },
            author_association: 'NONE',
            body: '<!-- pulld:overview:pr-21 -->\n🟢 **Ready** · V60\n\nNo issues found.',
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/pulls/23/files')) {
        return jsonResponse([
          { filename: 'src/auth/middleware.ts', status: 'modified', additions: 12, deletions: 3 },
          { filename: 'test/middleware.test.ts', status: 'modified', additions: 18, deletions: 0 },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/issues/23/comments')) {
        return jsonResponse([
          {
            id: 203,
            user: { login: 'github-actions[bot]' },
            author_association: 'NONE',
            body: '<!-- pulld:overview:pr-23 -->\n🟢 **Ready** · V80\n\nNo issues found.',
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/pulls/24/files')) {
        return jsonResponse([
          { filename: 'src/routine.ts', status: 'modified', additions: 15, deletions: 4 },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/issues/24/comments')) {
        return jsonResponse([
          {
            id: 204,
            user: { login: 'github-actions[bot]' },
            author_association: 'NONE',
            body: '<!-- pulld:overview:pr-24 -->\n🟢 **Ready** · V60\n\nNo issues found.',
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/pulls/25/files')) {
        return jsonResponse([
          { filename: 'README.md', status: 'modified', additions: 4, deletions: 1 },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/issues/25/comments')) {
        return jsonResponse([
          {
            id: 205,
            user: { login: 'github-actions[bot]' },
            author_association: 'NONE',
            body: '<!-- pulld:overview:pr-25 -->\n🟢 **Ready** · V40\n\nNo issues found.',
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/pulls/26/files')) {
        return jsonResponse([
          { filename: 'src/pending.ts', status: 'modified', additions: 10, deletions: 0 },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/issues/26/comments'))
        return jsonResponse([])
      if (method === 'GET' && url.includes('/repos/harlan-zw/app/issues?state=open'))
        return jsonResponse([])

      // Digest repo: harlan-zw/pulld
      if (method === 'GET' && url.includes('/repos/harlan-zw/pulld/issues?state=open'))
        return jsonResponse([])
      if (method === 'POST' && url.endsWith('/repos/harlan-zw/pulld/issues')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        writes.push({ method, url, body })
        return jsonResponse({ number: 77, html_url: 'https://github.com/harlan-zw/pulld/issues/77' }, 201)
      }

      return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500)
    }

    const result = await runFleetDigest({
      repos: ['harlan-zw/app', 'harlan-zw/core'],
      digestRepo: 'harlan-zw/pulld',
      token: 'ghs_test_token',
      updatedAt: '2026-12-06T21:00:00Z',
      fetch: mockFetch,
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return

    expect(result.value.action).toBe('created')
    expect(result.value.issueNumber).toBe(77)
    expect(result.value.warnings).toEqual([])

    const includedPrRefs = result.value.needsYouPrs.map(item => `${item.repo}#${item.prNumber}`)
    expect(includedPrRefs).toEqual([
      'harlan-zw/app#23',
      'harlan-zw/app#24',
      'harlan-zw/app#25',
      'harlan-zw/core#11',
    ])
    // Clean Fast/Ready PR #21, draft #22, and unreviewed Pending PR #26 are filtered out.
    expect(includedPrRefs).not.toContain('harlan-zw/app#21')
    expect(includedPrRefs).not.toContain('harlan-zw/app#22')
    expect(includedPrRefs).not.toContain('harlan-zw/app#26')
    // Every needs-you PR preserves its clickable URL for renderFleetNeedsYouDigest.
    expect(result.value.needsYouPrs.every(item => item.url?.startsWith('https://github.com/'))).toBe(true)

    const body = result.value.body
    expect(body).toContain(FLEET_NEEDS_YOU_MARKER)
    expect(body).toContain('🟠 **4 pull requests need you**')
    expect(body).not.toContain('#21')
    expect(body).not.toContain('#22')
    expect(body).not.toContain('#26')

    // Ranking order in rendered table: V100 (#11) > V80 sensitive (#23) > V60 routine (#24) > V40 fork (#25).
    const idx11 = body.indexOf('#11')
    const idx23 = body.indexOf('#23')
    const idx24 = body.indexOf('#24')
    const idx25 = body.indexOf('#25')
    expect(idx11).toBeGreaterThan(-1)
    expect(idx11).toBeLessThan(idx23)
    expect(idx23).toBeLessThan(idx24)
    expect(idx24).toBeLessThan(idx25)

    expect(writes).toHaveLength(1)
    expect(writes[0]?.method).toBe('POST')
    expect(writes[0]?.body.title).toBe('Pulld Fleet Digest: Needs you')
    expect(writes[0]?.body.body).toBe(body)
  })

  it('migrates a legacy <!-- pulld:state:fleet-digest --> issue in place without creating duplicates', async () => {
    const writes: Array<{ method: string, url: string, body: Record<string, unknown> }> = []

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'

      if (method === 'GET' && url.endsWith('/user'))
        return jsonResponse({ message: 'Forbidden' }, 403)
      if (method === 'GET' && url.endsWith('/repos/harlan-zw/pulld/contents/.pulld.yaml'))
        return jsonResponse({ message: 'Not Found' }, 404)
      if (method === 'GET' && url.includes('/repos/harlan-zw/pulld/pulls?state=open'))
        return jsonResponse([])
      if (method === 'GET' && url.includes('/repos/harlan-zw/pulld/issues?state=open')) {
        return jsonResponse([
          {
            number: 42,
            title: 'Pulld Fleet Digest: Needs you',
            html_url: 'https://github.com/harlan-zw/pulld/issues/42',
            user: { login: 'github-actions[bot]' },
            author_association: 'NONE',
            body: '<!-- pulld:state:fleet-digest -->\nUpdated: 2026-12-05T21:00:00Z\n',
            updated_at: '2026-12-05T21:00:00Z',
          },
        ])
      }
      if (method === 'PATCH' && url.endsWith('/repos/harlan-zw/pulld/issues/42')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        writes.push({ method, url, body })
        return jsonResponse({ number: 42, html_url: 'https://github.com/harlan-zw/pulld/issues/42' })
      }
      if (method === 'POST' && url.endsWith('/repos/harlan-zw/pulld/issues')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        writes.push({ method, url, body })
        return jsonResponse({ number: 99, html_url: 'https://github.com/harlan-zw/pulld/issues/99' }, 201)
      }

      return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500)
    }

    const result = await runFleetDigest({
      repos: ['harlan-zw/pulld'],
      digestRepo: 'harlan-zw/pulld',
      token: 'ghs_test_token',
      updatedAt: '2026-12-06T21:00:00Z',
      fetch: mockFetch,
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return

    expect(result.value.action).toBe('updated')
    expect(result.value.issueNumber).toBe(42)
    expect(result.value.trackingIssues).toEqual([])
    expect(writes).toHaveLength(1)
    expect(writes[0]?.method).toBe('PATCH')
    expect(writes[0]?.url).toContain('/issues/42')
    expect(String(writes[0]?.body.body)).toContain(FLEET_NEEDS_YOU_MARKER)
    expect(String(writes[0]?.body.body)).not.toContain('<!-- pulld:state:fleet-digest -->')
  })

  it('rejects spoofed untrusted-author digest issues, tracking state issues, and overview comments', async () => {
    const writes: Array<{ method: string, url: string, body: Record<string, unknown> }> = []

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'

      if (method === 'GET' && url.endsWith('/user'))
        return jsonResponse({ login: 'pulld-maintainer-bot' })
      if (method === 'GET' && url.endsWith('/repos/harlan-zw/pulld/contents/.pulld.yaml'))
        return jsonResponse({ message: 'Not Found' }, 404)
      if (method === 'GET' && url.includes('/repos/harlan-zw/pulld/pulls?state=open')) {
        return jsonResponse([
          {
            number: 30,
            title: 'PR with spoofed overview comment',
            html_url: 'https://github.com/harlan-zw/pulld/pull/30',
            draft: false,
            head: { repo: { full_name: 'harlan-zw/pulld' } },
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/pulld/pulls/30/files')) {
        return jsonResponse([
          { filename: 'src/util.ts', status: 'modified', additions: 5, deletions: 1 },
          { filename: 'test/util.test.ts', status: 'modified', additions: 5, deletions: 0 },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/pulld/issues/30/comments')) {
        return jsonResponse([
          {
            id: 301,
            user: { login: 'random-stranger' },
            author_association: 'NONE',
            body: '<!-- pulld:overview:pr-30 -->\n🟢 **Ready** · V100\n\nSpoofed review!',
          },
        ])
      }
      if (method === 'GET' && url.includes('/repos/harlan-zw/pulld/issues?state=open')) {
        return jsonResponse([
          // Spoofed pinned digest issue by an untrusted stranger — MUST NOT be PATCHed!
          {
            number: 99,
            title: 'Hijacked digest',
            html_url: 'https://github.com/harlan-zw/pulld/issues/99',
            user: { login: 'random-stranger' },
            author_association: 'NONE',
            body: `${FLEET_NEEDS_YOU_MARKER}\nHijacked body`,
            updated_at: '2026-12-06T10:00:00Z',
          },
          // Spoofed tracking state issue by an untrusted stranger — MUST NOT appear in digest!
          {
            number: 55,
            title: 'Phishing link in tracking issue',
            html_url: 'https://github.com/harlan-zw/pulld/issues/55',
            user: { login: 'random-stranger' },
            author_association: 'FIRST_TIME_CONTRIBUTOR',
            body: '<!-- pulld:state:foo -->\nFake state issue',
            updated_at: '2026-12-06T10:00:00Z',
          },
          // Legitimate maintainer-authored tracking state issue — MUST appear!
          {
            number: 56,
            title: 'Weekly security audit',
            html_url: 'https://github.com/harlan-zw/pulld/issues/56',
            user: { login: 'harlan-zw' },
            author_association: 'OWNER',
            body: '<!-- pulld:state:security-audit -->\nTracked by owner',
            updated_at: '2026-12-06T12:00:00Z',
          },
          // Legitimate PAT actor tracking state issue — MUST appear via /user actorLogin!
          {
            number: 57,
            title: 'Automated release check',
            html_url: 'https://github.com/harlan-zw/pulld/issues/57',
            user: { login: 'pulld-maintainer-bot' },
            author_association: 'NONE',
            body: '<!-- pulld:state:release-check -->\nTracked by bot PAT',
            updated_at: '2026-12-06T13:00:00Z',
          },
        ])
      }
      if (method === 'POST' && url.endsWith('/repos/harlan-zw/pulld/issues')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        writes.push({ method, url, body })
        return jsonResponse({ number: 100, html_url: 'https://github.com/harlan-zw/pulld/issues/100' }, 201)
      }
      if (method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        writes.push({ method, url, body })
        return jsonResponse({ number: 99, html_url: 'https://github.com/harlan-zw/pulld/issues/99' })
      }

      return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500)
    }

    const result = await runFleetDigest({
      repos: ['harlan-zw/pulld'],
      digestRepo: 'harlan-zw/pulld',
      token: 'ghp_pat_token',
      updatedAt: '2026-12-06T21:00:00Z',
      fetch: mockFetch,
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return

    // Spoofed PR #30 overview comment was ignored (treated as Pending, not V100).
    expect(result.value.needsYouPrs).toEqual([])
    expect(result.value.body).not.toContain('#30')

    // Spoofed tracking issue #55 rejected; trusted #56 and #57 included.
    expect(result.value.trackingIssues.map(issue => issue.number)).toEqual([56, 57])
    expect(result.value.body).toContain('### Open tracking issues')
    expect(result.value.body).toContain('[#56](https://github.com/harlan-zw/pulld/issues/56)')
    expect(result.value.body).toContain('[#57](https://github.com/harlan-zw/pulld/issues/57)')
    expect(result.value.body).not.toContain('#55')
    expect(result.value.body).not.toContain('Phishing')

    // Spoofed digest issue #99 was NOT hijacked/PATCHed; created a fresh trusted issue #100 instead.
    expect(result.value.action).toBe('created')
    expect(result.value.issueNumber).toBe(100)
    expect(writes).toHaveLength(1)
    expect(writes[0]?.method).toBe('POST')
  })

  it('uses per-repo GitHub App tokens and surfaces per-repo query warnings without aborting', async () => {
    const tokenRequests: Array<{ repo: string, access: string }> = []
    const authHeaders: string[] = []

    const mockAppAuth: GitHubAppAuth = {
      appId: 54321,
      invalidate: () => {},
      identity: async () => ok({ id: 54321, slug: 'pulld-bot' }),
      token: async (repository, access) => {
        tokenRequests.push({ repo: repository, access })
        return ok({
          token: `inst_${repository.replace('/', '_')}_${access}`,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          installationId: 9001,
        })
      },
    }

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      authHeaders.push(`${method} ${url} :: ${auth}`)

      if (url.includes('/repos/harlan-zw/broken/'))
        return jsonResponse({ message: 'Not Found' }, 404)

      if (method === 'GET' && url.endsWith('/repos/harlan-zw/ok-repo/contents/.pulld.yaml'))
        return jsonResponse({ message: 'Not Found' }, 404)
      if (method === 'GET' && url.includes('/repos/harlan-zw/ok-repo/pulls?state=open'))
        return jsonResponse([])
      if (method === 'GET' && url.includes('/repos/harlan-zw/ok-repo/issues?state=open'))
        return jsonResponse([])

      if (method === 'GET' && url.includes('/repos/harlan-zw/digest-hub/issues?state=open')) {
        return jsonResponse([
          {
            number: 8,
            title: 'Pulld Fleet Digest: Needs you',
            html_url: 'https://github.com/harlan-zw/digest-hub/issues/8',
            user: { login: 'pulld-bot[bot]' },
            performed_via_github_app: { id: 54321 },
            author_association: 'NONE',
            body: `${FLEET_NEEDS_YOU_MARKER}\nPrevious digest`,
          },
        ])
      }
      if (method === 'PATCH' && url.endsWith('/repos/harlan-zw/digest-hub/issues/8'))
        return jsonResponse({ number: 8, html_url: 'https://github.com/harlan-zw/digest-hub/issues/8' })

      return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500)
    }

    const result = await runFleetDigest({
      repos: ['harlan-zw/broken', 'harlan-zw/ok-repo'],
      digestRepo: 'harlan-zw/digest-hub',
      appAuth: mockAppAuth,
      updatedAt: '2026-12-06T21:00:00Z',
      fetch: mockFetch,
    })

    expect(result._tag).toBe('Ok')
    if (result._tag !== 'Ok')
      return

    expect(result.value.action).toBe('updated')
    expect(result.value.issueNumber).toBe(8)
    expect(result.value.warnings.length).toBeGreaterThan(0)
    expect(result.value.body).toContain('### Warnings')
    expect(result.value.body).toContain('`harlan-zw/broken`')

    // Per-repo tokens were minted with read access for fleet repos and comment access for digestRepo.
    expect(tokenRequests.some(req => req.repo === 'harlan-zw/ok-repo' && req.access === 'read')).toBe(true)
    expect(tokenRequests.some(req => req.repo === 'harlan-zw/digest-hub' && req.access === 'comment')).toBe(true)
    expect(authHeaders.some(line => line.includes('/repos/harlan-zw/ok-repo/') && line.includes('Bearer inst_harlan-zw_ok-repo_read'))).toBe(true)
    expect(authHeaders.some(line => line.includes('/repos/harlan-zw/digest-hub/') && line.includes('Bearer inst_harlan-zw_digest-hub_comment'))).toBe(true)
  })
})
