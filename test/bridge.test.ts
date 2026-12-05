import type { BridgeRelay } from '../src/bridge-relay.ts'
import type { BridgeEvent, LocalBridge } from '../src/bridge.ts'
import type { AgentProvider, AgentRequest } from '../src/types.ts'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  formatOpenAIChatResponse,
  parseOpenAIChatRequest,
  parseRelayFrame,
  parseWorkerFrame,
} from '../src/bridge-protocol.ts'
import { startBridgeRelay } from '../src/bridge-relay.ts'
import { openAIChatRequestToAgentRequest, startLocalBridge, toWorkerWebSocketUrl } from '../src/bridge.ts'
import { parseCliArguments } from '../src/cli-arguments.ts'
import { createOpenAICompatibleProvider } from '../src/providers.ts'
import { ok } from '../src/types.ts'

const relays: BridgeRelay[] = []
const bridges: LocalBridge[] = []
const extraServers: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  await Promise.all(bridges.splice(0).map(bridge => bridge.close({ force: true })))
  await Promise.all(relays.splice(0).map(relay => relay.close()))
  await Promise.all(extraServers.splice(0).map(server => server.close()))
})

const WORKER_TOKEN = 'worker-secret-token-for-bridge-tests'
const CLIENT_TOKEN = 'client-secret-token-for-bridge-tests'

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('bridge protocol parsers and helpers', () => {
  it('parses valid worker and relay frames and rejects invalid frames', () => {
    const hello = parseWorkerFrame(JSON.stringify({
      _tag: 'Hello',
      token: WORKER_TOKEN,
      workerId: 'laptop-1',
      providerId: 'claude-cli',
      maxConcurrency: 2,
    }))
    expect(hello._tag).toBe('Ok')

    const welcome = parseRelayFrame(JSON.stringify({ _tag: 'Welcome', workerId: 'laptop-1' }))
    expect(welcome._tag).toBe('Ok')

    expect(parseWorkerFrame('{invalid')._tag).toBe('Err')
    expect(parseWorkerFrame({ _tag: 'Hello', token: '', workerId: 'a', providerId: 'b', maxConcurrency: 1 })._tag).toBe('Err')
    expect(parseRelayFrame({ _tag: 'Unknown' })._tag).toBe('Err')
  })

  it('validates OpenAI chat requests including tool messages and rejects streaming', () => {
    const parsed = parseOpenAIChatRequest({
      model: 'local-agent',
      max_completion_tokens: 1024,
      stream: false,
      messages: [
        { role: 'system', content: 'You review code.' },
        { role: 'user', content: 'Inspect src/index.ts' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/index.ts"}' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', name: 'read_file', content: 'export const x = 1' },
      ],
      tools: [
        { type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object' } } },
      ],
    })
    expect(parsed._tag).toBe('Ok')
    if (parsed._tag === 'Ok') {
      const controller = new AbortController()
      const agentReq = openAIChatRequestToAgentRequest(parsed.value, controller.signal, '/repo')
      expect(agentReq.maxOutputTokens).toBe(1024)
      expect(agentReq.workspace).toBe('/repo')
      expect(agentReq.messages).toHaveLength(4)
      expect(agentReq.messages[2]).toEqual({
        role: 'assistant',
        content: '[Tool call call_1: read_file({"path":"src/index.ts"})]',
      })
      expect(agentReq.messages[3]).toEqual({
        role: 'user',
        content: '[Tool result read_file (call_1)]:\nexport const x = 1',
      })
    }

    expect(parseOpenAIChatRequest({
      model: 'local-agent',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    })._tag).toBe('Err')
  })

  it('formats standard OpenAI chat completion responses and normalizes worker WS URLs', () => {
    const response = formatOpenAIChatResponse({
      id: 'chatcmpl-123',
      model: 'local-claude',
      text: 'All clear.',
      usage: { inputTokens: 42, outputTokens: 11, costUsd: null },
      created: 1_700_000_000,
    })
    expect(response).toEqual({
      id: 'chatcmpl-123',
      object: 'chat.completion',
      created: 1_700_000_000,
      model: 'local-claude',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'All clear.' } }],
      usage: { prompt_tokens: 42, completion_tokens: 11, total_tokens: 53 },
    })

    expect(toWorkerWebSocketUrl('https://relay.example.com')).toBe('wss://relay.example.com/worker/connect')
    expect(toWorkerWebSocketUrl('http://127.0.0.1:8787/')).toBe('ws://127.0.0.1:8787/worker/connect')
    expect(toWorkerWebSocketUrl('wss://relay.example.com/worker/connect')).toBe('wss://relay.example.com/worker/connect')
  })
})

describe('local agent proxy bridge and node relay', () => {
  it('completes a full round-trip through createOpenAICompatibleProvider, relay, and local bridge including extended WS frames', async () => {
    const relay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      waitForWorkerMs: 1000,
    })
    relays.push(relay)

    const seenRequests: AgentRequest[] = []
    const localProvider: AgentProvider = {
      id: 'mock-local-claude',
      async generate(request) {
        seenRequests.push(request)
        const lastMessage = request.messages[request.messages.length - 1]?.content ?? ''
        return ok({
          text: `echo:${lastMessage.length}:${lastMessage.slice(0, 12)}`,
          usage: { inputTokens: 120, outputTokens: 34, costUsd: null },
        })
      },
    }

    const bridge = startLocalBridge({
      relayUrl: relay.url,
      token: WORKER_TOKEN,
      provider: localProvider,
      workerId: 'test-laptop',
      maxConcurrency: 2,
    })
    bridges.push(bridge)
    await bridge.waitUntilConnected(3000)

    const healthResponse = await fetch(`${relay.url}/health`)
    expect(healthResponse.status).toBe(200)
    expect(await healthResponse.json()).toEqual({
      ok: true,
      connectedWorkers: 1,
      activeJobs: 0,
      queuedJobs: 0,
    })

    const providerResult = createOpenAICompatibleProvider({
      baseUrl: `${relay.url}/v1`,
      model: 'local-claude',
      apiKey: CLIENT_TOKEN,
      maxInputCharacters: 200_000,
    })
    expect(providerResult._tag).toBe('Ok')
    if (providerResult._tag !== 'Ok')
      return

    // > 65_536 bytes exercises RFC 6455 64-bit extended payload length (127)
    const largePrompt = `HEAD-${'a'.repeat(70_000)}`
    const response = await providerResult.value.generate({
      messages: [
        { role: 'system', content: 'Be terse.' },
        { role: 'user', content: largePrompt },
      ],
      maxOutputTokens: 256,
      signal: new AbortController().signal,
    })

    expect(response._tag).toBe('Ok')
    if (response._tag === 'Ok') {
      expect(response.value.text).toBe(`echo:${largePrompt.length}:HEAD-aaaaaaa`)
      expect(response.value.usage).toEqual({ inputTokens: 120, outputTokens: 34, costUsd: null })
    }
    expect(seenRequests).toHaveLength(1)
    expect(seenRequests[0]?.maxOutputTokens).toBe(256)
    expect(relay.stats()).toEqual({ connectedWorkers: 1, activeJobs: 0, queuedJobs: 0 })
  })

  it('rejects unauthorized HTTP clients and unauthorized bridge workers', async () => {
    const relay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      waitForWorkerMs: 50,
    })
    relays.push(relay)

    const noAuth = await fetch(`${relay.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(noAuth.status).toBe(401)

    const wrongClient = await fetch(`${relay.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': 'Bearer wrong-client-token' },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(wrongClient.status).toBe(401)

    const events: BridgeEvent[] = []
    const badWorker = startLocalBridge({
      relayUrl: relay.url,
      token: 'wrong-worker-token',
      provider: {
        id: 'mock-local',
        generate: async () => ok({ text: 'never', usage: { inputTokens: 1, outputTokens: 1, costUsd: null } }),
      },
      onEvent: event => events.push(event),
    })
    bridges.push(badWorker)

    await expect(badWorker.waitUntilConnected(3000)).rejects.toThrow(/Unauthorized/i)
    expect(events.some(event => event._tag === 'AuthRejected')).toBe(true)
    expect(relay.stats().connectedWorkers).toBe(0)
  })

  it('waits waitForWorkerMs and falls back seamlessly to an API provider when no worker is online', async () => {
    const fallbackRequests: Array<{ authorization: string | undefined, body: unknown }> = []
    const fallbackServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(Buffer.from(chunk)))
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string }
        fallbackRequests.push({ authorization: req.headers.authorization, body: parsed })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(formatOpenAIChatResponse({
          id: 'chatcmpl-fallback',
          model: parsed.model,
          text: 'served-by-fallback',
          usage: { inputTokens: 15, outputTokens: 7, costUsd: null },
        })))
      })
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
      throw new Error('Could not determine fallback server port.')

    const relay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      waitForWorkerMs: 60,
      fallback: {
        baseUrl: `http://127.0.0.1:${fallbackAddress.port}/v1`,
        apiKey: 'fallback-api-key',
        model: 'gpt-fallback',
      },
    })
    relays.push(relay)

    const providerResult = createOpenAICompatibleProvider({
      baseUrl: `${relay.url}/v1`,
      model: 'local-preferred',
      apiKey: CLIENT_TOKEN,
    })
    expect(providerResult._tag).toBe('Ok')
    if (providerResult._tag !== 'Ok')
      return

    const startedAt = Date.now()
    const result = await providerResult.value.generate({
      messages: [{ role: 'user', content: 'Hello from CI' }],
      maxOutputTokens: 128,
      signal: new AbortController().signal,
    })
    const elapsed = Date.now() - startedAt

    expect(elapsed).toBeGreaterThanOrEqual(45)
    expect(result._tag).toBe('Ok')
    if (result._tag === 'Ok') {
      expect(result.value.text).toBe('served-by-fallback')
      expect(result.value.usage).toEqual({ inputTokens: 15, outputTokens: 7, costUsd: null })
    }
    expect(fallbackRequests).toHaveLength(1)
    expect(fallbackRequests[0]?.authorization).toBe('Bearer fallback-api-key')
    expect((fallbackRequests[0]?.body as { model: string }).model).toBe('gpt-fallback')
  })

  it('returns HTTP 503 with Retry-After when offline without fallback', async () => {
    const relay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      waitForWorkerMs: 50,
    })
    relays.push(relay)

    const response = await fetch(`${relay.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${CLIENT_TOKEN}`,
      },
      body: JSON.stringify({
        model: 'local-claude',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    })

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('30')
    expect(await response.json()).toEqual({
      error: {
        message: 'No local Octorun bridge worker is online.',
        type: 'worker_unavailable',
      },
    })
  })

  it('dispatches a queued request as soon as a worker connects within waitForWorkerMs', async () => {
    const relay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      waitForWorkerMs: 2000,
    })
    relays.push(relay)

    const requestPromise = fetch(`${relay.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${CLIENT_TOKEN}`,
      },
      body: JSON.stringify({
        model: 'local-claude',
        messages: [{ role: 'user', content: 'wake up' }],
      }),
    })

    await new Promise(resolve => setTimeout(resolve, 60))
    expect(relay.stats().queuedJobs).toBe(1)

    const bridge = startLocalBridge({
      relayUrl: relay.url,
      token: WORKER_TOKEN,
      provider: {
        id: 'mock-local',
        generate: async () => ok({ text: 'awake', usage: { inputTokens: 5, outputTokens: 2, costUsd: null } }),
      },
    })
    bridges.push(bridge)

    const response = await requestPromise
    expect(response.status).toBe(200)
    const body = await response.json() as { choices: Array<{ message: { content: string } }> }
    expect(body.choices[0]?.message.content).toBe('awake')
  })

  it('propagates ChatCancel to the local provider when the HTTP client aborts mid-turn', async () => {
    const relay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
    })
    relays.push(relay)

    const started = createDeferred<void>()
    const aborted = createDeferred<void>()

    const bridge = startLocalBridge({
      relayUrl: relay.url,
      token: WORKER_TOKEN,
      provider: {
        id: 'slow-local',
        generate: request => new Promise((resolve) => {
          started.resolve()
          request.signal.addEventListener('abort', () => {
            aborted.resolve()
            resolve({ _tag: 'Err', error: { _tag: 'Permanent', message: 'cancelled' } })
          }, { once: true })
        }),
      },
    })
    bridges.push(bridge)
    await bridge.waitUntilConnected(3000)

    const clientController = new AbortController()
    const fetchPromise = fetch(`${relay.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${CLIENT_TOKEN}`,
      },
      body: JSON.stringify({
        model: 'slow-local',
        messages: [{ role: 'user', content: 'long running task' }],
      }),
      signal: clientController.signal,
    }).catch((error: unknown) => error)

    await started.promise
    expect(relay.stats().activeJobs).toBe(1)

    clientController.abort(new Error('Client gave up'))
    await Promise.race([
      aborted.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for ChatCancel')), 3000)),
    ])
    await fetchPromise

    expect(relay.stats().activeJobs).toBe(0)
  })

  it('auto-reconnects the local bridge after a relay restart', async () => {
    const relay1 = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      waitForWorkerMs: 2000,
    })
    const relayPort = Number(new URL(relay1.url).port)
    let relay1Closed = false
    relays.push({
      ...relay1,
      close: async () => {
        if (!relay1Closed) {
          relay1Closed = true
          await relay1.close()
        }
      },
    })

    const disconnected = createDeferred<void>()
    let connectCount = 0
    const bridge = startLocalBridge({
      relayUrl: relay1.url,
      token: WORKER_TOKEN,
      initialReconnectMs: 40,
      maxReconnectMs: 120,
      provider: {
        id: 'reconnecting-local',
        generate: async request => ok({
          text: `turn:${request.messages[0]?.content ?? ''}`,
          usage: { inputTokens: 8, outputTokens: 4, costUsd: null },
        }),
      },
      onEvent(event) {
        if (event._tag === 'Connected')
          connectCount++
        if (event._tag === 'Disconnected')
          disconnected.resolve()
      },
    })
    bridges.push(bridge)
    await bridge.waitUntilConnected(3000)
    expect(connectCount).toBe(1)

    const first = await fetch(`${relay1.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${CLIENT_TOKEN}` },
      body: JSON.stringify({ model: 'local', messages: [{ role: 'user', content: 'before-restart' }] }),
    })
    expect(first.status).toBe(200)

    relay1Closed = true
    await relay1.close()
    await disconnected.promise

    const relay2 = await startBridgeRelay({
      port: relayPort,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      waitForWorkerMs: 2000,
    })
    relays.push(relay2)

    await bridge.waitUntilConnected(3000)
    expect(connectCount).toBeGreaterThanOrEqual(2)
    expect(relay2.stats().connectedWorkers).toBe(1)

    const second = await fetch(`${relay2.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${CLIENT_TOKEN}` },
      body: JSON.stringify({ model: 'local', messages: [{ role: 'user', content: 'after-restart' }] }),
    })
    expect(second.status).toBe(200)
    const payload = await second.json() as { choices: Array<{ message: { content: string } }> }
    expect(payload.choices[0]?.message.content).toBe('turn:after-restart')
  })

  it('enforces maxBodyBytes, jobTimeoutMs cancellation, concurrency queueing, and graceful drain on close', async () => {
    const relay = await startBridgeRelay({
      port: 0,
      workerToken: WORKER_TOKEN,
      clientToken: CLIENT_TOKEN,
      maxBodyBytes: 512,
      waitForWorkerMs: 2000,
      jobTimeoutMs: 120,
      heartbeatIntervalMs: 40,
    })
    relays.push(relay)

    const oversized = JSON.stringify({ model: 'local', messages: [{ role: 'user', content: 'x'.repeat(800) }] })
    const tooLarge = await fetch(`${relay.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${CLIENT_TOKEN}` },
      body: oversized,
    })
    expect(tooLarge.status).toBe(413)

    const timedOutCancelled = createDeferred<void>()
    let activeNow = 0
    let maxObservedConcurrency = 0
    const firstGate = createDeferred<void>()
    const firstStarted = createDeferred<void>()
    const drainGate = createDeferred<void>()
    const drainStarted = createDeferred<void>()

    const bridge = startLocalBridge({
      relayUrl: relay.url,
      token: WORKER_TOKEN,
      maxConcurrency: 1,
      provider: {
        id: 'bounded-local',
        async generate(request) {
          const text = request.messages[0]?.content ?? ''
          if (text === 'stall') {
            return await new Promise((resolve) => {
              request.signal.addEventListener('abort', () => {
                timedOutCancelled.resolve()
                resolve({ _tag: 'Err', error: { _tag: 'Permanent', message: 'aborted' } })
              }, { once: true })
            })
          }
          activeNow++
          maxObservedConcurrency = Math.max(maxObservedConcurrency, activeNow)
          if (text === 'first') {
            firstStarted.resolve()
            await firstGate.promise
          }
          if (text === 'drain') {
            drainStarted.resolve()
            await drainGate.promise
          }
          activeNow--
          return ok({ text: `done:${text}`, usage: { inputTokens: 4, outputTokens: 2, costUsd: null } })
        },
      },
    })
    bridges.push(bridge)
    await bridge.waitUntilConnected(3000)

    // Verify jobTimeoutMs returns 504 and sends ChatCancel to the local provider
    const timeoutRes = await fetch(`${relay.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${CLIENT_TOKEN}` },
      body: JSON.stringify({ model: 'local', messages: [{ role: 'user', content: 'stall' }] }),
    })
    expect(timeoutRes.status).toBe(504)
    await timedOutCancelled.promise

    // Verify maxConcurrency: 1 queues the second request until the first finishes
    const req1 = fetch(`${relay.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${CLIENT_TOKEN}` },
      body: JSON.stringify({ model: 'local', messages: [{ role: 'user', content: 'first' }] }),
    })
    await firstStarted.promise
    const req2 = fetch(`${relay.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${CLIENT_TOKEN}` },
      body: JSON.stringify({ model: 'local', messages: [{ role: 'user', content: 'second' }] }),
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(relay.stats().queuedJobs).toBe(1)

    firstGate.resolve()
    const [res1, res2] = await Promise.all([req1, req2])
    expect(res1.status).toBe(200)
    expect(res2.status).toBe(200)
    expect(maxObservedConcurrency).toBe(1)

    // Verify graceful bridge.close() drains an in-flight job before disconnecting
    const drainReq = fetch(`${relay.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${CLIENT_TOKEN}` },
      body: JSON.stringify({ model: 'local', messages: [{ role: 'user', content: 'drain' }] }),
    })
    await drainStarted.promise
    const closingPromise = bridge.close()
    drainGate.resolve()
    const drainRes = await drainReq
    expect(drainRes.status).toBe(200)
    const drainBody = await drainRes.json() as { choices: Array<{ message: { content: string } }> }
    expect(drainBody.choices[0]?.message.content).toBe('done:drain')
    await closingPromise
  })

  it('parses CLI arguments for bridge, relay, and fork-safe action modes', () => {
    const bridgeArgs = parseCliArguments(['bridge', '--relay', 'https://relay.example.com', '--provider', 'acp', '--command', 'claude-agent-acp', '--concurrency', '3', '--worker-id', 'macbook'])
    expect(bridgeArgs._tag).toBe('Ok')
    if (bridgeArgs._tag === 'Ok') {
      expect(bridgeArgs.value).toMatchObject({
        _tag: 'Bridge',
        relayUrl: 'https://relay.example.com',
        provider: 'acp',
        command: 'claude-agent-acp',
        concurrency: 3,
        workerId: 'macbook',
      })
    }

    const relayArgs = parseCliArguments(['relay', '--host', '0.0.0.0', '--port', '8787', '--wait-ms', '20000', '--fallback-url', 'https://openrouter.ai/api/v1', '--fallback-model', 'anthropic/claude-sonnet-4.5'])
    expect(relayArgs._tag).toBe('Ok')
    if (relayArgs._tag === 'Ok') {
      expect(relayArgs.value).toMatchObject({
        _tag: 'Relay',
        host: '0.0.0.0',
        port: 8787,
        waitMs: 20_000,
        fallbackUrl: 'https://openrouter.ai/api/v1',
        fallbackModel: 'anthropic/claude-sonnet-4.5',
      })
    }

    const actionOut = parseCliArguments(['action', '--dry-run', '--relay-url', 'https://relay.example.com', '--output-file', 'review.json'])
    expect(actionOut._tag).toBe('Ok')
    if (actionOut._tag === 'Ok') {
      expect(actionOut.value).toMatchObject({
        _tag: 'Action',
        dryRun: true,
        relayUrl: 'https://relay.example.com',
        outputFile: 'review.json',
      })
    }

    const actionBoth = parseCliArguments(['action', '--output-file', 'a.json', '--publish-file', 'b.json'])
    expect(actionBoth._tag).toBe('Err')
  })

  it('keeps the Node event loop alive across WebSocket disconnect until reconnect fires', () => {
    const bridgeModuleUrl = new URL('../src/bridge.ts', import.meta.url).href
    const script = `
      import { startLocalBridge } from ${JSON.stringify(bridgeModuleUrl)};
      let attempts = 0;
      class DropOnceWebSocket extends EventTarget {
        static OPEN = 1;
        static CONNECTING = 0;
        static CLOSED = 3;
        readyState = 0;
        constructor() {
          super();
          attempts += 1;
          const attempt = attempts;
          queueMicrotask(() => {
            this.readyState = 1;
            this.dispatchEvent(new Event('open'));
            queueMicrotask(() => {
              const msg = new Event('message');
              msg.data = JSON.stringify({ _tag: 'Welcome', workerId: 'test-worker' });
              this.dispatchEvent(msg);
              if (attempt === 1) {
                queueMicrotask(() => {
                  this.readyState = 3;
                  const closeEvt = new Event('close');
                  closeEvt.code = 1006;
                  closeEvt.reason = '';
                  this.dispatchEvent(closeEvt);
                });
              }
            });
          });
        }
        send() {}
        close() {
          if (this.readyState === 3) return;
          this.readyState = 3;
          const closeEvt = new Event('close');
          closeEvt.code = 1000;
          closeEvt.reason = 'closed';
          this.dispatchEvent(closeEvt);
        }
      }
      const events = [];
      let connectedCount = 0;
      const bridge = startLocalBridge({
        relayUrl: 'https://relay.example.com',
        token: 'test-token',
        workerId: 'test-worker',
        initialReconnectMs: 40,
        maxReconnectMs: 80,
        WebSocket: DropOnceWebSocket,
        provider: { id: 'noop', run: async () => ({ _tag: 'Err', error: { _tag: 'Transient', message: 'noop' } }) },
        onEvent(event) {
          events.push(event._tag);
          if (event._tag === 'Connected') {
            connectedCount += 1;
            if (connectedCount === 2) {
              void bridge.close({ force: true });
            }
          }
        },
      });
      process.on('exit', () => {
        process.stdout.write(JSON.stringify(events));
      });
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      encoding: 'utf8',
      timeout: 5000,
    })
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    const events = JSON.parse(result.stdout) as string[]
    expect(events).toEqual(['Connected', 'Disconnected', 'Reconnecting', 'Connected'])
  })
})
