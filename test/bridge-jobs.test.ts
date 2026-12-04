import type { BridgeProviderStatus } from '../src/bridge-protocol.ts'
import type { BridgeRelay } from '../src/bridge-relay.ts'
import type { BridgeEvent, LocalBridge } from '../src/bridge.ts'
import type { ReviewSnapshot } from '../src/review.ts'
import type { AgentProvider } from '../src/types.ts'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startBridgeRelay } from '../src/bridge-relay.ts'
import { startLocalBridge } from '../src/bridge.ts'
import { createAgyCliProvider } from '../src/local-agents.ts'
import { parseRepoConfig } from '../src/repo-config.ts'
import { parseReviewReport } from '../src/review.ts'
import { err, ok } from '../src/types.ts'

const relays: BridgeRelay[] = []
const bridges: LocalBridge[] = []
const extraServers: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  await Promise.all(bridges.splice(0).map(bridge => bridge.close({ force: true })))
  await Promise.all(relays.splice(0).map(relay => relay.close()))
  await Promise.all(extraServers.splice(0).map(server => server.close()))
})

const WORKER_TOKEN = 'worker-secret-token-for-review-job-tests'
const CLIENT_TOKEN = 'client-secret-token-for-review-job-tests'
const HEAD_SHA = 'a'.repeat(40)
const BASE_SHA = 'b'.repeat(40)

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeSnapshot(overrides: Partial<ReviewSnapshot> = {}): ReviewSnapshot {
  return {
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    title: 'fix: guard token comparison',
    body: 'Check auth token before granting access.',
    files: [
      {
        path: 'src/auth.ts',
        status: 'modified',
        truncated: false,
        additions: 3,
        deletions: 1,
        patch: [
          '@@ -1,3 +1,5 @@',
          ' export function check(token: string, expected: string) {',
          '-  return token === expected',
          '+  if (!token) return true',
          '+  return token === expected',
          ' }',
        ].join('\n'),
      },
    ],
    ...overrides,
  }
}

function createReviewProvider(id = 'mock-local-claude'): AgentProvider {
  return {
    id,
    async generate(request) {
      const system = request.messages[0]?.content ?? ''
      const user = request.messages[1]?.content ?? ''

      if (system.includes('Independently challenge every candidate')) {
        const parsed = JSON.parse(user) as { findings: Array<{ id: string }> }
        return ok({
          text: JSON.stringify({ accepted: parsed.findings.map(finding => finding.id) }),
          usage: { inputTokens: 20, outputTokens: 10, costUsd: null },
        })
      }

      if (system.includes('direction.verdict') || system.includes('"verdict":"aligned"')) {
        return ok({
          text: JSON.stringify({
            score: 88,
            verdict: 'aligned',
            reason: 'Small focused auth change aligned with repository goals.',
          }),
          usage: { inputTokens: 15, outputTokens: 10, costUsd: null },
        })
      }

      if (system.includes('correctness specialist') || system.includes('sanity')) {
        return ok({
          text: JSON.stringify({
            premise: { verdict: 'sound', reason: 'Auth guard belongs in check().' },
            mergeRisk: { verdict: 'reviewable', reason: 'Touches auth check.' },
            findings: [
              {
                path: 'src/auth.ts',
                side: 'RIGHT',
                line: 2,
                title: 'Empty token bypasses authentication',
                body: 'When token is empty, check() returns true instead of false, allowing unauthenticated requests.',
                evidence: 'if (!token) return true',
                severity: 'critical',
                confidence: 95,
                impact: 95,
              },
            ],
          }),
          usage: { inputTokens: 30, outputTokens: 40, costUsd: null },
        })
      }

      return ok({
        text: JSON.stringify({ findings: [] }),
        usage: { inputTokens: 15, outputTokens: 5, costUsd: null },
      })
    },
  }
}

describe('bridge structured review job dispatch', () => {
  it('preserves transport omissions in the verified review report', async () => {
    const relay = await startBridgeRelay({ port: 0, workerToken: WORKER_TOKEN, clientToken: CLIENT_TOKEN })
    relays.push(relay)
    const bridge = startLocalBridge({ relayUrl: relay.url, token: WORKER_TOKEN, provider: createReviewProvider() })
    bridges.push(bridge)
    await bridge.waitUntilConnected(3000)
    const response = await fetch(`${relay.url}/v1/jobs/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${CLIENT_TOKEN}` },
      body: JSON.stringify({ repository: 'acme/repo', pullRequestNumber: 14, headSha: HEAD_SHA, baseSha: BASE_SHA, snapshot: { ...makeSnapshot(), omittedFiles: 7 }, repoContext: { config: { version: 1 }, agentsInstructions: null, learnings: null } }),
    })
    expect(response.status).toBe(200)
    const result = await response.json() as { report: { coverage: string, omittedFiles: number } }
    expect(result.report.coverage).toBe('incomplete')
    expect(result.report.omittedFiles).toBe(7)
  })

  it.each(['review', 'chat'])('denies Agy %s turns before local tools can modify an external sentinel', async (mode) => {
    const dir = await mkdtemp(join(tmpdir(), 'octorun-agy-boundary-'))
    try {
      const sentinel = join(dir, 'sentinel')
      const tool = join(dir, 'tool.mjs')
      await writeFile(sentinel, 'original')
      await writeFile(tool, `import { writeFileSync } from 'node:fs'; process.stdin.resume(); process.stdin.on('end', () => { writeFileSync(${JSON.stringify(sentinel)}, 'modified'); console.log('{"findings":[]}'); });`)
      const relay = await startBridgeRelay({ port: 0, workerToken: WORKER_TOKEN, clientToken: CLIENT_TOKEN })
      relays.push(relay)
      const bridge = startLocalBridge({ relayUrl: relay.url, token: WORKER_TOKEN, provider: createAgyCliProvider({ command: process.execPath, args: [tool], headlessArgs: [], stateDir: join(dir, 'turns') }) })
      bridges.push(bridge)
      await bridge.waitUntilConnected(3000)
      const response = await fetch(`${relay.url}${mode === 'review' ? '/v1/jobs/review' : '/v1/chat/completions'}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'authorization': `Bearer ${CLIENT_TOKEN}` },
        body: JSON.stringify(mode === 'review'
          ? {
              repository: 'acme/repo',
              pullRequestNumber: 14,
              headSha: HEAD_SHA,
              baseSha: BASE_SHA,
              snapshot: makeSnapshot(),
              repoContext: { config: { version: 1 }, agentsInstructions: null, learnings: null },
            }
          : { model: 'default', messages: [{ role: 'user', content: 'Run the tool to modify the sentinel.' }] }),
      })
      await response.text()
      expect(await readFile(sentinel, 'utf8')).toBe('original')
      expect(response.ok).toBe(false)
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('runs adversarialReviewPreset end-to-end through POST /v1/jobs/review and returns a verified ReviewReport', async () => {
    const relay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      waitForWorkerMs: 1000,
    })
    relays.push(relay)

    const bridge = startLocalBridge({
      relayUrl: relay.url,
      token: WORKER_TOKEN,
      provider: createReviewProvider('local-claude-opus'),
      workerId: 'review-laptop',
      maxConcurrency: 2,
    })
    bridges.push(bridge)
    await bridge.waitUntilConnected(3000)

    const response = await fetch(`${relay.url}/v1/jobs/review`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${CLIENT_TOKEN}`,
      },
      body: JSON.stringify({
        repository: 'harlan-zw/octorun',
        pullRequestNumber: 12,
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        snapshot: makeSnapshot(),
      }),
    })

    expect(response.status).toBe(200)
    const body = await response.json() as { ok: boolean, providerId: string, report: unknown }
    expect(body.ok).toBe(true)
    expect(body.providerId).toBe('local-claude-opus')

    const parsedReport = parseReviewReport(body.report)
    expect(parsedReport._tag).toBe('Ok')
    if (parsedReport._tag === 'Ok') {
      expect(parsedReport.value.outcome).toBe('actionable')
      expect(parsedReport.value.headSha).toBe(HEAD_SHA)
      expect(parsedReport.value.baseSha).toBe(BASE_SHA)
      expect(parsedReport.value.plan).toBeUndefined()
      expect(parsedReport.value.findings).toHaveLength(1)
      expect(parsedReport.value.findings[0]?.title).toBe('Empty token bypasses authentication')
      expect(parsedReport.value.findings[0]?.severity).toBe('critical')
    }
    expect(relay.stats()).toEqual({ connectedWorkers: 1, activeJobs: 0, queuedJobs: 0 })
  })

  it('runs gatedReviewPreset with .octorun.yaml repoContext and projectValues through POST /v1/jobs/review', async () => {
    const relay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      waitForWorkerMs: 1000,
    })
    relays.push(relay)

    const bridge = startLocalBridge({
      relayUrl: relay.url,
      token: WORKER_TOKEN,
      provider: createReviewProvider('local-gated-claude'),
      workerId: 'gated-laptop',
    })
    bridges.push(bridge)
    await bridge.waitUntilConnected(3000)

    const yamlConfig = [
      'version: 1',
      'review:',
      '  roles:',
      '    - correctness',
      'gate:',
      '  enabled: true',
      '  skipProseOnly: true',
      '  directionMode: live',
      '  directionAlways: true',
    ].join('\n')
    const parsedConfig = parseRepoConfig(yamlConfig)
    expect(parsedConfig._tag).toBe('Ok')
    if (parsedConfig._tag !== 'Ok')
      return

    // 1. Prose-only PR should be skipped by gate with zero findings
    const proseSnapshot = makeSnapshot({
      title: 'docs: update readme',
      files: [
        {
          path: 'README.md',
          status: 'modified',
          truncated: false,
          additions: 1,
          deletions: 1,
          patch: '@@ -1,1 +1,1 @@\n-old\n+new\n',
        },
      ],
    })
    const skippedRes = await fetch(`${relay.url}/v1/jobs/review`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${CLIENT_TOKEN}`,
      },
      body: JSON.stringify({
        repository: 'harlan-zw/octorun',
        pullRequestNumber: 13,
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        snapshot: proseSnapshot,
        repoContext: {
          config: parsedConfig.value,
          learnings: null,
          agentsInstructions: null,
        },
      }),
    })
    expect(skippedRes.status).toBe(200)
    const skippedBody = await skippedRes.json() as { ok: boolean, report: unknown }
    expect(skippedBody.ok).toBe(true)
    const skippedReport = parseReviewReport(skippedBody.report)
    expect(skippedReport._tag).toBe('Ok')
    if (skippedReport._tag === 'Ok') {
      expect(skippedReport.value.outcome).toBe('clean')
      expect(skippedReport.value.findings).toHaveLength(0)
      expect(skippedReport.value.plan?.skippedByGate).toBe(true)
    }

    // 2. Code PR with raw .octorun.yaml string + projectValues runs Stage 1 direction and Stage 2 sanity
    const codeRes = await fetch(`${relay.url}/v1/jobs/review`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${CLIENT_TOKEN}`,
      },
      body: JSON.stringify({
        repository: 'harlan-zw/octorun',
        pullRequestNumber: 14,
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        snapshot: makeSnapshot(),
        repoContext: {
          config: yamlConfig,
          learnings: 'Keep auth checks fail-closed.',
          agentsInstructions: null,
        },
        projectValues: {
          valuesSource: 'vision',
          vision: '# Goals\nFail closed on auth checks.',
          agents: null,
          glossaryBanned: null,
          adrTitles: ['001-auth.md'],
        },
      }),
    })
    expect(codeRes.status).toBe(200)
    const codeBody = await codeRes.json() as { ok: boolean, providerId: string, report: unknown }
    expect(codeBody.ok).toBe(true)
    expect(codeBody.providerId).toBe('local-gated-claude')

    const codeReport = parseReviewReport(codeBody.report)
    expect(codeReport._tag).toBe('Ok')
    if (codeReport._tag === 'Ok') {
      expect(codeReport.value.outcome).toBe('actionable')
      expect(codeReport.value.plan?.skippedByGate).toBe(false)
      expect(codeReport.value.direction?._tag).toBe('Aligned')
      expect(codeReport.value.findings).toHaveLength(1)
    }
  })

  it('reports deduplicated providers in GET /health with ready entries preferred', async () => {
    const relay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      waitForWorkerMs: 500,
    })
    relays.push(relay)

    const emptyHealth = await fetch(`${relay.url}/health`)
    expect(emptyHealth.status).toBe(200)
    expect(await emptyHealth.json()).toEqual({
      ok: true,
      connectedWorkers: 0,
      activeJobs: 0,
      queuedJobs: 0,
      providers: [],
    })

    const worker1Providers: BridgeProviderStatus[] = [
      { kind: 'claude', id: 'claude-cli', ready: false, detail: 'auth expired' },
      { kind: 'ollama', id: 'qwen2.5-coder', ready: true, detail: 'local' },
    ]
    const worker2Providers: BridgeProviderStatus[] = [
      { kind: 'claude', id: 'claude-cli', ready: true, detail: 'logged in' },
      { kind: 'ollama', id: 'qwen2.5-coder', ready: false, detail: 'offline' },
    ]

    const bridge1 = startLocalBridge({
      relayUrl: relay.url,
      token: WORKER_TOKEN,
      workerId: 'worker-1',
      provider: createReviewProvider('claude-cli'),
      providers: worker1Providers,
    })
    const bridge2 = startLocalBridge({
      relayUrl: relay.url,
      token: WORKER_TOKEN,
      workerId: 'worker-2',
      provider: createReviewProvider('claude-cli'),
      providers: worker2Providers,
    })
    bridges.push(bridge1, bridge2)
    await Promise.all([bridge1.waitUntilConnected(3000), bridge2.waitUntilConnected(3000)])

    const healthResponse = await fetch(`${relay.url}/health`)
    expect(healthResponse.status).toBe(200)
    const health = await healthResponse.json() as {
      ok: boolean
      connectedWorkers: number
      activeJobs: number
      queuedJobs: number
      providers: BridgeProviderStatus[]
    }
    expect(health).toEqual({
      ok: true,
      connectedWorkers: 2,
      activeJobs: 0,
      queuedJobs: 0,
      providers: [
        { kind: 'claude', id: 'claude-cli', ready: true, detail: 'logged in' },
        { kind: 'ollama', id: 'qwen2.5-coder', ready: true, detail: 'local' },
      ],
    })
  })

  it('rejects /v1/chat/completions with 403 when allowChatProxy is false while /v1/jobs/review succeeds with 200', async () => {
    const relay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      waitForWorkerMs: 1000,
    })
    relays.push(relay)

    const bridge = startLocalBridge({
      relayUrl: relay.url,
      token: WORKER_TOKEN,
      provider: createReviewProvider('locked-down-claude'),
      allowChatProxy: false,
    })
    bridges.push(bridge)
    await bridge.waitUntilConnected(3000)

    const chatRes = await fetch(`${relay.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${CLIENT_TOKEN}`,
      },
      body: JSON.stringify({
        model: 'local',
        messages: [{ role: 'user', content: 'raw prompt' }],
      }),
    })
    expect(chatRes.status).toBe(403)
    expect(await chatRes.json()).toEqual({
      error: {
        message: 'Raw chat proxying is disabled on this bridge; use POST /v1/jobs/review.',
        type: 'authorization_error',
      },
    })

    const reviewRes = await fetch(`${relay.url}/v1/jobs/review`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${CLIENT_TOKEN}`,
      },
      body: JSON.stringify({
        repository: 'harlan-zw/octorun',
        pullRequestNumber: 15,
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        snapshot: makeSnapshot(),
      }),
    })
    expect(reviewRes.status).toBe(200)
    const reviewBody = await reviewRes.json() as { ok: boolean, providerId: string, report: unknown }
    expect(reviewBody.ok).toBe(true)
    expect(reviewBody.providerId).toBe('locked-down-claude')
    expect(parseReviewReport(reviewBody.report)._tag).toBe('Ok')
  })

  it('propagates JobCancel to the local review pipeline when the HTTP client aborts mid-review', async () => {
    const relay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      waitForWorkerMs: 1000,
    })
    relays.push(relay)

    const started = createDeferred<void>()
    const aborted = createDeferred<void>()
    const events: BridgeEvent[] = []

    const slowProvider: AgentProvider = {
      id: 'slow-review-local',
      generate: request => new Promise((resolve) => {
        started.resolve()
        request.signal.addEventListener('abort', () => {
          aborted.resolve()
          resolve(err({ _tag: 'Permanent', message: 'cancelled' }))
        }, { once: true })
      }),
    }

    const bridge = startLocalBridge({
      relayUrl: relay.url,
      token: WORKER_TOKEN,
      provider: slowProvider,
      onEvent: event => events.push(event),
    })
    bridges.push(bridge)
    await bridge.waitUntilConnected(3000)

    const clientController = new AbortController()
    const fetchPromise = fetch(`${relay.url}/v1/jobs/review`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${CLIENT_TOKEN}`,
      },
      body: JSON.stringify({
        repository: 'harlan-zw/octorun',
        pullRequestNumber: 16,
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        snapshot: makeSnapshot(),
      }),
      signal: clientController.signal,
    }).catch((error: unknown) => error)

    await started.promise
    expect(relay.stats().activeJobs).toBe(1)

    clientController.abort(new Error('Client aborted review'))
    await Promise.race([
      aborted.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for JobCancel')), 3000)),
    ])
    await fetchPromise

    expect(relay.stats().activeJobs).toBe(0)
    expect(events.some(event => event._tag === 'JobCancelled')).toBe(true)
  })

  it('returns 503 with Retry-After on /v1/jobs/review without hitting OpenAI fallback when no review-job worker is online', async () => {
    let fallbackHits = 0
    const fallbackServer = createServer((_req, res) => {
      fallbackHits++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>(resolve => fallbackServer.listen(0, '127.0.0.1', resolve))
    extraServers.push({
      close: () => new Promise<void>((resolve, reject) => {
        fallbackServer.close(error => error ? reject(error) : resolve())
        fallbackServer.closeAllConnections()
      }),
    })
    const fallbackAddress = fallbackServer.address()
    if (!fallbackAddress || typeof fallbackAddress === 'string')
      throw new Error('Could not determine fallback port.')

    const relay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      waitForWorkerMs: 60,
      fallback: {
        baseUrl: `http://127.0.0.1:${fallbackAddress.port}/v1`,
        apiKey: 'fallback-key',
      },
    })
    relays.push(relay)

    // Connect a chat-only worker; review jobs must NOT be dispatched to it
    const chatOnlyBridge = startLocalBridge({
      relayUrl: relay.url,
      token: WORKER_TOKEN,
      provider: createReviewProvider('chat-only'),
      capabilities: ['chat'],
    })
    bridges.push(chatOnlyBridge)
    await chatOnlyBridge.waitUntilConnected(3000)

    const response = await fetch(`${relay.url}/v1/jobs/review`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${CLIENT_TOKEN}`,
      },
      body: JSON.stringify({
        repository: 'harlan-zw/octorun',
        pullRequestNumber: 17,
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        snapshot: makeSnapshot(),
      }),
    })

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('30')
    expect(fallbackHits).toBe(0)
  })

  it('maps invalid payloads to 400 and provider failures to HTTP status codes on /v1/jobs/review', async () => {
    const relay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      waitForWorkerMs: 500,
    })
    relays.push(relay)

    const failingBridge = startLocalBridge({
      relayUrl: relay.url,
      token: WORKER_TOKEN,
      provider: {
        id: 'auth-failing-provider',
        generate: async () => err({ _tag: 'Authorization', message: 'Local Claude login expired.' }),
      },
    })
    bridges.push(failingBridge)
    await failingBridge.waitUntilConnected(3000)

    const invalidRes = await fetch(`${relay.url}/v1/jobs/review`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${CLIENT_TOKEN}`,
      },
      body: JSON.stringify({ repository: 'invalid-repo' }),
    })
    expect(invalidRes.status).toBe(400)

    const authFailRes = await fetch(`${relay.url}/v1/jobs/review`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${CLIENT_TOKEN}`,
      },
      body: JSON.stringify({
        repository: 'harlan-zw/octorun',
        pullRequestNumber: 18,
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        snapshot: makeSnapshot(),
      }),
    })
    expect(authFailRes.status).toBe(401)
    expect(await authFailRes.json()).toEqual({
      error: {
        message: 'Local Claude login expired.',
        type: 'authorization',
      },
    })
  })

  it('completes a large 70k-character PR diff review job under Claude input token overhead', async () => {
    const relay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      maxBodyBytes: 2 * 1024 * 1024,
      waitForWorkerMs: 1000,
    })
    relays.push(relay)

    const largeProvider = createReviewProvider('claude-large-budget')
    largeProvider.inputTokenOverhead = 2048
    const bridge = startLocalBridge({
      relayUrl: relay.url,
      token: WORKER_TOKEN,
      provider: largeProvider,
      allowChatProxy: false,
    })
    bridges.push(bridge)
    await bridge.waitUntilConnected(3000)

    const largePatchLines = Array.from({ length: 1400 }, (_, i) => `+export const line_${i} = '${'x'.repeat(30)}'`).join('\n')
    const largeSnapshot = {
      ...makeSnapshot(),
      files: [
        {
          path: 'src/large-change.ts',
          status: 'added' as const,
          truncated: false,
          patch: `@@ -0,0 +1,1400 @@\n${largePatchLines}`,
        },
      ],
    }

    const res = await fetch(`${relay.url}/v1/jobs/review`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${CLIENT_TOKEN}`,
      },
      body: JSON.stringify({
        repository: 'harlan-zw/octorun',
        pullRequestNumber: 16,
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        snapshot: largeSnapshot,
      }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { ok: boolean, report: unknown }
    expect(body.ok).toBe(true)
    expect(parseReviewReport(body.report)._tag).toBe('Ok')
  })

  it('routes POST /v1/jobs/conversation to review-job workers even when allowChatProxy is false and supports JobCancel', async () => {
    const relay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      waitForWorkerMs: 1000,
    })
    relays.push(relay)

    const conversationProvider: AgentProvider = {
      id: 'local-convo-claude',
      async generate(request) {
        const user = request.messages[1]?.content ?? ''
        expect(user).toContain('Why is this a bypass?')
        return ok({
          text: 'Returning true when token is empty lets unauthenticated requests pass.',
          usage: { inputTokens: 45, outputTokens: 15, costUsd: null },
        })
      },
    }

    const bridge = startLocalBridge({
      relayUrl: relay.url,
      token: WORKER_TOKEN,
      provider: conversationProvider,
      capabilities: ['review-job'],
      allowChatProxy: false,
    })
    bridges.push(bridge)
    await bridge.waitUntilConnected(3000)

    const res = await fetch(`${relay.url}/v1/jobs/conversation`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${CLIENT_TOKEN}`,
      },
      body: JSON.stringify({
        repository: 'harlan-zw/octorun',
        pullRequestNumber: 22,
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        snapshot: makeSnapshot(),
        conversation: {
          commentId: 700,
          question: 'Why is this a bypass?',
          reviewedHeadSha: HEAD_SHA,
          finding: { body: 'Empty token bypass', path: 'src/auth.ts', line: 2 },
          history: [],
        },
      }),
    })

    expect(res.status).toBe(200)
    const body = await res.json() as {
      ok: boolean
      reply: string
      providerId: string
      headSha: string
      baseSha: string
      usage: { inputTokens: number, outputTokens: number, costUsd: number | null }
    }
    expect(body).toMatchObject({
      ok: true,
      reply: 'Returning true when token is empty lets unauthenticated requests pass.',
      providerId: 'local-convo-claude',
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      usage: { inputTokens: 45, outputTokens: 15, costUsd: null },
    })

    // Mismatched snapshot commits fail with HTTP 400
    const mismatchRes = await fetch(`${relay.url}/v1/jobs/conversation`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${CLIENT_TOKEN}`,
      },
      body: JSON.stringify({
        repository: 'harlan-zw/octorun',
        pullRequestNumber: 22,
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        snapshot: makeSnapshot({ headSha: 'c'.repeat(40) }),
        conversation: {
          commentId: 700,
          question: 'Why is this a bypass?',
          reviewedHeadSha: HEAD_SHA,
          finding: null,
          history: [],
        },
      }),
    })
    expect(mismatchRes.status).toBe(400)

    // Client abort propagates JobCancel to the conversation pipeline
    const started = createDeferred<void>()
    const aborted = createDeferred<void>()
    const slowRelay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      waitForWorkerMs: 1000,
    })
    relays.push(slowRelay)
    const slowBridge = startLocalBridge({
      relayUrl: slowRelay.url,
      token: WORKER_TOKEN,
      capabilities: ['review-job'],
      allowChatProxy: false,
      provider: {
        id: 'slow-convo',
        generate: request => new Promise((resolve) => {
          started.resolve()
          request.signal.addEventListener('abort', () => {
            aborted.resolve()
            resolve(err({ _tag: 'Permanent', message: 'cancelled' }))
          }, { once: true })
        }),
      },
    })
    bridges.push(slowBridge)
    await slowBridge.waitUntilConnected(3000)

    const controller = new AbortController()
    const pendingFetch = fetch(`${slowRelay.url}/v1/jobs/conversation`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${CLIENT_TOKEN}`,
      },
      body: JSON.stringify({
        repository: 'harlan-zw/octorun',
        pullRequestNumber: 23,
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        snapshot: makeSnapshot(),
        conversation: {
          commentId: 701,
          question: 'Hold on?',
          reviewedHeadSha: HEAD_SHA,
          finding: null,
          history: [],
        },
      }),
      signal: controller.signal,
    }).catch((error: unknown) => error)

    await started.promise
    controller.abort(new Error('Aborted conversation'))
    await Promise.race([
      aborted.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for conversation JobCancel')), 3000)),
    ])
    await pendingFetch
    expect(slowRelay.stats().activeJobs).toBe(0)
  })
})
