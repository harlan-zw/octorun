import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_GITHUB_OIDC_ISSUER, verifyGitHubOidcJwt } from '../relay/src/oidc.ts'

vi.mock('cloudflare:workers', () => {
  return {
    DurableObject: class DurableObject {
      ctx: unknown
      env: unknown
      constructor(ctx: unknown, env: unknown) {
        this.ctx = ctx
        this.env = env
      }
    },
  }
})

;(globalThis as unknown as Record<string, unknown>).WebSocketRequestResponsePair = class WebSocketRequestResponsePair {
  request: string
  response: string
  constructor(request: string, response: string) {
    this.request = request
    this.response = response
  }
}

interface FakeDurableSocket {
  readyState: number
  sent: string[]
  attachment: unknown
  send: (text: string) => void
  close: () => void
  serializeAttachment: (value: unknown) => void
  deserializeAttachment: () => unknown
}

function createFakeSocket(attachment: unknown): FakeDurableSocket {
  return {
    readyState: WebSocket.OPEN,
    sent: [],
    attachment,
    send(text: string) {
      this.sent.push(text)
    },
    close() {
      this.readyState = WebSocket.CLOSED
    },
    serializeAttachment(value: unknown) {
      this.attachment = value
    },
    deserializeAttachment() {
      return this.attachment
    },
  }
}

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

function jsonBase64Url(value: unknown): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(value)))
}

async function createRsaTestKey(kid: string) {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
  return {
    kid,
    privateKey: pair.privateKey,
    jwk: {
      ...publicJwk,
      kid,
      use: 'sig',
      alg: 'RS256',
    },
  }
}

async function signJwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> {
  const signingInput = `${jsonBase64Url(header)}.${jsonBase64Url(payload)}`
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    privateKey,
    new TextEncoder().encode(signingInput),
  )
  return `${signingInput}.${toBase64Url(new Uint8Array(sig))}`
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('cloudflare relay GitHub Actions OIDC authentication', () => {
  const HEAD_SHA = 'a'.repeat(40)
  const BASE_SHA = 'b'.repeat(40)
  const RELAY_ORIGIN = 'https://pulld-relay.example.workers.dev'

  function makeReviewBody(repository = 'harlan-zw/pulld') {
    return {
      repository,
      pullRequestNumber: 12,
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      snapshot: { headSha: HEAD_SHA, baseSha: BASE_SHA, title: 'Fix', body: '', files: [] },
    }
  }

  function makeClaims(overrides: Record<string, unknown> = {}) {
    const nowSec = Math.floor(Date.now() / 1000)
    return {
      iss: DEFAULT_GITHUB_OIDC_ISSUER,
      sub: 'repo:harlan-zw/pulld:pull_request',
      aud: RELAY_ORIGIN,
      exp: nowSec + 300,
      nbf: nowSec - 10,
      iat: nowSec - 10,
      repository: 'harlan-zw/pulld',
      repository_owner: 'harlan-zw',
      job_workflow_ref: 'harlan-zw/pulld/.github/workflows/reusable-review.yml@refs/tags/v0.3.0',
      ...overrides,
    }
  }

  it('verifies RS256 OIDC JWTs, handles key rotation, and enforces claims and allowlists', async () => {
    const key1 = await createRsaTestKey('gh-key-1')
    const key2 = await createRsaTestKey('gh-key-2')
    let activeKeys = [key1.jwk]
    let fetchCount = 0
    const mockFetch: typeof globalThis.fetch = async (_url, init) => {
      expect(init?.redirect).toBe('manual')
      fetchCount++
      return new Response(JSON.stringify({ keys: activeKeys }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const cache = new Map()
    const policy = {
      allowedOwners: new Set<string>(),
      allowedRepos: new Set<string>(['harlan-zw/pulld']),
      audience: RELAY_ORIGIN,
      issuer: DEFAULT_GITHUB_OIDC_ISSUER,
      jwksUrl: 'https://token.actions.githubusercontent.com/.well-known/jwks',
    }

    const validJwt = await signJwt(key1.privateKey, { alg: 'RS256', typ: 'JWT', kid: key1.kid }, makeClaims())
    const nowMs = Date.now()
    const okResult = await verifyGitHubOidcJwt({
      token: validJwt,
      policy,
      fetch: mockFetch,
      nowMs: () => nowMs,
      cache,
    })
    expect(okResult._tag).toBe('Ok')
    if (okResult._tag === 'Ok') {
      expect(okResult.value.repository).toBe('harlan-zw/pulld')
      expect(okResult.value.owner).toBe('harlan-zw')
    }
    expect(fetchCount).toBe(1)

    // Cached JWKS is reused without extra fetches
    const cachedResult = await verifyGitHubOidcJwt({
      token: validJwt,
      policy,
      fetch: mockFetch,
      nowMs: () => nowMs + 1000,
      cache,
    })
    expect(cachedResult._tag).toBe('Ok')
    expect(fetchCount).toBe(1)

    // Key rotation: unknown kid triggers JWKS refresh after cooldown
    activeKeys = [key1.jwk, key2.jwk]
    const rotatedJwt = await signJwt(key2.privateKey, { alg: 'RS256', typ: 'JWT', kid: key2.kid }, makeClaims())
    const rotatedResult = await verifyGitHubOidcJwt({
      token: rotatedJwt,
      policy,
      fetch: mockFetch,
      nowMs: () => nowMs + 15_000,
      cache,
    })
    expect(rotatedResult._tag).toBe('Ok')
    expect(fetchCount).toBe(2)

    // Expired JWT is rejected
    const expiredJwt = await signJwt(
      key1.privateKey,
      { alg: 'RS256', kid: key1.kid },
      makeClaims({ exp: Math.floor(nowMs / 1000) - 120 }),
    )
    const expiredResult = await verifyGitHubOidcJwt({ token: expiredJwt, policy, fetch: mockFetch, nowMs: () => nowMs, cache })
    expect(expiredResult._tag).toBe('Err')
    if (expiredResult._tag === 'Err')
      expect(expiredResult.error._tag).toBe('InvalidToken')

    // Wrong audience is rejected
    const wrongAudJwt = await signJwt(
      key1.privateKey,
      { alg: 'RS256', kid: key1.kid },
      makeClaims({ aud: 'https://other-relay.example.workers.dev' }),
    )
    const wrongAudResult = await verifyGitHubOidcJwt({ token: wrongAudJwt, policy, fetch: mockFetch, nowMs: () => nowMs, cache })
    expect(wrongAudResult._tag).toBe('Err')

    // Valid signature for unlisted repository returns Forbidden
    const unlistedJwt = await signJwt(
      key1.privateKey,
      { alg: 'RS256', kid: key1.kid },
      makeClaims({ repository: 'stranger/repo', repository_owner: 'stranger' }),
    )
    const unlistedResult = await verifyGitHubOidcJwt({ token: unlistedJwt, policy, fetch: mockFetch, nowMs: () => nowMs, cache })
    expect(unlistedResult._tag).toBe('Err')
    if (unlistedResult._tag === 'Err')
      expect(unlistedResult.error._tag).toBe('Forbidden')

    // Tampered payload fails signature verification
    const parts = validJwt.split('.')
    const tampered = `${parts[0]}.${jsonBase64Url(makeClaims({ sub: 'tampered' }))}.${parts[2]}`
    const tamperedResult = await verifyGitHubOidcJwt({ token: tampered, policy, fetch: mockFetch, nowMs: () => nowMs, cache })
    expect(tamperedResult._tag).toBe('Err')
    if (tamperedResult._tag === 'Err')
      expect(tamperedResult.error._tag).toBe('InvalidToken')

    // 3xx redirect from JWKS endpoint is rejected explicitly without following
    const redirectResult = await verifyGitHubOidcJwt({
      token: validJwt,
      policy,
      fetch: async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/jwks' } }),
      nowMs: () => nowMs,
      cache: new Map(),
    })
    expect(redirectResult._tag).toBe('Err')
    if (redirectResult._tag === 'Err')
      expect(redirectResult.error._tag).toBe('JwksUnavailable')
  })

  it('authorizes /v1/jobs/review with OIDC without PULLD_CLIENT_TOKEN, binds payload repository, and rejects OIDC on /v1/chat/completions', async () => {
    const key = await createRsaTestKey('relay-oidc-key')
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/.well-known/jwks')) {
        return new Response(JSON.stringify({ keys: [key.jwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`Unexpected fetch: ${String(url)}`)
    })

    const relayModulePath: string = '../relay/src/index.ts'
    const relayModule = await import(relayModulePath) as {
      BridgeRelay: new (ctx: unknown, env: unknown) => {
        fetch: (request: Request) => Promise<Response>
        webSocketMessage: (ws: unknown, message: string) => Promise<void>
      }
      default: { fetch: (request: Request, env: unknown) => Promise<Response> }
    }
    const { BridgeRelay } = relayModule
    const workerHandler = relayModule.default

    const sockets: FakeDurableSocket[] = [
      createFakeSocket({
        authenticated: true,
        workerId: 'review-worker',
        providerId: 'claude',
        maxConcurrency: 2,
        capabilities: ['review-job'],
        providers: [],
      }),
    ]
    const ctx = {
      setWebSocketAutoResponse: () => {},
      acceptWebSocket: (ws: FakeDurableSocket) => sockets.push(ws),
      getWebSockets: () => sockets,
    }
    const env = {
      PULLD_BRIDGE_SECRET: 'bridge-secret',
      PULLD_OIDC_ALLOWED_REPOS: 'harlan-zw/pulld,harlan-zw/mdream',
      PULLD_OIDC_ALLOWED_WORKFLOW_REFS: 'harlan-zw/pulld/.github/workflows/reusable-review.yml@,harlan-zw/pulld/.github/workflows/pulld-review.yml@',
      WAIT_FOR_WORKER_MS: '50',
      JOB_TIMEOUT_MS: '5000',
      BRIDGE_RELAY: {
        getByName: () => relay,
      },
    }
    const relay = new BridgeRelay(ctx as never, env as never)

    const validJwt = await signJwt(key.privateKey, { alg: 'RS256', kid: key.kid }, makeClaims())
    const wrongWorkflowJwt = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: key.kid },
      makeClaims({ job_workflow_ref: 'harlan-zw/pulld/.github/workflows/publish.yml@refs/heads/main' }),
    )
    const missingWorkflowJwt = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: key.kid },
      makeClaims({ job_workflow_ref: undefined }),
    )

    // 1. OIDC JWT must NEVER unlock /v1/chat/completions
    const chatRes = await workerHandler.fetch(
      new Request(`${RELAY_ORIGIN}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${validJwt}`,
        },
        body: JSON.stringify({ model: 'claude', messages: [{ role: 'user', content: 'hi' }] }),
      }),
      env as never,
    )
    expect(chatRes.status).toBe(401)

    // 2. OIDC JWT from a disallowed or missing job_workflow_ref returns 403
    const wrongWorkflowRes = await workerHandler.fetch(
      new Request(`${RELAY_ORIGIN}/v1/jobs/review`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${wrongWorkflowJwt}`,
        },
        body: JSON.stringify(makeReviewBody('harlan-zw/pulld')),
      }),
      env as never,
    )
    expect(wrongWorkflowRes.status).toBe(403)
    const missingWorkflowRes = await workerHandler.fetch(
      new Request(`${RELAY_ORIGIN}/v1/jobs/review`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${missingWorkflowJwt}`,
        },
        body: JSON.stringify(makeReviewBody('harlan-zw/pulld')),
      }),
      env as never,
    )
    expect(missingWorkflowRes.status).toBe(403)
    expect(sockets[0]!.sent).toHaveLength(0)

    // 3. OIDC JWT for harlan-zw/pulld cannot submit a review job claiming harlan-zw/mdream
    const spoofRes = await workerHandler.fetch(
      new Request(`${RELAY_ORIGIN}/v1/jobs/review`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${validJwt}`,
        },
        body: JSON.stringify(makeReviewBody('harlan-zw/mdream')),
      }),
      env as never,
    )
    expect(spoofRes.status).toBe(403)
    expect(sockets[0]!.sent).toHaveLength(0)

    // 3. Matching OIDC JWT dispatches /v1/jobs/review cleanly with zero PULLD_CLIENT_TOKEN
    const pendingRes = workerHandler.fetch(
      new Request(`${RELAY_ORIGIN}/v1/jobs/review`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${validJwt}`,
        },
        body: JSON.stringify(makeReviewBody('harlan-zw/pulld')),
      }),
      env as never,
    )
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(sockets[0]!.sent).toHaveLength(1)
    const sentFrame = JSON.parse(sockets[0]!.sent[0]!) as { _tag: string, jobId: string }
    expect(sentFrame._tag).toBe('ReviewJobRequest')

    await relay.webSocketMessage(sockets[0] as never, JSON.stringify({
      _tag: 'ReviewJobResponse',
      jobId: sentFrame.jobId,
      status: 200,
      body: { ok: true, report: { outcome: 'clean' } },
    }))
    const okRes = await pendingRes
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({ ok: true, report: { outcome: 'clean' } })
  })
})
