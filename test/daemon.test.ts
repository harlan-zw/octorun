import type { AgentDriver, DriverRunContext, VerifyFeedback } from '../src/drivers/types.ts'
import type { DaemonProfile, PulldPlugin } from '../src/profile.ts'
import type { DaemonToRelayFrame, JobSpec, RelayToDaemonFrame } from '../src/protocol.ts'
import { describe, expect, it, vi } from 'vitest'
import { startPulldDaemon, stripSandboxPathsFromSummary } from '../src/daemon.ts'
import { DEFAULT_DAEMON_PROFILE, definePulldPlugin } from '../src/profile.ts'
import { err, ok } from '../src/types.ts'

class MockWebSocket {
  readonly url: string
  readyState = 0
  readonly sentFrames: DaemonToRelayFrame[] = []
  closedWith: { code?: number, reason?: string } | null = null
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>()

  constructor(url: string) {
    this.url = url
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  send(data: string): void {
    this.sentFrames.push(JSON.parse(data) as DaemonToRelayFrame)
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3
    this.closedWith = {
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    }
    this.dispatch('close', { code, reason })
  }

  open(): void {
    this.readyState = 1
    this.dispatch('open', {})
  }

  receiveFromRelay(frame: RelayToDaemonFrame): void {
    this.dispatch('message', { data: JSON.stringify(frame) })
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? [])
      listener(event)
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline)
      throw new Error('Timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function makeJob(overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    id: 'job-daemon-01',
    repo: {
      owner: 'acme',
      name: 'app',
      headSha: '1234567890abcdef',
      prNumber: 7,
    },
    trigger: 'pr_review',
    trustTier: 'trusted',
    prompt: 'Fix the failing unit test.',
    backend: 'claude',
    allowedOutputs: ['comment', 'post_review', 'propose_patch'],
    limits: {
      timeoutSec: 30,
      maxVerifyRounds: 2,
    },
    ...overrides,
  }
}

describe('startPulldDaemon', () => {
  it('completes DaemonHello handshake, responds to RelayPing, scrubs outputs, and runs multi-round verify loop', async () => {
    const sockets: MockWebSocket[] = []
    const resumeCalls: Array<{ sessionId: string, feedback: VerifyFeedback, round: number }> = []

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'v1' }),
      run: async (ctx: DriverRunContext) => {
        ctx.onEvent({
          type: 'agent.log',
          stream: 'thought',
          summary: 'Inspecting /home/harlan-secret/repo with token sk-ant-api03-supersecret12345',
        })
        return ok({
          sessionId: 'sess-round-1',
          finalText: 'Proposed patch round 1',
          usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.01 },
          proposals: [
            {
              type: 'propose_patch',
              title: 'Fix test with ghp_1234567890abcdef1234567890abcdef',
              body: 'Patched in /home/harlan-secret/work',
              diff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new',
            },
          ],
        })
      },
      resume: async (ctx: DriverRunContext, sessionId: string, feedback: VerifyFeedback) => {
        resumeCalls.push({ sessionId, feedback, round: ctx.round })
        ctx.onEvent({
          type: 'agent.log',
          stream: 'tool',
          summary: 'Applying fix after failed verify check',
        })
        return ok({
          sessionId,
          finalText: 'Proposed patch round 2',
          usage: { inputTokens: 80, outputTokens: 40, costUsd: 0.02 },
          proposals: [
            {
              type: 'propose_patch',
              title: 'Fix test round 2',
              body: 'Fixed assertion failure',
              diff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+fixed',
            },
          ],
        })
      },
    }

    const profile: DaemonProfile = {
      ...DEFAULT_DAEMON_PROFILE,
      concurrency: 3,
      models: { claude: 'claude-sonnet-4-6' },
      privateDetails: ['/home/harlan-secret'],
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret-token',
      daemonId: 'daemon-test-1',
      hostname: 'devbox',
      profile,
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      expect(sockets).toHaveLength(1)
      const ws = sockets[0]!
      expect(ws.url).toBe('wss://relay.example.com/ws/daemon')

      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      const hello = ws.sentFrames.find(f => f._tag === 'DaemonHello')
      expect(hello).toEqual({
        _tag: 'DaemonHello',
        version: 1,
        token: 'daemon-secret-token',
        daemonId: 'daemon-test-1',
        hostname: 'devbox',
        maxConcurrency: 3,
        drivers: [{ kind: 'claude', id: 'claude', ready: true, detail: 'v1' }],
      })

      ws.receiveFromRelay({ _tag: 'RelayPing', ts: 123456 })
      expect(ws.sentFrames.find(f => f._tag === 'DaemonPong')).toEqual({
        _tag: 'DaemonPong',
        ts: 123456,
      })

      const job = makeJob()
      ws.receiveFromRelay({ _tag: 'JobAssign', job })

      // Wait for round 1 proposal to be emitted
      await waitFor(() =>
        ws.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.event.type === 'job.proposal' && f.event.round === 1,
        ),
      )

      const eventsRound1 = ws.sentFrames
        .filter((f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> => f._tag === 'DaemonEvent')
        .map(f => f.event)

      expect(eventsRound1[0]).toEqual({
        type: 'job.claimed',
        daemonId: 'daemon-test-1',
        backend: 'claude',
        model: 'claude-sonnet-4-6',
      })

      const firstLog = eventsRound1.find(e => e.type === 'agent.log')
      expect(firstLog).toEqual({
        type: 'agent.log',
        stream: 'thought',
        summary: 'Inspecting [REDACTED_PRIVATE]/repo with token sk-ant-***',
      })

      const firstProposalEvent = eventsRound1.find(e => e.type === 'job.proposal')
      expect(firstProposalEvent?.type).toBe('job.proposal')
      if (firstProposalEvent?.type === 'job.proposal' && firstProposalEvent.proposal.type === 'propose_patch') {
        expect(firstProposalEvent.proposal.title).toBe('Fix test with ghp_***')
        expect(firstProposalEvent.proposal.body).toBe('Patched in [REDACTED_PRIVATE]/work')
      }

      // Send failed verification feedback for round 1 -> triggers driver.resume()
      ws.receiveFromRelay({
        _tag: 'JobVerifyFeedback',
        jobId: job.id,
        round: 1,
        passed: false,
        outputTail: 'AssertionError: expected fixed',
      })

      await waitFor(() =>
        ws.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.event.type === 'job.proposal' && f.event.round === 2,
        ),
      )

      expect(resumeCalls).toHaveLength(1)
      expect(resumeCalls[0]).toEqual({
        sessionId: 'sess-round-1',
        round: 2,
        feedback: {
          round: 1,
          passed: false,
          outputTail: 'AssertionError: expected fixed',
        },
      })

      // Send passing verification feedback for round 2 -> completes with succeeded
      ws.receiveFromRelay({
        _tag: 'JobVerifyFeedback',
        jobId: job.id,
        round: 2,
        passed: true,
        outputTail: 'All tests passed',
      })

      await waitFor(() =>
        ws.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.event.type === 'job.completed',
        ),
      )

      const completed = ws.sentFrames.find(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.event.type === 'job.completed',
      )
      expect(completed?.event).toEqual({
        type: 'job.completed',
        status: 'succeeded',
        usage: {
          inputTokens: 180,
          outputTokens: 90,
          costUsd: 0.03,
        },
      })
      expect(handle.activeJobIds()).toEqual([])
    }
    finally {
      await handle.stop('test complete')
    }
  })

  it('aborts an in-flight job cleanly on JobCancel', async () => {
    const sockets: MockWebSocket[] = []
    let aborted = false
    let startedResolve = (): void => {}
    const startedPromise = new Promise<void>((resolve) => {
      startedResolve = resolve
    })

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx: DriverRunContext) => {
        ctx.signal.addEventListener('abort', () => {
          aborted = true
        })
        startedResolve()
        return new Promise((resolve) => {
          ctx.signal.addEventListener('abort', () => {
            resolve(err({ _tag: 'Transient', message: 'Aborted' }))
          })
        })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'ws://127.0.0.1:8787',
      token: 'tok',
      daemonId: 'daemon-cancel',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      const job = makeJob({ id: 'job-cancel-99', limits: { timeoutSec: 60 } })
      ws.receiveFromRelay({ _tag: 'JobAssign', job })

      await startedPromise
      expect(handle.activeJobIds()).toEqual(['job-cancel-99'])

      ws.receiveFromRelay({
        _tag: 'JobCancel',
        jobId: 'job-cancel-99',
        reason: 'User cancelled run',
      })

      await waitFor(() =>
        ws.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.event.type === 'job.completed',
        ),
      )

      expect(aborted).toBe(true)
      const completed = ws.sentFrames.find(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.event.type === 'job.completed',
      )
      expect(completed?.event).toEqual({
        type: 'job.completed',
        status: 'cancelled',
        message: 'User cancelled run',
      })
      await waitFor(() => handle.activeJobIds().length === 0)
    }
    finally {
      await handle.stop()
    }
  })

  it('enforces plugin.authorizeJob rejection and plugin.filterProposal mutation', async () => {
    const sockets: MockWebSocket[] = []
    const runSpy = vi.fn(async () =>
      ok({
        finalText: 'done',
        proposals: [
          {
            type: 'comment' as const,
            target: 'pr' as const,
            number: 7,
            body: 'Original review body',
          },
          {
            type: 'create_issue' as const,
            title: 'Should be dropped',
            body: 'Drop me',
          },
        ],
      }),
    )

    const driver: AgentDriver = {
      id: 'codex',
      probe: async () => ({ kind: 'codex', id: 'codex', ready: true }),
      run: runSpy,
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const plugin: PulldPlugin = definePulldPlugin({
      name: 'test-policy-plugin',
      profileOverride: {
        driverOrder: ['codex', 'claude'],
      },
      authorizeJob: (job) => {
        if (job.repo.owner === 'blocked-org')
          return err({ _tag: 'Authorization', message: 'Repository blocked by plugin policy.' })
        return ok(undefined)
      },
      filterProposal: (proposal) => {
        if (proposal.type === 'create_issue')
          return ok(null)
        if (proposal.type === 'comment') {
          return ok({
            ...proposal,
            body: `${proposal.body}\n\n— Signed by test-policy-plugin`,
          })
        }
        return ok(proposal)
      },
    })

    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-plugin',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [
        {
          id: 'claude',
          probe: async () => ({ kind: 'claude', id: 'claude', ready: false, detail: 'missing auth' }),
          run: async () => err({ _tag: 'Permanent', message: 'should not run' }),
          resume: async () => err({ _tag: 'Permanent', message: 'should not run' }),
        },
        driver,
      ],
      plugin,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      // 1. Blocked repo rejected by plugin.authorizeJob without running driver
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-denied-01',
          backend: 'auto',
          repo: { owner: 'blocked-org', name: 'secret', headSha: 'abcdef1234567' },
        }),
      })

      await waitFor(() =>
        ws.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.jobId === 'job-denied-01' && f.event.type === 'job.completed',
        ),
      )

      expect(runSpy).not.toHaveBeenCalled()
      const deniedEvent = ws.sentFrames.find(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === 'job-denied-01' && f.event.type === 'job.completed',
      )
      expect(deniedEvent?.event).toEqual({
        type: 'job.completed',
        status: 'failed',
        message: 'Repository blocked by plugin policy.',
      })

      // 2. Allowed repo runs ready driver (codex via failover/override) and applies filterProposal
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-allowed-02',
          backend: 'auto',
          allowedOutputs: ['comment', 'create_issue'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })

      await waitFor(() =>
        ws.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.jobId === 'job-allowed-02' && f.event.type === 'job.completed',
        ),
      )

      expect(runSpy).toHaveBeenCalledTimes(1)
      const allowedProposals = ws.sentFrames.filter(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === 'job-allowed-02' && f.event.type === 'job.proposal',
      )
      expect(allowedProposals).toHaveLength(1)
      expect(allowedProposals[0]?.event).toEqual({
        type: 'job.proposal',
        round: 1,
        proposal: {
          type: 'comment',
          target: 'pr',
          number: 7,
          body: 'Original review body\n\n— Signed by test-policy-plugin',
        },
      })
    }
    finally {
      await handle.stop()
    }
  })

  it('resolves driver models with precedence: job.model > PULLD_<DRIVER>_MODEL > job.modelTier > profile.models > provider default', async () => {
    const sockets: MockWebSocket[] = []
    const observedRuns: Array<{ jobId: string, driverId: string, model: string | undefined }> = []
    const logs: string[] = []

    const makeDriver = (id: 'claude' | 'codex'): AgentDriver => ({
      id,
      probe: async () => ({ kind: id, id, ready: true }),
      run: async (ctx: DriverRunContext) => {
        observedRuns.push({ jobId: ctx.job.id, driverId: id, model: ctx.model })
        return ok({ finalText: '', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    })

    const runScenario = async (
      scenario: {
        job: JobSpec
        profileModels?: DaemonProfile['models']
        env?: NodeJS.ProcessEnv
        drivers?: AgentDriver[]
      },
    ): Promise<{ claimedModel: string | undefined, driverModel: string | undefined }> => {
      const startIndex = sockets.length
      const startRunIndex = observedRuns.length
      const handle = startPulldDaemon({
        relayUrl: 'http://localhost:8787',
        token: 'tok',
        daemonId: `daemon-tier-${scenario.job.id}`,
        profile: {
          ...DEFAULT_DAEMON_PROFILE,
          driverOrder: ['claude', 'codex'],
          models: scenario.profileModels ?? {},
        },
        drivers: scenario.drivers ?? [makeDriver('claude'), makeDriver('codex')],
        env: scenario.env ?? {},
        onLog: line => logs.push(line),
        createWebSocket: (url) => {
          const ws = new MockWebSocket(url)
          sockets.push(ws)
          return ws as unknown as WebSocket
        },
      })
      try {
        const ws = sockets[startIndex]!
        ws.open()
        await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
        ws.receiveFromRelay({ _tag: 'JobAssign', job: scenario.job })
        await waitFor(() =>
          ws.sentFrames.some(
            f => f._tag === 'DaemonEvent' && f.jobId === scenario.job.id && f.event.type === 'job.completed',
          ),
        )
        const claimed = ws.sentFrames.find(
          (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
            f._tag === 'DaemonEvent' && f.jobId === scenario.job.id && f.event.type === 'job.claimed',
        )
        const claimedModel = claimed?.event.type === 'job.claimed' ? claimed.event.model : undefined
        const driverModel = observedRuns[startRunIndex]?.model
        return { claimedModel, driverModel }
      }
      finally {
        await handle.stop()
      }
    }

    // 1. Explicit job.model beats PULLD_CLAUDE_MODEL, job.modelTier, and profile.models.
    const explicit = await runScenario({
      job: makeJob({ id: 'job-model-01', backend: 'claude', model: 'claude-explicit-1', modelTier: 'fast', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      profileModels: { claude: 'claude-profile-1' },
      env: { PULLD_CLAUDE_MODEL: 'claude-env-1', PULLD_MODEL: 'claude-global-1' },
    })
    expect(explicit).toEqual({ claimedModel: 'claude-explicit-1', driverModel: 'claude-explicit-1' })

    // 2. PULLD_<DRIVER>_MODEL beats job.modelTier and profile.models.
    const providerEnv = await runScenario({
      job: makeJob({ id: 'job-model-02', backend: 'claude', modelTier: 'fast', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      profileModels: { claude: 'claude-profile-1' },
      env: { PULLD_CLAUDE_MODEL: 'claude-env-override' },
    })
    expect(providerEnv).toEqual({ claimedModel: 'claude-env-override', driverModel: 'claude-env-override' })

    // 3. job.modelTier beats profile.models and maps per driver via resolveProviderModel.
    const claudeFast = await runScenario({
      job: makeJob({ id: 'job-model-03', backend: 'claude', modelTier: 'fast', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      profileModels: { claude: 'claude-profile-1' },
      env: {},
    })
    expect(claudeFast).toEqual({ claimedModel: 'claude-haiku-4-5', driverModel: 'claude-haiku-4-5' })

    // 4. Multi-provider failover (backend: 'auto') does NOT leak global PULLD_MODEL into fallback codex driver.
    const failoverCodex = await runScenario({
      job: makeJob({ id: 'job-model-04', backend: 'auto', modelTier: 'fast', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      drivers: [
        {
          id: 'claude',
          probe: async () => ({ kind: 'claude', id: 'claude', ready: false }),
          run: async () => err({ _tag: 'Permanent', message: 'not ready' }),
          resume: async () => err({ _tag: 'Permanent', message: 'not ready' }),
        },
        makeDriver('codex'),
      ],
      env: { PULLD_MODEL: 'claude-should-not-leak' },
    })
    expect(failoverCodex).toEqual({ claimedModel: 'gpt-5-nano', driverModel: 'gpt-5-nano' })

    // 5. When job.modelTier is unset, profile.models[driver.id] wins over tier default.
    const profileFallback = await runScenario({
      job: makeJob({ id: 'job-model-05', backend: 'claude', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      profileModels: { claude: 'claude-profile-pinned' },
      env: {},
    })
    expect(profileFallback).toEqual({ claimedModel: 'claude-profile-pinned', driverModel: 'claude-profile-pinned' })

    // 6. When both job.modelTier and profile.models are unset, resolves provider default (and handles invalid PULLD_MODEL_TIER gracefully).
    const defaultFlagship = await runScenario({
      job: makeJob({ id: 'job-model-06', backend: 'claude', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      env: {},
    })
    expect(defaultFlagship).toEqual({ claimedModel: 'claude-opus-5-5', driverModel: 'claude-opus-5-5' })

    const invalidEnvTier = await runScenario({
      job: makeJob({ id: 'job-model-07', backend: 'claude', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      env: { PULLD_MODEL_TIER: 'not-a-tier' },
    })
    expect(invalidEnvTier).toEqual({ claimedModel: undefined, driverModel: undefined })
    expect(logs.some(line => line.includes('Invalid model tier'))).toBe(true)
  })

  it('strips sandbox workspace and root temp path prefixes from agent.log summaries before emitting over relay', async () => {
    expect(stripSandboxPathsFromSummary(
      'Read: /tmp/pulld-job-QlTxWk/workspace/src/action.ts',
      '/tmp/pulld-job-QlTxWk/workspace',
    )).toBe('Read: src/action.ts')
    expect(stripSandboxPathsFromSummary(
      'Glob: /tmp/pulld-job-QlTxWk/workspace and /tmp/pulld-job-QlTxWk/agent-config/hooks.json',
      '/tmp/pulld-job-QlTxWk/workspace',
    )).toBe('Glob: . and agent-config/hooks.json')

    const sockets: MockWebSocket[] = []
    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx: DriverRunContext) => {
        ctx.onEvent({
          type: 'agent.log',
          stream: 'tool',
          summary: `Read: ${ctx.sandbox.workspaceDir}/src/action.ts`,
        })
        ctx.onEvent({
          type: 'agent.log',
          stream: 'tool',
          summary: `Glob: ${ctx.sandbox.workspaceDir}`,
        })
        return ok({ finalText: '', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-strip-paths',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({ id: 'job-strip-01', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      })

      await waitFor(() =>
        ws.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.jobId === 'job-strip-01' && f.event.type === 'job.completed',
        ),
      )

      const logSummaries = ws.sentFrames
        .filter((f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === 'job-strip-01' && f.event.type === 'agent.log',
        )
        .map(f => f.event.type === 'agent.log' ? f.event.summary : '')

      expect(logSummaries).toEqual([
        'Read: src/action.ts',
        'Glob: .',
      ])
    }
    finally {
      await handle.stop()
    }
  })
})
