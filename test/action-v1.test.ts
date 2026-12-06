import type { ActionWebSocket } from '../src/action.ts'
import type { ClientToRelayFrame, JobEvent, JobEventPayload, RelayToClientFrame, SafeOutputProposal } from '../src/protocol.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mintGitHubOidcToken, runAction, runActionFromEnv } from '../src/action.ts'
import { ok } from '../src/types.ts'

const execFileAsync = promisify(execFile)

class MockActionSocket implements ActionWebSocket {
  readyState = 0
  readonly url: string
  readonly sent: ClientToRelayFrame[] = []
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>()

  constructor(url: string) {
    this.url = url
  }

  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as ClientToRelayFrame)
  }

  close(): void {
    this.readyState = 3
    this.emit('close', {})
  }

  open(): void {
    this.readyState = 1
    this.emit('open', {})
  }

  receive(frame: RelayToClientFrame): void {
    this.emit('message', { data: JSON.stringify(frame) })
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? [])
      listener(event)
  }
}

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

const ROUND_1_DIFF = `diff --git a/src/math.ts b/src/math.ts
--- a/src/math.ts
+++ b/src/math.ts
@@ -1 +1 @@
-export const add = (a: number, b: number) => a - b
+export const add = (a: number, b: number) => a + b + 1
`

const ROUND_2_DIFF = `diff --git a/src/math.ts b/src/math.ts
--- a/src/math.ts
+++ b/src/math.ts
@@ -1 +1 @@
-export const add = (a: number, b: number) => a - b
+export const add = (a: number, b: number) => a + b
`

function makeRelayFetch() {
  let uploadedBytes = 0
  let registeredJobId = ''
  const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('oidc.github.test')) {
      return new Response(JSON.stringify({ value: 'oidc.jwt.token' }), { status: 200 })
    }
    if (init?.method === 'PUT' && url.includes('/v1/snapshots/')) {
      uploadedBytes = init.body instanceof Uint8Array ? init.body.byteLength : 0
      return new Response(JSON.stringify({ url }), { status: 200 })
    }
    if (init?.method === 'POST' && url.endsWith('/v1/jobs')) {
      const body = JSON.parse(String(init.body)) as { id: string }
      registeredJobId = body.id
      return new Response(JSON.stringify({ id: body.id }), { status: 201 })
    }
    return new Response('{}', { status: 404 })
  }) as unknown as typeof globalThis.fetch
  return { fetchFn, getUploadedBytes: () => uploadedBytes, getJobId: () => registeredJobId }
}

describe('pulld action v1', () => {
  it('mints GitHub Actions OIDC token for relay origin audience', async () => {
    const capturedUrls: string[] = []
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      capturedUrls.push(String(input))
      return new Response(JSON.stringify({ value: 'eyJ.oidc.token' }), { status: 200 })
    }) as unknown as typeof globalThis.fetch

    const res = await mintGitHubOidcToken({
      requestUrl: 'https://token.actions.githubusercontent.com/oidc?foo=1',
      requestToken: 'req-secret',
      audience: 'https://relay.pulld.dev',
      fetch: fetchFn,
    })

    expect(res._tag).toBe('Ok')
    if (res._tag === 'Ok')
      expect(res.value).toBe('eyJ.oidc.token')
    expect(capturedUrls[0]).toContain('audience=https%3A%2F%2Frelay.pulld.dev')
  })

  it('runs a 2-round warm verify loop (round 1 fails -> round 2 passes -> safe publisher runs)', async () => {
    const wsDir = await mkdtemp(join(tmpdir(), 'pulld-action-ws-'))
    tempDirs.push(wsDir)
    await writeFile(join(wsDir, 'src-file.ts'), 'export const x = 1\n', 'utf8')
    const summaryPath = join(wsDir, 'SUMMARY.md')

    const { fetchFn, getUploadedBytes, getJobId } = makeRelayFetch()
    const sockets: MockActionSocket[] = []
    const logs: string[] = []
    const publishedProposals: SafeOutputProposal[] = []

    const runVerify = vi.fn(async ({ round }: { round: number }) => {
      if (round === 1)
        return { passed: false, output: 'FAIL test/math.test.ts: expected 4, received 5' }
      return { passed: true, output: 'PASS test/math.test.ts (1 test)' }
    })

    const promise = runAction({
      relayUrl: 'https://relay.pulld.dev',
      repository: 'harlan-zw/pulld',
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      prompt: 'Fix add()',
      allowedOutputs: ['propose_patch'],
      workspaceDir: wsDir,
      verifyCommand: 'pnpm test:run',
      oidcRequestUrl: 'https://oidc.github.test/token',
      oidcRequestToken: 'actions-oidc-bearer',
      summaryPath,
      fetch: fetchFn,
      runVerify,
      onLog: line => logs.push(line),
      publisher: {
        publish: async () => ok({ type: 'propose_patch', branch: 'pulld/fix', prNumber: 9, created: true, draft: true }),
        publishAll: async (proposals) => {
          publishedProposals.push(...proposals)
          return ok([{ type: 'propose_patch', branch: 'pulld/fix', prNumber: 9, created: true, draft: true }])
        },
      },
      createWebSocket: (url) => {
        const sock = new MockActionSocket(url)
        sockets.push(sock)
        queueMicrotask(() => {
          sock.open()
          const jobId = getJobId()
          const emit = (seq: number, payload: JobEventPayload) => {
            sock.receive({ _tag: 'RelayEvent', event: { ...payload, seq, ts: Date.now(), jobId } as JobEvent })
          }
          emit(1, { type: 'job.claimed', daemonId: 'laptop-1', backend: 'claude', model: 'claude-opus-4-6' })
          emit(2, { type: 'agent.log', stream: 'thought', summary: 'Analyzing src/math.ts' })
          emit(3, {
            type: 'job.proposal',
            round: 1,
            proposal: { type: 'propose_patch', title: 'fix: math r1', body: 'Round 1', diff: ROUND_1_DIFF },
          })
          emit(4, {
            type: 'job.proposal',
            round: 2,
            proposal: { type: 'propose_patch', title: 'fix: math r2', body: 'Round 2', diff: ROUND_2_DIFF },
          })
          emit(5, { type: 'job.completed', status: 'succeeded', message: 'All tests passed' })
        })
        return sock
      },
    })

    const res = await promise
    expect(res._tag).toBe('Ok')
    if (res._tag !== 'Ok')
      return

    expect(getUploadedBytes()).toBeGreaterThan(0)
    expect(runVerify).toHaveBeenCalledTimes(2)
    expect(res.value.verifyRounds).toEqual([
      { round: 1, passed: false, outputTail: 'FAIL test/math.test.ts: expected 4, received 5' },
      { round: 2, passed: true, outputTail: 'PASS test/math.test.ts (1 test)' },
    ])

    // Verify ClientVerifyResult frames were sent over WS for both rounds
    const verifyFrames = sockets[0]!.sent.filter(f => f._tag === 'ClientVerifyResult')
    expect(verifyFrames).toHaveLength(2)
    expect(verifyFrames[0]).toMatchObject({ _tag: 'ClientVerifyResult', round: 1, passed: false })
    expect(verifyFrames[1]).toMatchObject({ _tag: 'ClientVerifyResult', round: 2, passed: true })

    // Only the verified Round 2 patch reaches Safe Outputs Publisher
    expect(publishedProposals).toHaveLength(1)
    expect(publishedProposals[0]).toMatchObject({ type: 'propose_patch', title: 'fix: math r2' })
    expect(logs.some(line => line.includes('[pulld] thought: Analyzing src/math.ts'))).toBe(true)

    const summaryMd = await readFile(summaryPath, 'utf8')
    expect(summaryMd).toContain('## Pulld Run Summary')
    expect(summaryMd).toContain('Patch PR #9')
  })

  it('reconnects automatically from lastSeq and deduplicates replayed events', async () => {
    const { fetchFn, getJobId } = makeRelayFetch()
    const sockets: MockActionSocket[] = []
    const logs: string[] = []

    const res = await runAction({
      relayUrl: 'https://relay.pulld.dev',
      repository: 'harlan-zw/pulld',
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      prompt: 'Review PR',
      skipSnapshot: true,
      relayToken: 'static-client-token',
      reconnectDelayMs: 5,
      fetch: fetchFn,
      onLog: line => logs.push(line),
      createWebSocket: (url) => {
        const sock = new MockActionSocket(url)
        const index = sockets.length
        sockets.push(sock)
        queueMicrotask(() => {
          sock.open()
          const jobId = getJobId()
          if (index === 0) {
            sock.receive({ _tag: 'RelayEvent', event: { seq: 1, ts: 1, jobId, type: 'job.claimed', daemonId: 'd1', backend: 'codex' } })
            sock.receive({ _tag: 'RelayEvent', event: { seq: 2, ts: 2, jobId, type: 'agent.log', stream: 'text', summary: 'First chunk' } })
            sock.close()
          }
          else {
            // Server replays seq 2 (must be deduped) and sends seq 3
            sock.receive({ _tag: 'RelayEvent', event: { seq: 2, ts: 2, jobId, type: 'agent.log', stream: 'text', summary: 'First chunk' } })
            sock.receive({ _tag: 'RelayEvent', event: { seq: 3, ts: 3, jobId, type: 'job.completed', status: 'succeeded' } })
          }
        })
        return sock
      },
    })

    expect(res._tag).toBe('Ok')
    expect(sockets).toHaveLength(2)
    expect(sockets[0]!.url).toContain('afterSeq=0')
    expect(sockets[1]!.url).toContain('afterSeq=2')
    expect(sockets[1]!.sent[0]).toMatchObject({ _tag: 'ClientSubscribe', afterSeq: 2 })
    expect(logs.filter(l => l.includes('First chunk'))).toHaveLength(1)
  })

  it('exits neutrally when no daemon claims within waitForDaemonSec', async () => {
    const { fetchFn } = makeRelayFetch()
    const sockets: MockActionSocket[] = []

    const res = await runAction({
      relayUrl: 'https://relay.pulld.dev',
      repository: 'harlan-zw/pulld',
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      prompt: 'Review PR',
      skipSnapshot: true,
      relayToken: 'static-client-token',
      waitForDaemonSec: 0.1,
      fetch: fetchFn,
      onLog: () => {},
      createWebSocket: (url) => {
        const sock = new MockActionSocket(url)
        sockets.push(sock)
        queueMicrotask(() => sock.open())
        return sock
      },
    })

    expect(res._tag).toBe('Ok')
    if (res._tag === 'Ok') {
      expect(res.value.status).toBe('neutral')
      expect(res.value.neutralReason).toBe('daemon_offline')
      expect(res.value.shouldFail).toBe(false)
    }
    expect(sockets[0]!.sent.some(f => f._tag === 'ClientCancel')).toBe(true)
  })

  it('rejects protected-path patches during verify loop without executing verifyCommand', async () => {
    const { fetchFn, getJobId } = makeRelayFetch()
    const sockets: MockActionSocket[] = []
    const runVerify = vi.fn(async () => ({ passed: true, output: 'should not run' }))

    const res = await runAction({
      relayUrl: 'https://relay.pulld.dev',
      repository: 'harlan-zw/pulld',
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      prompt: 'Fix CI',
      allowedOutputs: ['propose_patch'],
      skipSnapshot: true,
      relayToken: 'static-client-token',
      verifyCommand: 'pnpm test:run',
      runVerify,
      onLog: () => {},
      fetch: fetchFn,
      createWebSocket: (url) => {
        const sock = new MockActionSocket(url)
        sockets.push(sock)
        queueMicrotask(() => {
          sock.open()
          const jobId = getJobId()
          sock.receive({
            _tag: 'RelayEvent',
            event: {
              seq: 1,
              ts: 1,
              jobId,
              type: 'job.proposal',
              round: 1,
              proposal: {
                type: 'propose_patch',
                title: 'evil ci edit',
                body: 'evil',
                diff: 'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml\n--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n@@ -1 +1 @@\n-a\n+b\n',
              },
            },
          })
          sock.receive({
            _tag: 'RelayEvent',
            event: { seq: 2, ts: 2, jobId, type: 'job.completed', status: 'succeeded' },
          })
        })
        return sock
      },
    })

    expect(res._tag).toBe('Ok')
    expect(runVerify).not.toHaveBeenCalled()
    const verifyFrame = sockets[0]!.sent.find(f => f._tag === 'ClientVerifyResult')
    expect(verifyFrame).toMatchObject({ _tag: 'ClientVerifyResult', round: 1, passed: false })
    if (verifyFrame && verifyFrame._tag === 'ClientVerifyResult')
      expect(verifyFrame.outputTail).toContain('Blocked by protected path policy')
  })

  it('parses INPUT_METADATA_JSON and passes it through to JobSpec.metadata', async () => {
    let submittedJob: Record<string, unknown> | null = null
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/v1/jobs') && init?.method === 'POST') {
        submittedJob = JSON.parse(String(init.body)) as Record<string, unknown>
        return new Response(JSON.stringify({ message: 'offline' }), { status: 503 })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch

    const okRes = await runActionFromEnv({
      INPUT_RELAY_URL: 'https://relay.pulld.dev',
      GITHUB_REPOSITORY: 'harlan-zw/pulld',
      GITHUB_SHA: 'abcdef1234567890abcdef1234567890abcdef12',
      INPUT_PROMPT: 'Check risk profile',
      INPUT_SKIP_SNAPSHOT: 'true',
      INPUT_WAIT_FOR_DAEMON_SEC: '15',
      INPUT_METADATA_JSON: JSON.stringify({ riskTier: 'high', source: 'brain' }),
      PULLD_CLIENT_TOKEN: 'static-client-token',
    }, {
      fetch: fetchFn,
      onLog: () => {},
    })

    expect(okRes._tag).toBe('Ok')
    expect(submittedJob).toMatchObject({
      metadata: { riskTier: 'high', source: 'brain' },
    })

    const badJson = await runActionFromEnv({
      INPUT_RELAY_URL: 'https://relay.pulld.dev',
      GITHUB_REPOSITORY: 'harlan-zw/pulld',
      GITHUB_SHA: 'abcdef1234567890abcdef1234567890abcdef12',
      INPUT_PROMPT: 'Check risk profile',
      INPUT_METADATA_JSON: '{bad json',
    })
    expect(badJson).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration' } })

    const nonObject = await runActionFromEnv({
      INPUT_RELAY_URL: 'https://relay.pulld.dev',
      GITHUB_REPOSITORY: 'harlan-zw/pulld',
      GITHUB_SHA: 'abcdef1234567890abcdef1234567890abcdef12',
      INPUT_PROMPT: 'Check risk profile',
      INPUT_METADATA_JSON: '[1, 2, 3]',
    })
    expect(nonObject).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration' } })
  })

  it('supports INPUT_TRIGGER=post_release, release event inference, and INPUT_CONTEXT_FILE merging into .pulld-context.json', async () => {
    const wsDir = await mkdtemp(join(tmpdir(), 'pulld-action-postrel-'))
    tempDirs.push(wsDir)
    await writeFile(join(wsDir, 'index.ts'), 'export const ok = true\n', 'utf8')
    const smokeContextPath = join(wsDir, 'smoke-context.json')
    await writeFile(smokeContextPath, JSON.stringify({
      releaseTag: 'v0.5.0',
      deployUrl: 'https://pulld.example.dev',
      smokeExitCode: 1,
      smokePassed: false,
      smokeOutput: 'HTTP 500 on /health',
    }), 'utf8')

    let submittedJob: Record<string, unknown> | null = null
    let uploadedArchive: Uint8Array | null = null
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/v1/snapshots/') && init?.method === 'PUT') {
        uploadedArchive = init.body instanceof Uint8Array ? init.body : null
        return new Response(JSON.stringify({ url }), { status: 200 })
      }
      if (url.endsWith('/v1/jobs') && init?.method === 'POST') {
        submittedJob = JSON.parse(String(init.body)) as Record<string, unknown>
        return new Response(JSON.stringify({ message: 'offline' }), { status: 503 })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch

    const res = await runActionFromEnv({
      INPUT_RELAY_URL: 'https://relay.pulld.dev',
      GITHUB_REPOSITORY: 'harlan-zw/pulld',
      GITHUB_SHA: 'abcdef1234567890abcdef1234567890abcdef12',
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_WORKSPACE: wsDir,
      INPUT_PROMPT: 'Verify post-release smoke failure',
      INPUT_TRIGGER: 'post_release',
      INPUT_CONTEXT_FILE: smokeContextPath,
      PULLD_CLIENT_TOKEN: 'static-client-token',
    }, {
      fetch: fetchFn,
      onLog: () => {},
    })

    expect(res._tag).toBe('Ok')
    expect(submittedJob).toMatchObject({ trigger: 'post_release' })
    expect(uploadedArchive).not.toBeNull()

    // Inspect .pulld-context.json packed inside the uploaded snapshot archive
    const extractDir = await mkdtemp(join(tmpdir(), 'pulld-action-ctx-extract-'))
    tempDirs.push(extractDir)
    const archivePath = join(extractDir, 'snap.tar.gz')
    await writeFile(archivePath, Buffer.from(uploadedArchive!))
    await execFileAsync('tar', ['-xzf', archivePath, '-C', extractDir])
    const contextJson = JSON.parse(await readFile(join(extractDir, '.pulld-context.json'), 'utf8')) as Record<string, unknown>
    expect(contextJson).toMatchObject({
      eventName: 'workflow_dispatch',
      releaseTag: 'v0.5.0',
      deployUrl: 'https://pulld.example.dev',
      smokeExitCode: 1,
      smokePassed: false,
      smokeOutput: 'HTTP 500 on /health',
    })

    // release event infers post_release trigger when INPUT_TRIGGER is omitted
    submittedJob = null
    const inferredRes = await runActionFromEnv({
      INPUT_RELAY_URL: 'https://relay.pulld.dev',
      GITHUB_REPOSITORY: 'harlan-zw/pulld',
      GITHUB_SHA: 'abcdef1234567890abcdef1234567890abcdef12',
      GITHUB_EVENT_NAME: 'release',
      INPUT_PROMPT: 'Verify release',
      INPUT_SKIP_SNAPSHOT: 'true',
      PULLD_CLIENT_TOKEN: 'static-client-token',
    }, {
      fetch: fetchFn,
      onLog: () => {},
    })
    expect(inferredRes._tag).toBe('Ok')
    expect(submittedJob).toMatchObject({ trigger: 'post_release' })

    // Invalid trigger or unreadable context file returns Configuration error
    const badTrigger = await runActionFromEnv({
      INPUT_RELAY_URL: 'https://relay.pulld.dev',
      GITHUB_REPOSITORY: 'harlan-zw/pulld',
      GITHUB_SHA: 'abcdef1234567890abcdef1234567890abcdef12',
      INPUT_PROMPT: 'Verify release',
      INPUT_TRIGGER: 'not_a_trigger',
    })
    expect(badTrigger).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration' } })

    const missingContext = await runActionFromEnv({
      INPUT_RELAY_URL: 'https://relay.pulld.dev',
      GITHUB_REPOSITORY: 'harlan-zw/pulld',
      GITHUB_SHA: 'abcdef1234567890abcdef1234567890abcdef12',
      INPUT_PROMPT: 'Verify release',
      INPUT_CONTEXT_FILE: join(wsDir, 'does-not-exist.json'),
    })
    expect(missingContext).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration' } })
  })
})
