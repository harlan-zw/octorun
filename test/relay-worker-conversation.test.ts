import { describe, expect, it, vi } from 'vitest'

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

// Minimal WebSocketRequestResponsePair stub for DurableObject constructor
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
  close: (code?: number, reason?: string) => void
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

describe('cloudflare Worker relay /v1/jobs/conversation routing', () => {
  const HEAD_SHA = 'a'.repeat(40)
  const BASE_SHA = 'b'.repeat(40)
  const CLIENT_TOKEN = 'cf-client-secret'
  const BRIDGE_SECRET = 'cf-bridge-secret'

  function makeConversationBody() {
    return {
      repository: 'harlan-zw/octorun',
      pullRequestNumber: 42,
      headSha: HEAD_SHA,
      baseSha: BASE_SHA,
      snapshot: { headSha: HEAD_SHA, baseSha: BASE_SHA, title: 'Fix', body: '', files: [] },
      conversation: {
        commentId: 99,
        question: 'Can you clarify?',
        reviewedHeadSha: HEAD_SHA,
        finding: null,
        history: [],
      },
    }
  }

  it('routes /v1/jobs/conversation with auth, 2 MiB body cap, review-job worker selection, and JobCancel on abort', async () => {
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

    const sockets: FakeDurableSocket[] = []
    const ctx = {
      setWebSocketAutoResponse: () => {},
      acceptWebSocket: (ws: FakeDurableSocket) => sockets.push(ws),
      getWebSockets: () => sockets,
    }
    const env = {
      OCTORUN_CLIENT_TOKEN: CLIENT_TOKEN,
      OCTORUN_BRIDGE_SECRET: BRIDGE_SECRET,
      WAIT_FOR_WORKER_MS: '50',
      JOB_TIMEOUT_MS: '5000',
      BRIDGE_RELAY: {
        getByName: () => relay,
      },
    }
    const relay = new BridgeRelay(ctx as never, env as never)

    // 1. Unauthorized request rejected with 401
    const unauthRes = await workerHandler.fetch(
      new Request('https://relay.example.workers.dev/v1/jobs/conversation', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(makeConversationBody()),
      }),
      env as never,
    )
    expect(unauthRes.status).toBe(401)

    // 2. Oversized >2 MiB body rejected with 413
    const oversizedRes = await workerHandler.fetch(
      new Request('https://relay.example.workers.dev/v1/jobs/conversation', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${CLIENT_TOKEN}`,
        },
        body: JSON.stringify({ ...makeConversationBody(), extra: 'x'.repeat(2 * 1024 * 1024 + 100) }),
      }),
      env as never,
    )
    expect(oversizedRes.status).toBe(413)

    // 3. Chat-only worker is skipped for /v1/jobs/conversation -> 503
    const chatOnlySocket = createFakeSocket({
      authenticated: true,
      workerId: 'chat-only',
      providerId: 'ollama',
      maxConcurrency: 2,
      capabilities: ['chat'],
      providers: [],
    })
    sockets.push(chatOnlySocket)

    const noWorkerRes = await workerHandler.fetch(
      new Request('https://relay.example.workers.dev/v1/jobs/conversation', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${CLIENT_TOKEN}`,
        },
        body: JSON.stringify(makeConversationBody()),
      }),
      env as never,
    )
    expect(noWorkerRes.status).toBe(503)
    expect(chatOnlySocket.sent).toHaveLength(0)

    // 4. Review-job capable worker receives ConversationJobRequest and responds with ConversationJobResponse
    const reviewSocket = createFakeSocket({
      authenticated: true,
      workerId: 'review-laptop',
      providerId: 'claude',
      maxConcurrency: 2,
      capabilities: ['review-job'],
      providers: [],
    })
    sockets.push(reviewSocket)

    const pendingRes = workerHandler.fetch(
      new Request('https://relay.example.workers.dev/v1/jobs/conversation', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${CLIENT_TOKEN}`,
        },
        body: JSON.stringify(makeConversationBody()),
      }),
      env as never,
    )

    // Wait one tick for async token check and body read
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(reviewSocket.sent).toHaveLength(1)
    const sentFrame = JSON.parse(reviewSocket.sent[0]!) as { _tag: string, jobId: string, payload: Record<string, unknown> }
    expect(sentFrame._tag).toBe('ConversationJobRequest')
    expect(sentFrame.payload.pullRequestNumber).toBe(42)

    await relay.webSocketMessage(reviewSocket as never, JSON.stringify({
      _tag: 'ConversationJobResponse',
      jobId: sentFrame.jobId,
      status: 200,
      body: { ok: true, reply: 'Clarified.', providerId: 'claude', usage: { inputTokens: 10, outputTokens: 5, costUsd: null } },
    }))

    const okRes = await pendingRes
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toMatchObject({ ok: true, reply: 'Clarified.' })

    // 5. Client abort sends JobCancel frame
    const abortController = new AbortController()
    const abortedResPromise = workerHandler.fetch(
      new Request('https://relay.example.workers.dev/v1/jobs/conversation', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${CLIENT_TOKEN}`,
        },
        body: JSON.stringify(makeConversationBody()),
        signal: abortController.signal,
      }),
      env as never,
    )
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(reviewSocket.sent).toHaveLength(2)
    const secondFrame = JSON.parse(reviewSocket.sent[1]!) as { _tag: string, jobId: string }
    expect(secondFrame._tag).toBe('ConversationJobRequest')

    abortController.abort()
    const abortedRes = await abortedResPromise
    expect(abortedRes.status).toBe(499)
    expect(reviewSocket.sent).toHaveLength(3)
    expect(JSON.parse(reviewSocket.sent[2]!)).toEqual({ _tag: 'JobCancel', jobId: secondFrame.jobId })
  })
})
