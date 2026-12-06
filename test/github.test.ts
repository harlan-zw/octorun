import type { GitHubAppAuth } from '../src/github-auth.ts'
import type { Result } from '../src/types.ts'
import { Buffer } from 'node:buffer'
import { generateKeyPairSync, verify } from 'node:crypto'
import { createServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createGitHubAppAuth, createGitHubClient } from '../src/github.ts'

const now = Date.parse('2026-10-21T00:00:00.000Z')
const head = 'a'.repeat(40)
const base = 'b'.repeat(40)
const repository = { id: 10, fullName: 'acme/project', installationId: 20 }
const bot = { id: 90, login: 'pulld[bot]', type: 'Bot' }
const user = { id: 30, login: 'alice', type: 'User' }
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
const closeFixtures: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(closeFixtures.splice(0).map(close => close()))
  vi.restoreAllMocks()
})

function transportCaller(surface: 'repository' | 'app', fetch: typeof globalThis.fetch): (signal?: AbortSignal) => Promise<Result<unknown>> {
  const auth: GitHubAppAuth = { appId: 7, token: async () => ({ _tag: 'Ok', value: { token: 'fixture', installationId: 20, expiresAt: new Date(now + 3600000).toISOString() } }), identity: async () => ({ _tag: 'Ok', value: { id: 7, slug: 'pulld' } }), invalidate: () => {} }
  if (surface === 'app')
    return createGitHubAppAuth({ appId: 7, privateKey, fetch, now: () => now }).identity
  const client = createGitHubClient({ auth, fetch, now: () => now })
  return signal => client.repository('acme/project', signal)
}

interface FixtureRequest { method: string, path: string, body: Record<string, unknown>, authorization: string }

async function fixture(custom?: (request: FixtureRequest) => { status?: number, body: unknown, headers?: Record<string, string>, disconnect?: boolean } | undefined) {
  const requests: FixtureRequest[] = []
  let nextId = 100
  const pr = () => ({ number: 1, head: { sha: head, repo: { full_name: 'outside/fork' } }, base: { sha: base, repo: { id: 10, full_name: 'acme/project' } }, title: 'Example change', body: '', user, draft: false, state: 'open', updated_at: new Date(now).toISOString(), changed_files: 1, labels: [] })
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req)
      chunks.push(Buffer.from(chunk))
    const text = Buffer.concat(chunks).toString()
    const request: FixtureRequest = { method: req.method ?? 'GET', path: req.url ?? '/', body: text ? JSON.parse(text) : {}, authorization: req.headers.authorization ?? '' }
    requests.push(request)
    const path = request.path.split('?')[0]!
    let response = custom?.(request)
    if (!response) {
      if (path === '/app')
        response = { body: { id: 7, slug: 'pulld' } }
      else if (path === '/repos/acme/project/installation')
        response = { body: { id: 20 } }
      else if (path === '/app/installations/20/access_tokens')
        response = { body: { token: `installation-token-${nextId++}`, expires_at: new Date(now + 3600_000).toISOString(), permissions: request.body.permissions, repositories: [{ id: 10, full_name: 'acme/project' }] } }
      else if (path === '/repos/acme/project' || path === '/repos/acme/project/')
        response = { body: { id: 10, full_name: 'acme/project', default_branch: 'main', private: false, archived: false } }
      else if (path === '/users/pulld%5Bbot%5D')
        response = { body: bot }
      else if (path === '/repos/acme/project/pulls/1')
        response = { body: pr() }
      else if (path === '/repos/acme/project/pulls/1/files')
        response = { body: [{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-old\n+new' }] }
      else
        response = { status: 404, body: { message: 'Not found' } }
    }
    if (response.disconnect) {
      res.destroy()
      return
    }
    res.writeHead(response.status ?? 200, { 'content-type': 'application/json', ...response.headers })
    res.end(JSON.stringify(response.body))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  closeFixtures.push(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  if (address === null || typeof address === 'string')
    throw new Error('Expected a TCP fixture address.')
  const apiUrl = `http://127.0.0.1:${address.port}`
  const auth = createGitHubAppAuth({ appId: 7, privateKey, apiUrl, now: () => now })
  const client = createGitHubClient({ auth, apiUrl, now: () => now })
  return { client, auth, requests }
}

describe('gitHub App authentication', () => {
  it.each(['repository', 'app'] as const)('returns a transient %s transport failure and recovers on retry', async (surface) => {
    let calls = 0
    const invoke = transportCaller(surface, async () => {
      if (calls++ === 0)
        throw new TypeError('Synthetic connection reset.')
      return Response.json(surface === 'app' ? { id: 7, slug: 'pulld' } : { id: 10, full_name: 'acme/project', default_branch: 'main' })
    })
    expect(await invoke()).toMatchObject({ _tag: 'Err', error: { _tag: 'Transient' } })
    expect(await invoke()).toMatchObject({ _tag: 'Ok' })
    expect(calls).toBe(2)
  })

  it.each(['repository', 'app'] as const)('returns a transient %s response stream failure', async (surface) => {
    const invoke = transportCaller(surface, async () => new Response(new ReadableStream({
      start(controller) {
        controller.error(new TypeError('Synthetic response reset.'))
      },
    })))
    expect(await invoke()).toMatchObject({ _tag: 'Err', error: { _tag: 'Transient' } })
  })

  it.each(['repository', 'app'] as const)('keeps an internal %s timeout retryable', async (surface) => {
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort(new DOMException('Synthetic timeout.', 'TimeoutError')))
    let calls = 0
    const invoke = transportCaller(surface, async (_input, init) => {
      calls++
      init?.signal?.throwIfAborted()
      return Response.json({})
    })
    expect(await invoke()).toMatchObject({ _tag: 'Err', error: { _tag: 'Transient' } })
    expect(calls).toBe(1)
  })

  it.each(['repository', 'app'] as const)('keeps caller cancellation separate from %s transport failure', async (surface) => {
    let calls = 0
    const invoke = transportCaller(surface, async () => {
      calls++
      throw new TypeError('The cancelled request reached fetch.')
    })
    expect(await invoke(AbortSignal.abort())).toMatchObject({ _tag: 'Err', error: { _tag: 'Permanent', message: 'The GitHub request was cancelled.' } })
    expect(calls).toBe(0)
  })

  it('keeps invalid App signing keys distinct from transport failures', async () => {
    let calls = 0
    const auth = createGitHubAppAuth({ appId: 7, privateKey: 'invalid signing key', fetch: async () => {
      calls++
      throw new TypeError('Signing must happen before transport.')
    } })
    await expect(auth.identity()).rejects.toThrow()
    expect(calls).toBe(0)
  })

  it('signs JWTs, mints only one repository, and scopes credentials per operation', async () => {
    const test = await fixture()
    expect(await test.auth.token('acme/project', 'read')).toMatchObject({ _tag: 'Ok', value: { installationId: 20 } })
    expect(await test.auth.token('acme/project', 'read')).toMatchObject({ _tag: 'Ok' })
    expect(await test.auth.token('acme/project', 'check')).toMatchObject({ _tag: 'Ok' })
    const mints = test.requests.filter(request => request.path.endsWith('/access_tokens'))
    expect(mints.map(request => request.body.repositories)).toEqual([['project'], ['project']])
    expect(mints[1]!.body.permissions).toEqual({ metadata: 'read', checks: 'write' })
    const token = mints[0]!.authorization.slice(7).split('.')
    expect(verify('RSA-SHA256', Buffer.from(`${token[0]}.${token[1]}`), publicKey, Buffer.from(token[2]!, 'base64url'))).toBe(true)
    expect(JSON.parse(Buffer.from(token[1]!, 'base64url').toString())).toEqual({ iat: now / 1000 - 60, exp: now / 1000 + 540, iss: 7 })
  })

  it('rejects short or cross-repository grants before a repository read', async () => {
    const test = await fixture(request => request.path.endsWith('/access_tokens') ? { body: { token: 'rejected-token', expires_at: new Date(now + 3600_000).toISOString(), permissions: { metadata: 'read' }, repositories: [{ full_name: 'other/project' }] } } : undefined)
    expect(await test.client.snapshot('acme/project', 1)).toMatchObject({ _tag: 'Err', error: { _tag: 'Authorization' } })
    expect(test.requests.some(request => request.path === '/repos/acme/project/')).toBe(false)
  })

  it('returns a quota hold without refreshing credentials', async () => {
    const test = await fixture(request => request.path === '/repos/acme/project' ? { status: 403, body: {}, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 60) } } : undefined)
    expect(await test.client.repository('acme/project')).toEqual({ _tag: 'Err', error: { _tag: 'Capacity', message: 'GitHub rate limited this request.', retryAt: new Date(now + 60_000).toISOString() } })
    expect(test.requests.filter(request => request.path.endsWith('/access_tokens'))).toHaveLength(1)
  })

  it('refreshes a rejected credential once and rechecks the repository', async () => {
    let reads = 0
    const test = await fixture(request => request.path === '/repos/acme/project' && reads++ === 0 ? { status: 401, body: {} } : undefined)
    expect(await test.client.repository('acme/project')).toMatchObject({ _tag: 'Ok', value: { ref: repository } })
    expect(test.requests.filter(request => request.path.endsWith('/access_tokens'))).toHaveLength(2)
  })

  it('reads workflow configuration from a pinned default branch commit', async () => {
    const test = await fixture(request => request.path === '/repos/acme/project/commits/main'
      ? { body: { sha: base } }
      : request.path.startsWith('/repos/acme/project/contents/.github/pulld.yml')
        ? { body: { encoding: 'base64', size: 10, content: Buffer.from('version: 1').toString('base64') } }
        : undefined)
    expect(await test.client.readWorkflow('acme/project', '.github/pulld.yml')).toEqual({ _tag: 'Ok', value: { sha: base, text: 'version: 1' } })
    expect(test.requests.some(request => request.path === `/repos/acme/project/contents/.github/pulld.yml?ref=${base}`)).toBe(true)
  })

  it('uses the canonical repository endpoint without requiring a redirect', async () => {
    const test = await fixture(request => request.path === '/repos/acme/project/' ? { status: 301, headers: { location: '/repos/acme/project' }, body: {} } : undefined)
    expect(await test.client.repository('acme/project')).toMatchObject({ _tag: 'Ok', value: { ref: repository } })
  })

  it('does not permit arbitrary dot segments through the comparison route', async () => {
    const test = await fixture()
    expect(await test.client.request('acme/project', 'read', '/repos/acme/project/compare/../../private')).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration' } })
    expect(test.requests).toEqual([])
  })
})
