import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { providerFromActionEnv } from '../src/action.ts'
import { parseCliArguments } from '../src/cli-arguments.ts'
import { DEFAULT_MODEL_TIER, parseModelTier, resolveProviderModel } from '../src/model-tier.ts'
import { renderGitHubActionWorkflow, runSetupPlan, writeBridgeEnvFile } from '../src/setup.ts'

describe('model tier abstraction', () => {
  it('defaults to flagship (Opus 5.5 tier) when OCTORUN_MODEL_TIER is omitted', () => {
    expect(parseModelTier(undefined)).toEqual({ _tag: 'Ok', value: DEFAULT_MODEL_TIER })
    expect(parseModelTier('')).toEqual({ _tag: 'Ok', value: 'flagship' })
    expect(parseModelTier('STANDARD')).toEqual({ _tag: 'Ok', value: 'standard' })
    expect(parseModelTier('fast')).toEqual({ _tag: 'Ok', value: 'fast' })
    expect(parseModelTier('invalid-tier')._tag).toBe('Err')

    expect(resolveProviderModel('claude')).toEqual({ _tag: 'Ok', value: 'claude-opus-5-5' })
    expect(resolveProviderModel('http')).toEqual({ _tag: 'Ok', value: 'gpt-5' })
    expect(resolveProviderModel('ollama')).toEqual({ _tag: 'Ok', value: 'qwen2.5-coder:32b' })
    expect(resolveProviderModel('codex')).toEqual({ _tag: 'Ok', value: undefined })
  })

  it('selects provider-appropriate models from OCTORUN_MODEL_TIER and per-provider overrides', () => {
    expect(resolveProviderModel('claude', { env: { OCTORUN_MODEL_TIER: 'standard' } })).toEqual({ _tag: 'Ok', value: 'claude-sonnet-4-6' })
    expect(resolveProviderModel('claude', { env: { OCTORUN_MODEL_TIER: 'fast' } })).toEqual({ _tag: 'Ok', value: 'claude-haiku-4-5' })
    expect(resolveProviderModel('codex', { env: { OCTORUN_MODEL_TIER: 'fast' } })).toEqual({ _tag: 'Ok', value: 'gpt-5-nano' })
    expect(resolveProviderModel('ollama', { env: { OCTORUN_MODEL_TIER: 'standard' } })).toEqual({ _tag: 'Ok', value: 'qwen2.5-coder:14b' })

    // Per-provider env override wins over tier without leaking across providers.
    const multiEnv = {
      OCTORUN_MODEL_TIER: 'fast',
      OCTORUN_CLAUDE_MODEL: 'claude-opus-5-5',
      OCTORUN_MODEL: 'should-not-leak-in-multi-provider',
    }
    expect(resolveProviderModel('claude', { env: multiEnv, allowGlobalModelEnv: false })).toEqual({ _tag: 'Ok', value: 'claude-opus-5-5' })
    expect(resolveProviderModel('codex', { env: multiEnv, allowGlobalModelEnv: false })).toEqual({ _tag: 'Ok', value: 'gpt-5-nano' })
    expect(resolveProviderModel('http', { env: multiEnv, allowGlobalModelEnv: true })).toEqual({ _tag: 'Ok', value: 'should-not-leak-in-multi-provider' })
  })

  it('omits model from rendered GitHub Actions workflows by default across all modes', () => {
    for (const mode of ['bridge', 'action-claude', 'action-api'] as const) {
      const yaml = renderGitHubActionWorkflow({ mode })
      expect(yaml).not.toContain('model:')
      expect(yaml).not.toContain('model-tier:')
    }

    const fastYaml = renderGitHubActionWorkflow({ mode: 'action-api', modelTier: 'fast' })
    expect(fastYaml).toContain('model-tier: fast')
    expect(fastYaml).not.toContain('model:')

    const fastBridgeYaml = renderGitHubActionWorkflow({ mode: 'bridge', modelTier: 'fast' })
    expect(fastBridgeYaml).not.toContain('model-tier:')
    expect(fastBridgeYaml).not.toContain('model:')
  })

  it('tracks explicit --provider on bridge CLI and preserves --model-tier in deferred setup steps', async () => {
    const omitted = parseCliArguments(['bridge', '--relay', 'https://relay.example.workers.dev'])
    expect(omitted._tag).toBe('Ok')
    if (omitted._tag === 'Ok' && omitted.value._tag === 'Bridge')
      expect(omitted.value.provider).toBeUndefined()

    const explicit = parseCliArguments(['bridge', '--relay', 'https://relay.example.workers.dev', '--provider', 'ollama'])
    expect(explicit._tag).toBe('Ok')
    if (explicit._tag === 'Ok' && explicit.value._tag === 'Bridge')
      expect(explicit.value.provider).toBe('ollama')

    const plan = await runSetupPlan({
      mode: 'bridge',
      relayUrl: 'https://relay.example.workers.dev',
      modelTier: 'standard',
      probes: [
        { kind: 'claude', installed: true, authenticated: true, ready: true, command: 'claude', detail: 'ready' },
      ],
    })
    expect(plan._tag).toBe('Ok')
    if (plan._tag === 'Ok')
      expect(plan.value.nextSteps.some(step => step.includes('--model-tier standard --write-env'))).toBe(true)
  })

  it('omits OCTORUN_MODEL_TIER in bridge.env for default flagship and writes it for non-default tiers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'octorun-tier-'))
    try {
      const defaultPath = join(dir, 'default.env')
      await writeBridgeEnvFile(defaultPath, {
        relayUrl: 'https://relay.example.workers.dev',
        bridgeSecret: 'secret-1',
        clientToken: 'token-1',
        modelTier: 'flagship',
      })
      const defaultText = await readFile(defaultPath, 'utf8')
      expect(defaultText).not.toContain('OCTORUN_MODEL_TIER')

      const standardPath = join(dir, 'standard.env')
      await writeBridgeEnvFile(standardPath, {
        relayUrl: 'https://relay.example.workers.dev',
        bridgeSecret: 'secret-2',
        clientToken: 'token-2',
        modelTier: 'standard',
      })
      const standardText = await readFile(standardPath, 'utf8')
      expect(standardText).toContain('OCTORUN_MODEL_TIER=standard')
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('resolves providerFromActionEnv HTTP and Claude providers with omitted model via flagship default and model-tier', () => {
    const httpDefault = providerFromActionEnv({
      INPUT_PROVIDER: 'http',
      INPUT_API_KEY: 'sk-test',
    })
    expect(httpDefault._tag).toBe('Ok')

    const httpInvalidTier = providerFromActionEnv({
      INPUT_PROVIDER: 'http',
      INPUT_API_KEY: 'sk-test',
      INPUT_MODEL_TIER: 'unknown-tier',
    })
    expect(httpInvalidTier._tag).toBe('Err')

    const claudeStandard = providerFromActionEnv({
      INPUT_PROVIDER: 'claude',
      INPUT_MODEL_TIER: 'standard',
    })
    expect(claudeStandard._tag).toBe('Ok')

    const relayMissingUrl = providerFromActionEnv({
      INPUT_PROVIDER: 'http',
      OCTORUN_CLIENT_TOKEN: 'relay-client-secret',
      OPENAI_API_KEY: 'sk-inherited-runner-key',
    })
    expect(relayMissingUrl._tag).toBe('Err')
  })

  it('rejects untrusted runtime modelTier values in writeBridgeEnvFile', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'octorun-tier-invalid-'))
    try {
      const invalid = await writeBridgeEnvFile(join(dir, 'bad.env'), {
        relayUrl: 'https://relay.example.workers.dev',
        bridgeSecret: 'secret-1',
        clientToken: 'token-1',
        modelTier: 'fast\nEXPLOIT=1' as never,
      })
      expect(invalid._tag).toBe('Err')
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
