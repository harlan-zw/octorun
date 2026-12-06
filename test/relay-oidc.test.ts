import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildOidcPolicy,
  DEFAULT_GITHUB_OIDC_ISSUER,
  deriveMaxTrustTier,
  verifyGitHubOidcJwt,
} from '../relay/src/oidc.ts'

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
    attachment: structuredClone(attachment),
    send(text: string) {
      this.sent.push(text)
    },
    close() {
      this.readyState = WebSocket.CLOSED
    },
    serializeAttachment(value: unknown) {
      this.attachment = structuredClone(value)
    },
    deserializeAttachment() {
      return structuredClone(this.attachment)
    },
  }
}

function createSqlStorageAdapter(db: DatabaseSync) {
  return {
    exec(query: string, ...bindings: unknown[]) {
      const normalized = bindings.map(arg => arg instanceof ArrayBuffer ? new Uint8Array(arg) : arg)
      const stmt = db.prepare(query)
      const rows = stmt.all(...(normalized as never[])).map((row) => {
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(row as Record<string, unknown>))
          out[k] = v instanceof Uint8Array ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : v
        return out
      })
      return {
        toArray: () => rows,
        one: () => rows[0],
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      }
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
  const RELAY_ORIGIN = 'https://pulld-relay.example.workers.dev'

  function makeJobSpec(owner = 'harlan-zw', name = 'pulld', id = 'job_oidc_1234') {
    return {
      id,
      repo: {
        owner,
        name,
        headSha: HEAD_SHA,
        prNumber: 12,
      },
      trigger: 'pr_review',
      trustTier: 'untrusted',
      prompt: 'Review PR #12 for regressions.',
      backend: 'claude',
      allowedOutputs: ['post_review'],
      limits: {
        timeoutSec: 300,
      },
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
      repository_id: '123456',
      repository_owner: 'harlan-zw',
      job_workflow_ref: 'harlan-zw/pulld/.github/workflows/reusable-review.yml@refs/tags/v0.3.0',
      event_name: 'pull_request',
      actor: 'harlan-zw',
      ref: 'refs/pull/12/merge',
      head_ref: 'feat/test',
      base_ref: 'main',
      run_id: '987654321',
      ...overrides,
    }
  }

  it('verifies RS256 OIDC JWTs, extracts signed claims, handles key rotation, and enforces allowlists', async () => {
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
      allowedTrustedActors: ['harlan-zw'],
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
      expect(okResult.value.repositoryId).toBe('123456')
      expect(okResult.value.owner).toBe('harlan-zw')
      expect(okResult.value.eventName).toBe('pull_request')
      expect(okResult.value.actor).toBe('harlan-zw')
      expect(okResult.value.ref).toBe('refs/pull/12/merge')
      expect(okResult.value.headRef).toBe('feat/test')
      expect(okResult.value.baseRef).toBe('main')
      expect(okResult.value.runId).toBe('987654321')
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

  it('derives max trust tier strictly from signed OIDC event and trusted actor policy', () => {
    const policyWithoutTrustedActors = buildOidcPolicy({
      allowedRepos: 'harlan-zw/pulld',
      requestOrigin: RELAY_ORIGIN,
    })!
    const policyWithTrustedActors = buildOidcPolicy({
      allowedRepos: 'harlan-zw/pulld',
      allowedTrustedActors: 'Harlan-ZW, pulld-bot',
      requestOrigin: RELAY_ORIGIN,
    })!
    expect(policyWithTrustedActors.allowedTrustedActors).toEqual(['harlan-zw', 'pulld-bot'])

    const baseIdentity = {
      _tag: 'Oidc' as const,
      repository: 'harlan-zw/pulld',
      owner: 'harlan-zw',
      subject: 'repo:harlan-zw/pulld:ref:refs/heads/main',
    }

    // schedule, workflow_dispatch, and release are trusted when no actor allowlist is configured
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'schedule', actor: 'github-actions[bot]' }, policyWithoutTrustedActors)).toBe('trusted')
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'workflow_dispatch', actor: 'someone' }, policyWithoutTrustedActors)).toBe('trusted')
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'release', actor: 'someone' }, policyWithoutTrustedActors)).toBe('trusted')

    // release respects allowedTrustedActors when configured (trusted for allowed actor, untrusted for unknown/missing actor)
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'release', actor: 'Harlan-ZW' }, policyWithTrustedActors)).toBe('trusted')
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'release', actor: 'stranger' }, policyWithTrustedActors)).toBe('untrusted')
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'release' }, policyWithTrustedActors)).toBe('untrusted')

    // Fork-exposed pull_request_target is ALWAYS untrusted, even for trusted actors
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'pull_request_target', actor: 'harlan-zw', headRef: 'fix/bug', ref: 'refs/heads/main' }, policyWithTrustedActors)).toBe('untrusted')

    // workflow_run stays strictly untrusted because GitHub OIDC lacks verified workflow_run.head_repository provenance
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'workflow_run', actor: 'harlan-zw', ref: 'refs/heads/main', repositoryId: '123', headRepositoryId: '123' }, policyWithTrustedActors)).toBe('untrusted')
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'workflow_run', actor: 'harlan-zw', ref: 'refs/heads/feat/ci' }, policyWithTrustedActors)).toBe('untrusted')
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'workflow_run', actor: 'harlan-zw' }, policyWithTrustedActors)).toBe('untrusted')
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'workflow_run', actor: 'harlan-zw', ref: 'refs/pull/12/merge' }, policyWithTrustedActors)).toBe('untrusted')
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'workflow_run', actor: 'harlan-zw', ref: 'refs/heads/main', subject: 'repo:harlan-zw/pulld:pull_request' }, policyWithTrustedActors)).toBe('untrusted')
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'workflow_run', actor: 'harlan-zw', ref: 'refs/heads/main', repositoryId: '123', headRepositoryId: '999' }, policyWithTrustedActors)).toBe('untrusted')
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'workflow_run', actor: 'harlan-zw', ref: 'refs/heads/main', headRepository: 'stranger/pulld' }, policyWithTrustedActors)).toBe('untrusted')
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'workflow_run', actor: 'harlan-zw', ref: 'refs/heads/main', headRef: 'stranger:patch-1' }, policyWithTrustedActors)).toBe('untrusted')
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'workflow_run', actor: 'stranger', ref: 'refs/heads/main' }, policyWithTrustedActors)).toBe('untrusted')
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'workflow_run', actor: 'harlan-zw', ref: 'refs/heads/main' }, policyWithoutTrustedActors)).toBe('untrusted')
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'workflow_run', actor: 'harlan-zw' }, policyWithoutTrustedActors)).toBe('untrusted')

    // issues, issue_comment, and pull_request_review_comment trust allowed actors, or repo owner when allowlist is empty
    const policyWithOnlyBot = buildOidcPolicy({
      allowedRepos: 'harlan-zw/pulld',
      allowedTrustedActors: 'pulld-bot',
      requestOrigin: RELAY_ORIGIN,
    })!
    for (const interactiveEvent of ['issues', 'issue_comment', 'pull_request_review_comment'] as const) {
      expect(deriveMaxTrustTier({ ...baseIdentity, eventName: interactiveEvent, actor: 'pulld-bot' }, policyWithTrustedActors)).toBe('trusted')
      expect(deriveMaxTrustTier({ ...baseIdentity, eventName: interactiveEvent, actor: 'Harlan-ZW' }, policyWithoutTrustedActors)).toBe('trusted')
      expect(deriveMaxTrustTier({ ...baseIdentity, eventName: interactiveEvent, actor: 'stranger' }, policyWithTrustedActors)).toBe('untrusted')
      expect(deriveMaxTrustTier({ ...baseIdentity, eventName: interactiveEvent, actor: 'stranger' }, policyWithoutTrustedActors)).toBe('untrusted')
      expect(deriveMaxTrustTier({ ...baseIdentity, eventName: interactiveEvent }, policyWithoutTrustedActors)).toBe('untrusted')
      // Explicit allowlist takes precedence over owner fallback
      expect(deriveMaxTrustTier({ ...baseIdentity, eventName: interactiveEvent, actor: 'harlan-zw' }, policyWithOnlyBot)).toBe('untrusted')
      // Fork headRef clamps to untrusted even for trusted actor
      expect(deriveMaxTrustTier({ ...baseIdentity, eventName: interactiveEvent, actor: 'harlan-zw', headRef: 'stranger:patch-1' }, policyWithTrustedActors)).toBe('untrusted')
    }

    // Trusted actor (case-insensitive) gets trusted on pull_request
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'pull_request', actor: 'Harlan-ZW', headRef: 'fix/bug' }, policyWithTrustedActors)).toBe('trusted')

    // Untrusted/stranger actor or empty allowlist always clamps to untrusted
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'pull_request', actor: 'stranger', headRef: 'patch-1' }, policyWithTrustedActors)).toBe('untrusted')
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'pull_request_target', actor: 'stranger', headRef: 'patch-1' }, policyWithTrustedActors)).toBe('untrusted')
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'pull_request', actor: 'harlan-zw', headRef: 'fix/bug' }, policyWithoutTrustedActors)).toBe('untrusted')

    // Cross-repo fork headRef is clamped to untrusted even for a trusted actor
    expect(deriveMaxTrustTier({ ...baseIdentity, eventName: 'pull_request_target', actor: 'harlan-zw', headRef: 'stranger:patch-1' }, policyWithTrustedActors)).toBe('untrusted')

    // Missing eventName and actor defaults to untrusted
    expect(deriveMaxTrustTier(baseIdentity, policyWithTrustedActors)).toBe('untrusted')
  })

  it('enforces workflow ref pinning, repository binding, and removes /v1/chat/completions on v1 relay', async () => {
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
      }
      default: { fetch: (request: Request, env: unknown) => Promise<Response> }
    }
    const { BridgeRelay } = relayModule
    const workerHandler = relayModule.default

    const db = new DatabaseSync(':memory:')
    let alarmTs: number | null = null
    const daemonSocket = createFakeSocket({
      role: 'daemon',
      authenticated: true,
      pool: 'default',
      daemonId: 'daemon-1',
      maxConcurrency: 2,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
      connectedAt: Date.now(),
    })
    const ctx = {
      storage: {
        sql: createSqlStorageAdapter(db),
        getAlarm: async () => alarmTs,
        setAlarm: async (ts: number) => { alarmTs = ts },
      },
      acceptWebSocket: () => {},
      getWebSockets: (tag?: string) => tag === 'client' ? [] : [daemonSocket],
    }
    const env = {
      PULLD_BRIDGE_SECRET: 'bridge-secret',
      PULLD_OIDC_ALLOWED_REPOS: 'harlan-zw/pulld,harlan-zw/mdream',
      PULLD_OIDC_ALLOWED_WORKFLOW_REFS: 'harlan-zw/pulld/.github/workflows/reusable-review.yml@,harlan-zw/pulld/.github/workflows/pulld-review.yml@',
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

    // 1. Legacy /v1/chat/completions endpoint is completely removed (404)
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
    expect(chatRes.status).toBe(404)

    // 2. Disallowed or missing job_workflow_ref returns 403
    const wrongWorkflowRes = await workerHandler.fetch(
      new Request(`${RELAY_ORIGIN}/v1/jobs`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${wrongWorkflowJwt}`,
        },
        body: JSON.stringify(makeJobSpec('harlan-zw', 'pulld', 'job_wrong_wf')),
      }),
      env as never,
    )
    expect(wrongWorkflowRes.status).toBe(403)

    const missingWorkflowRes = await workerHandler.fetch(
      new Request(`${RELAY_ORIGIN}/v1/jobs`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${missingWorkflowJwt}`,
        },
        body: JSON.stringify(makeJobSpec('harlan-zw', 'pulld', 'job_missing_wf')),
      }),
      env as never,
    )
    expect(missingWorkflowRes.status).toBe(403)
    expect(daemonSocket.sent).toHaveLength(0)

    // 3. OIDC JWT for harlan-zw/pulld cannot submit a job claiming harlan-zw/mdream
    const spoofRes = await workerHandler.fetch(
      new Request(`${RELAY_ORIGIN}/v1/jobs`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${validJwt}`,
        },
        body: JSON.stringify(makeJobSpec('harlan-zw', 'mdream', 'job_spoof_repo')),
      }),
      env as never,
    )
    expect(spoofRes.status).toBe(403)
    expect(daemonSocket.sent).toHaveLength(0)

    // 4. Matching OIDC JWT creates job cleanly and dispatches JobAssign to daemon
    const okRes = await workerHandler.fetch(
      new Request(`${RELAY_ORIGIN}/v1/jobs`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${validJwt}`,
        },
        body: JSON.stringify(makeJobSpec('harlan-zw', 'pulld', 'job_valid_oidc')),
      }),
      env as never,
    )
    expect(okRes.status).toBe(201)
    const created = await okRes.json() as { ok: boolean, jobId: string, state: string, wsPath: string }
    expect(created.ok).toBe(true)
    expect(created.jobId).toBe('job_valid_oidc')
    expect(created.state).toBe('running')
    expect(created.wsPath).toBe('/ws/client?jobId=job_valid_oidc')
    expect(daemonSocket.sent).toHaveLength(1)
    const sentFrame = JSON.parse(daemonSocket.sent[0]!) as { _tag: string, job: { id: string } }
    expect(sentFrame._tag).toBe('JobAssign')
    expect(sentFrame.job.id).toBe('job_valid_oidc')
  })

  it('rejects @refs/pull/ suffixes on trailing-@ workflow ref allowlist rules while allowing heads, tags, and 40-char SHAs', async () => {
    const key = await createRsaTestKey('wf-ref-key')
    const mockFetch: typeof globalThis.fetch = async () => new Response(JSON.stringify({ keys: [key.jwk] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
    const cache = new Map()
    const nowMs = Date.now()
    const policy = buildOidcPolicy({
      allowedRepos: 'harlan-zw/pulld',
      allowedWorkflowRefs: 'harlan-zw/pulld/.github/workflows/pulld.yml@',
      requestOrigin: RELAY_ORIGIN,
    })!

    const verifyRef = async (jobWorkflowRef: string) => {
      const token = await signJwt(
        key.privateKey,
        { alg: 'RS256', typ: 'JWT', kid: key.kid },
        makeClaims({ job_workflow_ref: jobWorkflowRef }),
      )
      return verifyGitHubOidcJwt({
        token,
        policy,
        fetch: mockFetch,
        nowMs: () => nowMs,
        cache,
      })
    }

    const pullMerge = await verifyRef('harlan-zw/pulld/.github/workflows/pulld.yml@refs/pull/42/merge')
    expect(pullMerge._tag).toBe('Err')
    if (pullMerge._tag === 'Err')
      expect(pullMerge.error._tag).toBe('Forbidden')

    const pullHead = await verifyRef('harlan-zw/pulld/.github/workflows/pulld.yml@refs/pull/42/head')
    expect(pullHead._tag).toBe('Err')
    if (pullHead._tag === 'Err')
      expect(pullHead.error._tag).toBe('Forbidden')

    const shortSha = await verifyRef('harlan-zw/pulld/.github/workflows/pulld.yml@deadbeef')
    expect(shortSha._tag).toBe('Err')

    const headsMain = await verifyRef('harlan-zw/pulld/.github/workflows/pulld.yml@refs/heads/main')
    expect(headsMain._tag).toBe('Ok')

    const tagsV0 = await verifyRef('harlan-zw/pulld/.github/workflows/pulld.yml@refs/tags/v0')
    expect(tagsV0._tag).toBe('Ok')

    const fullSha = await verifyRef(`harlan-zw/pulld/.github/workflows/pulld.yml@${'0123456789abcdef'.repeat(2)}deadbeef`)
    expect(fullSha._tag).toBe('Ok')
  })
})
