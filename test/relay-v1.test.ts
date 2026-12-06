import type {
  DaemonStatus,
  JobSpec,
  JobSummary,
  RelayToClientFrame,
  RelayToDaemonFrame,
} from '../src/protocol.ts'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_GITHUB_OIDC_ISSUER } from '../relay/src/oidc.ts'
import { SNAPSHOT_TTL_MS } from '../src/protocol.ts'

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

interface MockSocket {
  readyState: number
  received: string[]
  closeCode?: number
  closeReason?: string
  attachment: unknown
  peer: MockSocket | null
  send: (text: string) => void
  close: (code?: number, reason?: string) => void
  serializeAttachment: (value: unknown) => void
  deserializeAttachment: () => unknown
  frames: <T>() => T[]
}

function createMockSocketPair(): [MockSocket, MockSocket] {
  const makeSocket = (): MockSocket => ({
    readyState: WebSocket.OPEN,
    received: [],
    attachment: null,
    peer: null,
    send(text: string) {
      if (this.readyState !== WebSocket.OPEN)
        throw new Error('Socket is not open.')
      this.peer?.received.push(text)
    },
    close(code = 1000, reason = '') {
      this.readyState = WebSocket.CLOSED
      this.closeCode = code
      this.closeReason = reason
      if (this.peer) {
        this.peer.readyState = WebSocket.CLOSED
        this.peer.closeCode = code
        this.peer.closeReason = reason
      }
    },
    serializeAttachment(value: unknown) {
      this.attachment = structuredClone(value)
    },
    deserializeAttachment() {
      return structuredClone(this.attachment)
    },
    frames<T>(): T[] {
      return this.received.map(raw => JSON.parse(raw) as T)
    },
  })

  const client = makeSocket()
  const server = makeSocket()
  client.peer = server
  server.peer = client
  return [client, server]
}

interface RelayInstance {
  fetch: (request: Request) => Promise<Response & { webSocket?: MockSocket }>
  webSocketMessage: (ws: MockSocket, message: string | ArrayBuffer) => Promise<void>
  webSocketClose: (ws: MockSocket, code: number, reason: string) => Promise<void>
  webSocketError: (ws: MockSocket, error: unknown) => Promise<void>
  alarm: () => Promise<void>
}

interface RelayModule {
  BridgeRelay: new (ctx: unknown, env: unknown) => RelayInstance
  default: { fetch: (request: Request, env: unknown) => Promise<Response & { webSocket?: MockSocket }> }
}

const OriginalResponse = globalThis.Response
const OriginalWebSocketPair = (globalThis as unknown as Record<string, unknown>).WebSocketPair

function installCloudflareGlobals(): void {
  ;(globalThis as unknown as Record<string, unknown>).WebSocketPair = class MockWebSocketPair {
    0: MockSocket
    1: MockSocket
    constructor() {
      const [client, server] = createMockSocketPair()
      this[0] = client
      this[1] = server
    }
  }

  ;(globalThis as unknown as Record<string, unknown>).Response = class CloudflareCompatResponse extends OriginalResponse {
    webSocket?: MockSocket
    constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: MockSocket }) {
      if (init?.status === 101 && init.webSocket) {
        super(null, { status: 200, ...(init.headers !== undefined ? { headers: init.headers } : {}) })
        Object.defineProperty(this, 'status', { value: 101, enumerable: true })
        Object.defineProperty(this, 'ok', { value: false, enumerable: true })
        this.webSocket = init.webSocket
        return
      }
      super(body, init)
    }
  }
}

function restoreCloudflareGlobals(): void {
  globalThis.Response = OriginalResponse
  if (OriginalWebSocketPair === undefined)
    delete (globalThis as unknown as Record<string, unknown>).WebSocketPair
  else
    (globalThis as unknown as Record<string, unknown>).WebSocketPair = OriginalWebSocketPair
}

function createSqlStorageAdapter(db: DatabaseSync) {
  return {
    exec(query: string, ...bindings: unknown[]) {
      const normalized = bindings.map(arg => arg instanceof ArrayBuffer ? new Uint8Array(arg) : arg)
      const stmt = db.prepare(query)
      const rows = stmt.all(...(normalized as never[])).map((row) => {
        const out: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(row as Record<string, unknown>))
          out[key] = value instanceof Uint8Array ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) : value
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

interface MockR2Record {
  data: Uint8Array
  contentType: string
  customMetadata: Record<string, string>
  uploaded: Date
}

function createMockR2Bucket() {
  const store = new Map<string, MockR2Record>()
  return {
    store,
    async put(key: string, value: ArrayBuffer | ArrayBufferView, options?: {
      httpMetadata?: { contentType?: string }
      customMetadata?: Record<string, string>
    }) {
      const bytes = value instanceof Uint8Array
        ? new Uint8Array(value)
        : ArrayBuffer.isView(value)
          ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
          : new Uint8Array(value)
      store.set(key, {
        data: bytes,
        contentType: options?.httpMetadata?.contentType ?? 'application/octet-stream',
        customMetadata: { ...(options?.customMetadata ?? {}) },
        uploaded: new Date(Date.now()),
      })
      return { key }
    },
    async get(key: string) {
      const item = store.get(key)
      if (!item)
        return null
      return {
        key,
        httpMetadata: { contentType: item.contentType },
        customMetadata: item.customMetadata,
        uploaded: item.uploaded,
        async arrayBuffer() {
          return item.data.buffer.slice(item.data.byteOffset, item.data.byteOffset + item.data.byteLength)
        },
      }
    },
    async delete(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys]
      for (const k of list)
        store.delete(k)
    },
    async list() {
      return {
        objects: [...store.entries()].map(([key, item]) => ({
          key,
          customMetadata: item.customMetadata,
          uploaded: item.uploaded,
        })),
        truncated: false,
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

const RELAY_ORIGIN = 'https://pulld-relay.example.workers.dev'
const BRIDGE_SECRET = 'super-secret-bridge-token'
const HEAD_SHA = 'a'.repeat(40)

function makeJobSpec(overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    id: 'job_v1_test_01',
    repo: {
      owner: 'harlan-zw',
      name: 'pulld',
      headSha: HEAD_SHA,
      prNumber: 42,
    },
    trigger: 'pr_review',
    trustTier: 'untrusted',
    prompt: 'Review PR #42.',
    backend: 'auto',
    allowedOutputs: ['comment', 'post_review'],
    limits: {
      timeoutSec: 300,
    },
    ...overrides,
  }
}

async function createRelayHarness(envOverrides: Record<string, unknown> = {}) {
  installCloudflareGlobals()
  const relayModulePath: string = '../relay/src/index.ts'
  const relayModule = await import(relayModulePath) as RelayModule

  const db = new DatabaseSync(':memory:')
  const sockets: Array<{ ws: MockSocket, tags: string[] }> = []
  let alarmTs: number | null = null

  const ctx = {
    storage: {
      sql: createSqlStorageAdapter(db),
      getAlarm: async () => alarmTs,
      setAlarm: async (ts: number) => { alarmTs = ts },
    },
    acceptWebSocket(ws: MockSocket, tags: string[] = []) {
      sockets.push({ ws, tags })
    },
    getWebSockets(tag?: string) {
      return sockets
        .filter(entry => !tag || entry.tags.includes(tag))
        .map(entry => entry.ws)
    },
  }

  let relay!: RelayInstance
  const env: Record<string, unknown> = {
    PULLD_BRIDGE_SECRET: BRIDGE_SECRET,
    PULLD_OIDC_ALLOWED_REPOS: 'harlan-zw/pulld,harlan-zw/mdream',
    PULLD_OIDC_ALLOWED_TRUSTED_ACTORS: 'harlan-zw',
    ...envOverrides,
    BRIDGE_RELAY: {
      getByName: () => relay,
    },
  }

  relay = new relayModule.BridgeRelay(ctx, env)

  return {
    db,
    ctx,
    env,
    get relay() { return relay },
    getAlarm: () => alarmTs,
    simulateHibernation() {
      // Instantiate a fresh BridgeRelay over the exact same SQLite DB and serialized socket attachments.
      relay = new relayModule.BridgeRelay(ctx, env)
      return relay
    },
    fetch: (path: string, init?: RequestInit) =>
      relayModule.default.fetch(new Request(`${RELAY_ORIGIN}${path}`, init), env),
    async connectDaemon(opts: {
      daemonId?: string
      hostname?: string
      maxConcurrency?: number
      drivers?: Array<{ kind: 'claude' | 'codex' | 'agy' | 'opencode', id: string, ready: boolean, detail?: string }>
      token?: string
    } = {}) {
      const res = await relayModule.default.fetch(
        new Request(`${RELAY_ORIGIN}/ws/daemon`, {
          method: 'GET',
          headers: { upgrade: 'websocket' },
        }),
        env,
      )
      expect(res.status).toBe(101)
      const client = res.webSocket!
      const server = client.peer!

      await relay.webSocketMessage(server, JSON.stringify({
        _tag: 'DaemonHello',
        version: 1,
        token: opts.token ?? BRIDGE_SECRET,
        daemonId: opts.daemonId ?? 'daemon-alpha',
        hostname: opts.hostname ?? 'mac-studio',
        maxConcurrency: opts.maxConcurrency ?? 2,
        drivers: opts.drivers ?? [{ kind: 'claude', id: 'claude-code', ready: true }],
      }))

      return {
        client,
        server,
        send: (frame: unknown) => relay.webSocketMessage(server, JSON.stringify(frame)),
        close: (code = 1000, reason = '') => relay.webSocketClose(server, code, reason),
        frames: () => client.frames<RelayToDaemonFrame>(),
      }
    },
    async connectClient(path: string, headers: Record<string, string> = {}) {
      const res = await relayModule.default.fetch(
        new Request(`${RELAY_ORIGIN}${path}`, {
          method: 'GET',
          headers: { upgrade: 'websocket', ...headers },
        }),
        env,
      )
      if (res.status !== 101)
        return { res, client: null, server: null }
      const client = res.webSocket!
      const server = client.peer!
      return {
        res,
        client,
        server,
        send: (frame: unknown) => relay.webSocketMessage(server, JSON.stringify(frame)),
        close: (code = 1000, reason = '') => relay.webSocketClose(server, code, reason),
        frames: () => client.frames<RelayToClientFrame>(),
      }
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  restoreCloudflareGlobals()
})

describe('cloudflare DO Relay v1', () => {
  it('preserves GET /health compatibility shape and serves GET /v1/ps', async () => {
    const h = await createRelayHarness()

    const initialHealth = await h.fetch('/health')
    expect(initialHealth.status).toBe(200)
    expect(await initialHealth.json()).toEqual({
      ok: true,
      connectedWorkers: 0,
      activeJobs: 0,
      providers: [],
    })

    // Unauthenticated /v1/ps is rejected
    const unauthPs = await h.fetch('/v1/ps')
    expect(unauthPs.status).toBe(401)

    const daemon = await h.connectDaemon({
      daemonId: 'daemon-1',
      hostname: 'devbox',
      maxConcurrency: 3,
      drivers: [
        { kind: 'claude', id: 'claude-code', ready: true },
        { kind: 'codex', id: 'codex-cli', ready: false, detail: 'not logged in' },
      ],
    })
    expect(daemon.frames()).toEqual([
      { _tag: 'RelayWelcome', version: 1, daemonId: 'daemon-1', pool: 'default' },
    ])

    const connectedHealth = await h.fetch('/health')
    expect(await connectedHealth.json()).toEqual({
      ok: true,
      connectedWorkers: 1,
      activeJobs: 0,
      providers: [
        { kind: 'claude', id: 'claude-code', ready: true },
        { kind: 'codex', id: 'codex-cli', ready: false, detail: 'not logged in' },
      ],
    })

    // Create a job; health activeJobs increments and /v1/ps lists daemon and job
    const createRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_health_01', backend: 'claude' })),
    })
    expect(createRes.status).toBe(201)

    const runningHealth = await h.fetch('/health')
    const healthJson = await runningHealth.json() as { ok: boolean, connectedWorkers: number, activeJobs: number }
    expect(healthJson.ok).toBe(true)
    expect(healthJson.connectedWorkers).toBe(1)
    expect(healthJson.activeJobs).toBe(1)

    const psRes = await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(psRes.status).toBe(200)
    const ps = await psRes.json() as { ok: boolean, daemons: DaemonStatus[], jobs: JobSummary[] }
    expect(ps.ok).toBe(true)
    expect(ps.daemons).toHaveLength(1)
    expect(ps.daemons[0]!.daemonId).toBe('daemon-1')
    expect(ps.daemons[0]!.activeJobs).toBe(1)
    expect(ps.jobs).toHaveLength(1)
    expect(ps.jobs[0]!.id).toBe('job_health_01')
    expect(ps.jobs[0]!.state).toBe('running')
  })

  it('stores and retrieves chunked SQLite snapshots, enforces 15m TTL expiry, and supports optional R2 bucket', async () => {
    let fakeNow = 1_750_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)

    const h = await createRelayHarness()

    // Multi-chunk binary payload (> 512 KiB so SQLite chunking spans 2 chunks)
    const payload = new Uint8Array(600 * 1024)
    for (let i = 0; i < payload.byteLength; i++)
      payload[i] = i & 0xFF

    const putRes = await h.fetch('/v1/snapshots/snap_chunked_01', {
      method: 'PUT',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/gzip',
      },
      body: payload,
    })
    expect(putRes.status).toBe(201)
    const putJson = await putRes.json() as { ok: boolean, id: string, bytes: number, expiresAt: number }
    expect(putJson).toEqual({
      ok: true,
      id: 'snap_chunked_01',
      bytes: payload.byteLength,
      expiresAt: fakeNow + SNAPSHOT_TTL_MS,
    })
    expect(h.getAlarm()).toBe(fakeNow + SNAPSHOT_TTL_MS)

    // Verify 2 chunks exist in DO SQLite
    const chunkCount = h.db.prepare('SELECT COUNT(*) AS c FROM snapshots WHERE id = ?').get('snap_chunked_01') as { c: number }
    expect(chunkCount.c).toBe(2)

    // Download before expiry returns exact byte-for-byte content
    const getRes = await h.fetch('/v1/snapshots/snap_chunked_01', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get('content-type')).toBe('application/gzip')
    const downloaded = new Uint8Array(await getRes.arrayBuffer())
    expect(downloaded.byteLength).toBe(payload.byteLength)
    expect(downloaded[0]).toBe(payload[0])
    expect(downloaded[512 * 1024]).toBe(payload[512 * 1024])
    expect(downloaded[payload.byteLength - 1]).toBe(payload[payload.byteLength - 1])

    // Advance past 15m TTL -> GET returns 404 and purges expired rows
    fakeNow += SNAPSHOT_TTL_MS + 1
    const expiredGet = await h.fetch('/v1/snapshots/snap_chunked_01', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(expiredGet.status).toBe(404)

    // Upload a second snapshot and prove alarm() purges it after expiry
    const putRes2 = await h.fetch('/v1/snapshots/snap_alarm_02', {
      method: 'PUT',
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
      body: new Uint8Array([10, 20, 30]),
    })
    expect(putRes2.status).toBe(201)
    fakeNow += SNAPSHOT_TTL_MS + 10
    await h.relay.alarm()
    const remaining = h.db.prepare('SELECT COUNT(*) AS c FROM snapshots').get() as { c: number }
    expect(remaining.c).toBe(0)

    // Optional R2 bucket path
    const mockR2 = createMockR2Bucket()
    const r2Harness = await createRelayHarness({ SNAPSHOTS: mockR2 })
    const r2Put = await r2Harness.fetch('/v1/snapshots/snap_r2_01', {
      method: 'PUT',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/octet-stream',
      },
      body: new Uint8Array([1, 2, 3, 4]),
    })
    expect(r2Put.status).toBe(201)
    expect(mockR2.store.has('snap_r2_01')).toBe(true)

    const r2Get = await r2Harness.fetch('/v1/snapshots/snap_r2_01', {
      headers: { authorization: `Bearer ${BRIDGE_SECRET}` },
    })
    expect(r2Get.status).toBe(200)
    expect([...new Uint8Array(await r2Get.arrayBuffer())]).toEqual([1, 2, 3, 4])

    fakeNow += SNAPSHOT_TTL_MS + 10
    await r2Harness.relay.alarm()
    expect(mockR2.store.size).toBe(0)
  })

  it('enforces OIDC trustTier downgrade, output clamping, and repository mismatch 403 on POST /v1/jobs', async () => {
    const key = await createRsaTestKey('v1-oidc-trust')
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/.well-known/jwks')) {
        return new Response(JSON.stringify({ keys: [key.jwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`Unexpected fetch: ${String(url)}`)
    })

    const h = await createRelayHarness()
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-trust',
      maxConcurrency: 4,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })

    const nowSec = Math.floor(Date.now() / 1000)
    const baseClaims = {
      iss: DEFAULT_GITHUB_OIDC_ISSUER,
      sub: 'repo:harlan-zw/pulld:pull_request',
      aud: RELAY_ORIGIN,
      exp: nowSec + 300,
      nbf: nowSec - 10,
      iat: nowSec - 10,
      repository: 'harlan-zw/pulld',
      repository_owner: 'harlan-zw',
    }

    // 1. Untrusted actor requesting trusted tier + privileged outputs gets downgraded and clamped
    const untrustedJwt = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: key.kid },
      { ...baseClaims, event_name: 'pull_request', actor: 'fork-stranger', head_ref: 'evil-pr' },
    )
    const downgradedRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${untrustedJwt}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_downgraded_01',
        trustTier: 'trusted',
        allowedOutputs: ['comment', 'post_review', 'propose_patch', 'set_labels', 'create_issue'],
      })),
    })
    expect(downgradedRes.status).toBe(201)
    const downgradedJson = await downgradedRes.json() as {
      ok: boolean
      jobId: string
      trustTier: string
      allowedOutputs: string[]
    }
    expect(downgradedJson.trustTier).toBe('untrusted')
    expect(downgradedJson.allowedOutputs).toEqual(['comment', 'post_review'])

    // Verify daemon also received the downgraded spec in JobAssign
    const assignedFrames = daemon.frames().filter(f => f._tag === 'JobAssign')
    expect(assignedFrames).toHaveLength(1)
    expect(assignedFrames[0]!.job.trustTier).toBe('untrusted')
    expect(assignedFrames[0]!.job.allowedOutputs).toEqual(['comment', 'post_review'])

    // 2. Trusted actor retains trusted tier and privileged outputs
    const trustedJwt = await signJwt(
      key.privateKey,
      { alg: 'RS256', kid: key.kid },
      { ...baseClaims, event_name: 'issue_comment', actor: 'harlan-zw' },
    )
    const trustedRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${trustedJwt}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_trusted_02',
        trigger: 'issue_comment',
        trustTier: 'trusted',
        allowedOutputs: ['comment', 'propose_patch'],
      })),
    })
    expect(trustedRes.status).toBe(201)
    const trustedJson = await trustedRes.json() as { trustTier: string, allowedOutputs: string[] }
    expect(trustedJson.trustTier).toBe('trusted')
    expect(trustedJson.allowedOutputs).toEqual(['comment', 'propose_patch'])

    // 3. Repository mismatch returns 403
    const mismatchRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${trustedJwt}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_repo_mismatch',
        repo: { owner: 'harlan-zw', name: 'mdream', headSha: HEAD_SHA },
      })),
    })
    expect(mismatchRes.status).toBe(403)
  })

  it('runs full dual-WS flow with afterSeq replay, hibernation survival, and ClientVerifyResult -> JobVerifyFeedback', async () => {
    const h = await createRelayHarness()

    // 1. Queue job before any daemon connects
    const createRes = await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({
        id: 'job_stream_01',
        trustTier: 'trusted',
        allowedOutputs: ['comment', 'propose_patch'],
        limits: { timeoutSec: 600, maxVerifyRounds: 2 },
      })),
    })
    expect(createRes.status).toBe(201)
    const created = await createRes.json() as { state: string, wsPath: string }
    expect(created.state).toBe('queued')
    expect(created.wsPath).toBe('/ws/client?jobId=job_stream_01')

    // 2. Daemon connects -> receives RelayWelcome and immediate JobAssign
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-stream',
      maxConcurrency: 1,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })
    expect(daemon.frames().map(f => f._tag)).toEqual(['RelayWelcome', 'JobAssign'])

    // 3. Client 1 subscribes via query param token -> gets seq 1 (job.queued) + RelayReplayDone
    const client1 = await h.connectClient(`/ws/client?jobId=job_stream_01&token=${encodeURIComponent(BRIDGE_SECRET)}`)
    expect(client1.res.status).toBe(101)
    expect(client1.frames!()).toHaveLength(2)
    expect(client1.frames!()[0]).toMatchObject({
      _tag: 'RelayEvent',
      event: { seq: 1, jobId: 'job_stream_01', type: 'job.queued' },
    })
    expect(client1.frames!()[1]).toEqual({
      _tag: 'RelayReplayDone',
      jobId: 'job_stream_01',
      lastSeq: 1,
      state: 'running',
    })

    // 4. Daemon streams job.claimed (seq 2), agent.log (seq 3), job.proposal (seq 4)
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_stream_01',
      event: { type: 'job.claimed', daemonId: 'daemon-stream', backend: 'claude', model: 'claude-sonnet' },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_stream_01',
      event: { type: 'agent.log', stream: 'tool', summary: 'Running vitest' },
    })
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_stream_01',
      event: {
        type: 'job.proposal',
        round: 1,
        proposal: {
          type: 'propose_patch',
          title: 'Fix bug',
          body: 'Fixes regression',
          diff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n',
        },
      },
    })

    const liveSeqs = client1.frames!()
      .filter((f): f is Extract<RelayToClientFrame, { _tag: 'RelayEvent' }> => f._tag === 'RelayEvent')
      .map(f => f.event.seq)
    expect(liveSeqs).toEqual([1, 2, 3, 4])

    // 5. Simulate DO hibernation + Client 2 reconnecting with afterSeq: 2 -> replays EXACTLY seq 3 & 4 with zero gaps
    h.simulateHibernation()
    const client2 = await h.connectClient('/ws/client', {
      authorization: `Bearer ${BRIDGE_SECRET}`,
    })
    expect(client2.res.status).toBe(101)
    await client2.send!({
      _tag: 'ClientSubscribe',
      jobId: 'job_stream_01',
      afterSeq: 2,
    })

    const replayed = client2.frames!()
    expect(replayed).toHaveLength(3)
    expect(replayed[0]).toMatchObject({ _tag: 'RelayEvent', event: { seq: 3, type: 'agent.log' } })
    expect(replayed[1]).toMatchObject({ _tag: 'RelayEvent', event: { seq: 4, type: 'job.proposal', round: 1 } })
    expect(replayed[2]).toEqual({
      _tag: 'RelayReplayDone',
      jobId: 'job_stream_01',
      lastSeq: 4,
      state: 'running',
    })

    // 6. Client 2 sends ClientVerifyResult -> persisted as seq 5, broadcast to clients, AND forwarded as JobVerifyFeedback to daemon!
    await client2.send!({
      _tag: 'ClientVerifyResult',
      jobId: 'job_stream_01',
      round: 1,
      passed: false,
      outputTail: 'FAIL test/foo.test.ts: expected 2 to be 3',
    })

    const daemonFeedback = daemon.frames().find(f => f._tag === 'JobVerifyFeedback')
    expect(daemonFeedback).toEqual({
      _tag: 'JobVerifyFeedback',
      jobId: 'job_stream_01',
      round: 1,
      passed: false,
      outputTail: 'FAIL test/foo.test.ts: expected 2 to be 3',
    })

    const client2EventsAfterVerify = client2.frames!()
      .filter((f): f is Extract<RelayToClientFrame, { _tag: 'RelayEvent' }> => f._tag === 'RelayEvent')
    expect(client2EventsAfterVerify.at(-1)).toMatchObject({
      _tag: 'RelayEvent',
      event: { seq: 5, type: 'job.verify_result', round: 1, passed: false },
    })

    // 7. Daemon completes job -> seq 6 broadcast and activeJobs returns to 0
    await daemon.send({
      _tag: 'DaemonEvent',
      jobId: 'job_stream_01',
      event: { type: 'job.completed', status: 'succeeded', message: 'All checks passed.' },
    })

    const healthAfter = await (await h.fetch('/health')).json() as { activeJobs: number }
    expect(healthAfter.activeJobs).toBe(0)
    expect(client2.frames!().at(-1)).toMatchObject({
      _tag: 'RelayEvent',
      event: { seq: 6, type: 'job.completed', status: 'succeeded' },
    })
  })

  it('cancels job on daemon when cancelOnDisconnect client drops, on HTTP cancel, and marks failed on daemon disconnect', async () => {
    const h = await createRelayHarness()
    const daemon = await h.connectDaemon({
      daemonId: 'daemon-cancel',
      maxConcurrency: 3,
      drivers: [{ kind: 'claude', id: 'claude-code', ready: true }],
    })

    // Case A: cancelOnDisconnect cancels running job when client socket drops
    await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_cancel_drop' })),
    })

    const actionsClient = await h.connectClient(
      `/ws/client?jobId=job_cancel_drop&cancelOnDisconnect=true&token=${encodeURIComponent(BRIDGE_SECRET)}`,
    )
    expect(actionsClient.res.status).toBe(101)

    await actionsClient.close!(1001, 'GitHub Actions step cancelled')

    const cancelFrame = daemon.frames().find(f => f._tag === 'JobCancel' && f.jobId === 'job_cancel_drop')
    expect(cancelFrame).toEqual({
      _tag: 'JobCancel',
      jobId: 'job_cancel_drop',
      reason: 'Client disconnected.',
    })

    // Case B: POST /v1/jobs/:id/cancel cancels job and notifies both daemon and subscribed client
    await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_http_cancel' })),
    })
    const watcher = await h.connectClient(
      `/ws/client?jobId=job_http_cancel&token=${encodeURIComponent(BRIDGE_SECRET)}`,
    )

    const cancelRes = await h.fetch('/v1/jobs/job_http_cancel/cancel', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ reason: 'Manual stop' }),
    })
    expect(cancelRes.status).toBe(200)
    expect(await cancelRes.json()).toEqual({ ok: true, jobId: 'job_http_cancel', state: 'cancelled' })

    expect(daemon.frames().find(f => f._tag === 'JobCancel' && f.jobId === 'job_http_cancel')).toEqual({
      _tag: 'JobCancel',
      jobId: 'job_http_cancel',
      reason: 'Manual stop',
    })
    expect(watcher.frames!().at(-1)).toMatchObject({
      _tag: 'RelayEvent',
      event: { type: 'job.completed', status: 'cancelled', message: 'Manual stop' },
    })

    // Case C: Daemon disconnect marks running jobs failed and broadcasts to clients
    await h.fetch('/v1/jobs', {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${BRIDGE_SECRET}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(makeJobSpec({ id: 'job_daemon_drop' })),
    })
    const observer = await h.connectClient(
      `/ws/client?jobId=job_daemon_drop&token=${encodeURIComponent(BRIDGE_SECRET)}`,
    )

    await daemon.close(1006, 'Network lost')

    expect(observer.frames!().at(-1)).toMatchObject({
      _tag: 'RelayEvent',
      event: { type: 'job.completed', status: 'failed', message: 'Daemon disconnected.' },
    })
  })

  it('authenticates daemon connections and HTTP callers with PULLD_DAEMON_TOKEN', async () => {
    const daemonToken = 'daemon-token-v09-secret'
    const h = await createRelayHarness({
      PULLD_BRIDGE_SECRET: undefined,
      PULLD_DAEMON_TOKEN: `  ${daemonToken}  `,
    })

    const badDaemon = await h.connectDaemon({
      daemonId: 'daemon-bad',
      token: 'wrong-token',
    })
    expect(badDaemon.frames()).toEqual([
      { _tag: 'RelayError', message: 'Invalid bridge secret.' },
    ])
    expect(badDaemon.client.readyState).toBe(WebSocket.CLOSED)

    const goodDaemon = await h.connectDaemon({
      daemonId: 'daemon-token-1',
      token: daemonToken,
    })
    expect(goodDaemon.frames()).toEqual([
      { _tag: 'RelayWelcome', version: 1, daemonId: 'daemon-token-1', pool: 'default' },
    ])

    const psRes = await h.fetch('/v1/ps', {
      headers: { authorization: `Bearer ${daemonToken}` },
    })
    expect(psRes.status).toBe(200)
    const ps = await psRes.json() as { ok: boolean, daemons: DaemonStatus[] }
    expect(ps.ok).toBe(true)
    expect(ps.daemons.map(d => d.daemonId)).toEqual(['daemon-token-1'])
  })
})
