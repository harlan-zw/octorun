import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { AgentProvider, AgentRequest } from '../src/types.ts'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { parseBridgeProviderStatuses } from '../src/bridge-protocol.ts'
import {
  checkOllamaReadiness,
  createAgyCliProvider,
  createCodexCliProvider,
  createFailoverProvider,
  createOllamaProvider,
  detectLocalAgents,
  nativeLoginCommand,
  runNativeAgentLogin,
  toBridgeProviderStatuses,
} from '../src/local-agents.ts'
import {
  generateBridgeSecrets,
  renderGitHubActionWorkflow,
  runSetupPlan,
  writeBridgeEnvFile,
} from '../src/setup.ts'
import { err, ok } from '../src/types.ts'

interface FakeSpawnCall {
  command: string
  args: string[]
  options: SpawnOptions
  stdinText: string
}

function createFakeChild(
  behavior: (stdinText: string, child: EventEmitter & { stdin: PassThrough, stdout: PassThrough, stderr: PassThrough, kill: () => boolean }) => void,
): { child: ChildProcess, getStdin: () => string } {
  const emitter = new EventEmitter() as EventEmitter & {
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    pid: number | undefined
    kill: () => boolean
  }
  emitter.stdin = new PassThrough()
  emitter.stdout = new PassThrough()
  emitter.stderr = new PassThrough()
  emitter.pid = undefined
  emitter.kill = () => {
    queueMicrotask(() => emitter.emit('close', null))
    return true
  }

  let stdinText = ''
  emitter.stdin.on('data', (chunk: Buffer | string) => {
    stdinText += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  })
  emitter.stdin.on('finish', () => {
    behavior(stdinText, emitter)
  })

  return {
    child: emitter as unknown as ChildProcess,
    getStdin: () => stdinText,
  }
}

function makeRequest(content: string, signal = new AbortController().signal): AgentRequest {
  return {
    messages: [
      { role: 'system', content: 'Review changes carefully.' },
      { role: 'user', content },
    ],
    maxOutputTokens: 1024,
    signal,
  }
}

describe('local CLI agent providers, failover, detection, and setup', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'octorun-local-agents-'))
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  it('serializes concurrent createCodexCliProvider turns so maxObservedConcurrency is strictly 1', async () => {
    let active = 0
    let maxObservedConcurrency = 0
    const calls: FakeSpawnCall[] = []

    const mockSpawn = ((command: string, args: readonly string[] = [], options: SpawnOptions = {}) => {
      active++
      maxObservedConcurrency = Math.max(maxObservedConcurrency, active)
      const callRecord: FakeSpawnCall = { command, args: [...args], options, stdinText: '' }
      calls.push(callRecord)

      const { child } = createFakeChild((stdinText, proc) => {
        callRecord.stdinText = stdinText
        const outputIndex = args.indexOf('-o')
        const outputPath = outputIndex >= 0 ? args[outputIndex + 1] : undefined
        void delay(25).then(async () => {
          if (outputPath)
            await writeFile(outputPath, `codex-reply:${stdinText.includes('first') ? '1' : '2'}`, 'utf8')
          active--
          proc.emit('close', 0)
        })
      })
      return child
    }) as typeof import('node:child_process').spawn

    const provider = createCodexCliProvider({
      model: 'o4-mini',
      stateDir: join(tempDir, 'codex-state'),
      env: { PATH: '/usr/bin', HOME: tempDir, GITHUB_TOKEN: 'secret-must-not-leak', OCTORUN_CLIENT_TOKEN: 'secret-must-not-leak' },
      spawn: mockSpawn,
    })

    const [first, second] = await Promise.all([
      provider.generate(makeRequest('first turn')),
      provider.generate(makeRequest('second turn')),
    ])

    expect(maxObservedConcurrency).toBe(1)
    expect(first).toEqual(ok({ text: 'codex-reply:1', usage: { inputTokens: 0, outputTokens: 0, costUsd: null } }))
    expect(second).toEqual(ok({ text: 'codex-reply:2', usage: { inputTokens: 0, outputTokens: 0, costUsd: null } }))
    expect(calls).toHaveLength(2)
    expect(calls[0]!.command).toBe('codex')
    expect(calls[0]!.args).toContain('exec')
    expect(calls[0]!.args).toContain('--skip-git-repo-check')
    expect(calls[0]!.args).toContain('--sandbox')
    expect(calls[0]!.args).toContain('read-only')
    expect(calls[0]!.args).toContain('--color')
    expect(calls[0]!.args).toContain('never')
    expect(calls[0]!.args.slice(calls[0]!.args.indexOf('-m'), calls[0]!.args.indexOf('-m') + 2)).toEqual(['-m', 'o4-mini'])
    expect(calls[0]!.options.env?.GITHUB_TOKEN).toBeUndefined()
    expect(calls[0]!.options.env?.OCTORUN_CLIENT_TOKEN).toBeUndefined()
  })

  it('aborts a queued Codex turn immediately without blocking subsequent turns', async () => {
    let releaseFirst!: () => void
    const firstTurnGate = new Promise<void>((resolveGate) => {
      releaseFirst = resolveGate
    })
    let invocations = 0

    const mockSpawn = ((_command: string, _args: readonly string[] = []) => {
      invocations++
      const index = invocations
      const { child } = createFakeChild((_stdinText, proc) => {
        const finish = () => {
          proc.stdout.end(`turn-${index}`)
          proc.emit('close', 0)
        }
        if (index === 1)
          void firstTurnGate.then(finish)
        else
          queueMicrotask(finish)
      })
      return child
    }) as typeof import('node:child_process').spawn

    const provider = createCodexCliProvider({
      stateDir: join(tempDir, 'codex-abort-state'),
      spawn: mockSpawn,
    })

    const secondAbort = new AbortController()
    const firstPromise = provider.generate(makeRequest('turn 1'))
    const secondPromise = provider.generate(makeRequest('turn 2', secondAbort.signal))
    const thirdPromise = provider.generate(makeRequest('turn 3'))

    secondAbort.abort()
    const secondResult = await secondPromise
    expect(secondResult._tag).toBe('Err')
    if (secondResult._tag === 'Err')
      expect(secondResult.error._tag).toBe('Permanent')

    releaseFirst()
    const [firstResult, thirdResult] = await Promise.all([firstPromise, thirdPromise])
    expect(firstResult).toEqual(ok({ text: 'turn-1', usage: { inputTokens: 0, outputTokens: 0, costUsd: null } }))
    expect(thirdResult).toEqual(ok({ text: 'turn-2', usage: { inputTokens: 0, outputTokens: 0, costUsd: null } }))
    expect(invocations).toBe(2)
  })

  it('handles createAgyCliProvider happy path and classifies auth, capacity, transient, and missing CLI errors', async () => {
    let recordedArgs: string[] = []
    let recordedEnv: NodeJS.ProcessEnv | undefined
    let recordedCwd: string | URL | undefined
    let recordedStdin = ''

    const makeSpawn = (mode: 'ok' | 'auth' | 'capacity' | 'transient' | 'enoent') =>
      ((_command: string, args: readonly string[] = [], options: SpawnOptions = {}) => {
        recordedArgs = [...args]
        recordedEnv = options.env
        recordedCwd = options.cwd
        const { child } = createFakeChild((stdinText, proc) => {
          recordedStdin = stdinText
          if (mode === 'enoent') {
            const error = Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' })
            proc.emit('error', error)
            return
          }
          if (mode === 'ok') {
            proc.stdout.end(JSON.stringify({ result: 'Antigravity verified response.', usage: { input_tokens: 120, output_tokens: 34 } }))
            proc.emit('close', 0)
            return
          }
          if (mode === 'auth') {
            proc.stderr.end('401 Unauthorized: token expired, please run agy login')
            proc.emit('close', 1)
            return
          }
          if (mode === 'capacity') {
            proc.stderr.end('HTTP 429 RESOURCE_EXHAUSTED: quota exceeded')
            proc.emit('close', 1)
            return
          }
          proc.stderr.end('503 Service Unavailable: temporary upstream error')
          proc.emit('close', 1)
        })
        return child
      }) as typeof import('node:child_process').spawn

    const happyProvider = createAgyCliProvider({
      model: 'gemini-3-pro',
      stateDir: tempDir,
      env: { PATH: '/usr/bin', HOME: tempDir, GITHUB_TOKEN: 'blocked' },
      spawn: makeSpawn('ok'),
    })
    const happy = await happyProvider.generate(makeRequest('Inspect diff safely'))
    expect(happy).toEqual(ok({ text: 'Antigravity verified response.', usage: { inputTokens: 120, outputTokens: 34, costUsd: null } }))
    expect(recordedArgs).toEqual(['-p', '--model', 'gemini-3-pro'])
    expect(recordedStdin).toContain('Inspect diff safely')
    expect(recordedEnv?.GITHUB_TOKEN).toBeUndefined()
    expect(String(recordedCwd)).toContain(tempDir)
    expect(String(recordedCwd)).not.toBe(process.cwd())

    const authResult = await createAgyCliProvider({ spawn: makeSpawn('auth') }).generate(makeRequest('hello'))
    expect(authResult._tag).toBe('Err')
    if (authResult._tag === 'Err') {
      expect(authResult.error._tag).toBe('Authorization')
      expect(authResult.error.message).toContain('agy login')
    }

    const capacityResult = await createAgyCliProvider({ spawn: makeSpawn('capacity') }).generate(makeRequest('hello'))
    expect(capacityResult._tag).toBe('Err')
    if (capacityResult._tag === 'Err')
      expect(capacityResult.error._tag).toBe('Capacity')

    const transientResult = await createAgyCliProvider({ spawn: makeSpawn('transient') }).generate(makeRequest('hello'))
    expect(transientResult._tag).toBe('Err')
    if (transientResult._tag === 'Err')
      expect(transientResult.error._tag).toBe('Transient')

    const missingResult = await createAgyCliProvider({ spawn: makeSpawn('enoent') }).generate(makeRequest('hello'))
    expect(missingResult._tag).toBe('Err')
    if (missingResult._tag === 'Err')
      expect(missingResult.error._tag).toBe('Configuration')
  })

  it('wraps Ollama OpenAI-compatible chat completions and probes /api/tags readiness', async () => {
    const requestedUrls: string[] = []
    let authHeader: string | null = null

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      requestedUrls.push(url)
      if (url.endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'qwen2.5-coder:32b' }, { name: 'llama3.3:70b' }] }), { status: 200 })
      }
      const headers = new Headers(init?.headers)
      authHeader = headers.get('authorization')
      return new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Local ollama reply' } }],
        usage: { prompt_tokens: 10, completion_tokens: 4 },
      }), { status: 200 })
    }

    const readiness = await checkOllamaReadiness({ fetch: mockFetch })
    expect(readiness).toMatchObject({
      reachable: true,
      ready: true,
      baseUrl: 'http://127.0.0.1:11434',
      models: ['qwen2.5-coder:32b', 'llama3.3:70b'],
    })

    const created = createOllamaProvider({ model: 'qwen2.5-coder:32b', fetch: mockFetch })
    expect(created._tag).toBe('Ok')
    if (created._tag !== 'Ok')
      return
    const response = await created.value.generate(makeRequest('Check local model'))
    expect(response).toEqual(ok({ text: 'Local ollama reply', usage: { inputTokens: 10, outputTokens: 4, costUsd: null } }))
    expect(authHeader).toBe('Bearer ollama')
    expect(requestedUrls).toEqual(['http://127.0.0.1:11434/api/tags', 'http://127.0.0.1:11434/v1/chat/completions'])
  })

  it('fails over on Capacity and Transient errors while stopping immediately on AbortSignal and Configuration', async () => {
    const fallbackEvents: Array<{ from: string, to: string, tag: string }> = []
    const successEvents: Array<{ kind: string, fellBack: boolean }> = []

    const makeStub = (id: string, handler: AgentProvider['generate']): AgentProvider => ({ id, generate: handler })

    const failover = createFailoverProvider(
      [
        {
          kind: 'claude',
          provider: makeStub('claude-1', async () => err({ _tag: 'Capacity', message: 'Claude quota reached.' })),
        },
        {
          kind: 'codex',
          provider: makeStub('codex-1', async () => err({ _tag: 'Transient', message: 'Codex upstream timeout.' })),
        },
        {
          kind: 'agy',
          provider: makeStub('agy-1', async () => ok({ text: 'Recovered on agy', usage: { inputTokens: 12, outputTokens: 5, costUsd: null } })),
        },
      ],
      {
        onFallback: event => fallbackEvents.push({ from: event.from, to: event.to, tag: event.reason._tag }),
        onSuccess: event => successEvents.push({ kind: event.kind, fellBack: event.fellBack }),
      },
    )

    const recovered = await failover.generate(makeRequest('review pr'))
    expect(recovered).toEqual(ok({ text: 'Recovered on agy', usage: { inputTokens: 12, outputTokens: 5, costUsd: null } }))
    expect(fallbackEvents).toEqual([
      { from: 'claude', to: 'codex', tag: 'Capacity' },
      { from: 'codex', to: 'agy', tag: 'Transient' },
    ])
    expect(successEvents).toEqual([{ kind: 'agy', fellBack: true }])

    let secondCalled = false
    const abortController = new AbortController()
    const abortFailover = createFailoverProvider([
      {
        kind: 'claude',
        provider: makeStub('claude-abort', async () => {
          abortController.abort()
          return err({ _tag: 'Transient', message: 'Interrupted by abort.' })
        }),
      },
      {
        kind: 'codex',
        provider: makeStub('codex-never', async () => {
          secondCalled = true
          return ok({ text: 'Should not run', usage: { inputTokens: 1, outputTokens: 1, costUsd: null } })
        }),
      },
    ])

    const aborted = await abortFailover.generate(makeRequest('cancel me', abortController.signal))
    expect(aborted._tag).toBe('Err')
    expect(secondCalled).toBe(false)

    let configFallbackCalled = false
    const configFailover = createFailoverProvider([
      {
        kind: 'claude',
        provider: makeStub('claude-bad-config', async () => err({ _tag: 'Configuration', message: 'Invalid model flag.' })),
      },
      {
        kind: 'codex',
        provider: makeStub('codex-never', async () => {
          configFallbackCalled = true
          return ok({ text: 'Should not run', usage: { inputTokens: 1, outputTokens: 1, costUsd: null } })
        }),
      },
    ])

    const configErr = await configFailover.generate(makeRequest('bad config'))
    expect(configErr).toEqual(err({ _tag: 'Configuration', message: 'Invalid model flag.' }))
    expect(configFallbackCalled).toBe(false)
  })

  it('detects local agents without reading token contents, maps to BridgeProviderStatus, and runs native login commands', async () => {
    const checkedPaths: string[] = []
    const probes = await detectLocalAgents({
      homeDir: '/home/tester',
      env: { HOME: '/home/tester', PATH: '/usr/bin' },
      checkClaude: async () => ok({ authenticated: true }),
      execCommand: async (command, args) => {
        if (command === 'codex' && args[0] === '--version')
          return { _tag: 'Completed', stdout: 'codex 0.42.0', stderr: '', exitCode: 0 }
        if (command === 'agy' && args[0] === '--version')
          return { _tag: 'Completed', stdout: 'agy 1.2.0', stderr: '', exitCode: 0 }
        if (command === 'agy' && args[0] === 'auth')
          return { _tag: 'Completed', stdout: 'Not logged in', stderr: '', exitCode: 1 }
        return { _tag: 'Unavailable', code: 'ENOENT' }
      },
      fileExists: async (filePath) => {
        checkedPaths.push(filePath)
        return filePath === '/home/tester/.codex/auth.json'
      },
      fetch: async () => new Response(JSON.stringify({ models: [{ name: 'qwen2.5-coder:14b' }] }), { status: 200 }),
    })

    expect(checkedPaths).toEqual(['/home/tester/.codex/auth.json'])
    expect(probes.map(p => ({ kind: p.kind, installed: p.installed, authenticated: p.authenticated, ready: p.ready }))).toEqual([
      { kind: 'claude', installed: true, authenticated: true, ready: true },
      { kind: 'codex', installed: true, authenticated: true, ready: true },
      { kind: 'agy', installed: true, authenticated: false, ready: false },
      { kind: 'ollama', installed: true, authenticated: true, ready: true },
    ])
    expect(probes.find(p => p.kind === 'ollama')?.models).toEqual(['qwen2.5-coder:14b'])

    const statuses = toBridgeProviderStatuses(probes)
    const validated = parseBridgeProviderStatuses(statuses)
    expect(validated._tag).toBe('Ok')

    expect(nativeLoginCommand('claude')).toEqual(['claude', 'auth', 'login'])
    expect(nativeLoginCommand('codex')).toEqual(['codex', 'login'])
    expect(nativeLoginCommand('agy')).toEqual(['agy', 'login'])

    let loginSpawned: { command: string, args: string[], stdio: unknown } | null = null
    const loginResult = await runNativeAgentLogin('codex', {
      spawn: ((command: string, args: readonly string[] = [], options: SpawnOptions = {}) => {
        loginSpawned = { command, args: [...args], stdio: options.stdio }
        const emitter = new EventEmitter()
        queueMicrotask(() => emitter.emit('close', 0))
        return emitter as unknown as ChildProcess
      }) as typeof import('node:child_process').spawn,
    })
    expect(loginResult).toEqual(ok({ kind: 'codex', command: ['codex', 'login'], exitCode: 0 }))
    expect(loginSpawned).toEqual({ command: 'codex', args: ['login'], stdio: 'inherit' })
  })

  it('writes 0o600 bridge env files inside 0o700 directories and generates cryptographically random secrets', async () => {
    const secrets = generateBridgeSecrets()
    expect(secrets.bridgeSecret).toMatch(/^[a-f0-9]{64}$/)
    expect(secrets.clientToken).toMatch(/^[a-f0-9]{64}$/)
    expect(secrets.bridgeSecret).not.toBe(secrets.clientToken)

    const envPath = join(tempDir, 'config', 'octorun', 'bridge.env')
    const written = await writeBridgeEnvFile(envPath, {
      relayUrl: 'https://relay.example.workers.dev',
      bridgeSecret: secrets.bridgeSecret,
      clientToken: secrets.clientToken,
      providers: ['claude', 'codex'],
    })

    expect(written).toEqual(ok({ path: envPath }))
    const fileInfo = await stat(envPath)
    const dirInfo = await stat(dirname(envPath))
    expect(fileInfo.mode & 0o777).toBe(0o600)
    expect(dirInfo.mode & 0o777).toBe(0o700)

    const contents = await readFile(envPath, 'utf8')
    expect(contents).toContain('OCTORUN_RELAY_URL=https://relay.example.workers.dev')
    expect(contents).toContain(`OCTORUN_BRIDGE_SECRET=${secrets.bridgeSecret}`)
    expect(contents).toContain(`OCTORUN_CLIENT_TOKEN=${secrets.clientToken}`)
    expect(contents).toContain('OCTORUN_BRIDGE_PROVIDERS=claude,codex')
  })

  it('renders valid pinned GitHub Actions workflows for bridge, action-claude, and action-api modes', () => {
    const gh = (expr: string) => `$${'{{'} ${expr} }}`
    const bridgeYaml = renderGitHubActionWorkflow({ mode: 'bridge' })
    const bridgeParsed = parseYaml(bridgeYaml) as { jobs: { review: { if: string, steps: Array<{ uses: string, with?: Record<string, string>, env?: Record<string, string> }> } } }
    expect(bridgeParsed.jobs.review.if).toBe('github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft')
    expect(bridgeParsed.jobs.review.steps[0]!.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/)
    expect(bridgeParsed.jobs.review.steps[1]!.with).toMatchObject({
      'relay-url': gh('vars.OCTORUN_RELAY_URL'),
      'relay-mode': 'job',
    })
    expect(bridgeParsed.jobs.review.steps[1]!.env).toEqual({
      OCTORUN_CLIENT_TOKEN: gh('secrets.OCTORUN_CLIENT_TOKEN'),
    })

    const claudeYaml = renderGitHubActionWorkflow({ mode: 'action-claude', model: 'claude-opus-5-5' })
    const claudeParsed = parseYaml(claudeYaml) as typeof bridgeParsed
    expect(claudeParsed.jobs.review.steps[1]!.with).toMatchObject({
      provider: 'claude',
      model: 'claude-opus-5-5',
    })
    expect(claudeParsed.jobs.review.steps[1]!.env).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: gh('secrets.CLAUDE_CODE_OAUTH_TOKEN'),
    })

    const apiYaml = renderGitHubActionWorkflow({ mode: 'action-api', model: 'gpt-5', baseUrl: 'https://api.openai.com/v1' })
    const apiParsed = parseYaml(apiYaml) as typeof bridgeParsed
    expect(apiParsed.jobs.review.steps[1]!.with).toMatchObject({
      'provider': 'http',
      'model': 'gpt-5',
      'base-url': 'https://api.openai.com/v1',
      'api-key': gh('secrets.OCTORUN_API_KEY'),
    })
  })

  it('builds a non-interactive setup plan, writes env + workflow files, and never exposes raw secrets in summary text', async () => {
    const envPath = join(tempDir, 'setup-config', 'bridge.env')
    const workflowPath = join(tempDir, '.github', 'workflows', 'octorun-review.yml')

    const plan = await runSetupPlan({
      mode: 'bridge',
      relayUrl: 'https://my-relay.workers.dev',
      repository: 'harlan-zw/octorun',
      envFilePath: envPath,
      writeEnvFile: true,
      workflowFilePath: workflowPath,
      writeWorkflowFile: true,
      probes: [
        { kind: 'claude', installed: true, authenticated: true, ready: true, command: 'claude', detail: 'Claude ready.' },
        { kind: 'codex', installed: true, authenticated: false, ready: false, command: 'codex', detail: 'Run codex login.' },
        { kind: 'agy', installed: false, authenticated: false, ready: false, command: 'agy', detail: 'Not installed.' },
        { kind: 'ollama', installed: true, authenticated: true, ready: true, command: 'ollama', detail: 'Ollama ready.', models: ['qwen2.5-coder:14b'] },
      ],
    })

    expect(plan._tag).toBe('Ok')
    if (plan._tag !== 'Ok')
      return

    expect(plan.value.readyProviders).toEqual(['claude', 'ollama'])
    expect(plan.value.missingLogins.map(item => item.kind)).toEqual(['codex', 'agy'])
    expect(plan.value.envFilePath).toBe(envPath)
    expect(plan.value.workflowFilePath).toBe(workflowPath)
    expect(plan.value.nextSteps).toContain('codex login')
    expect(plan.value.nextSteps).toContain('gh variable set OCTORUN_RELAY_URL --body "https://my-relay.workers.dev" --repo harlan-zw/octorun')
    expect(plan.value.nextSteps.some(step => step.startsWith('gh secret set OCTORUN_CLIENT_TOKEN --repo harlan-zw/octorun'))).toBe(true)
    expect(plan.value.nextSteps).toContain('octorun bridge --providers claude,ollama')

    const writtenEnv = await readFile(envPath, 'utf8')
    const secretMatch = writtenEnv.match(/OCTORUN_BRIDGE_SECRET=([a-f0-9]+)/)
    expect(secretMatch).not.toBeNull()
    expect(plan.value.summaryText).not.toContain(secretMatch![1]!)

    const writtenWorkflow = await readFile(workflowPath, 'utf8')
    expect(writtenWorkflow).toBe(plan.value.workflowContent)
    expect((await stat(envPath)).mode & 0o777).toBe(0o600)
  })
})
