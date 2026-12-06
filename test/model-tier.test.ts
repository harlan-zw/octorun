import { describe, expect, it } from 'vitest'
import { DEFAULT_MODEL_TIER, parseModelTier, resolveProviderModel } from '../src/model-tier.ts'

describe('model tier abstraction', () => {
  it('defaults to flagship (Opus 5.5 tier) when PULLD_MODEL_TIER is omitted', () => {
    expect(parseModelTier(undefined)).toEqual({ _tag: 'Ok', value: DEFAULT_MODEL_TIER })
    expect(parseModelTier('')).toEqual({ _tag: 'Ok', value: 'flagship' })
    expect(parseModelTier('STANDARD')).toEqual({ _tag: 'Ok', value: 'standard' })
    expect(parseModelTier('fast')).toEqual({ _tag: 'Ok', value: 'fast' })
    expect(parseModelTier('invalid-tier')._tag).toBe('Err')

    expect(resolveProviderModel('claude')).toEqual({ _tag: 'Ok', value: 'claude-opus-5-5' })
    expect(resolveProviderModel('codex')).toEqual({ _tag: 'Ok', value: undefined })
    expect(resolveProviderModel('agy')).toEqual({ _tag: 'Ok', value: undefined })
    expect(resolveProviderModel('opencode')).toEqual({ _tag: 'Ok', value: undefined })
  })

  it('selects provider-appropriate models from PULLD_MODEL_TIER and per-provider overrides', () => {
    expect(resolveProviderModel('claude', { env: { PULLD_MODEL_TIER: 'standard' } })).toEqual({ _tag: 'Ok', value: 'claude-sonnet-4-6' })
    expect(resolveProviderModel('claude', { env: { PULLD_MODEL_TIER: 'fast' } })).toEqual({ _tag: 'Ok', value: 'claude-haiku-4-5' })
    expect(resolveProviderModel('codex', { env: { PULLD_MODEL_TIER: 'fast' } })).toEqual({ _tag: 'Ok', value: 'gpt-5-nano' })

    // Per-provider env override wins over tier without leaking across drivers.
    const multiEnv = {
      PULLD_MODEL_TIER: 'fast',
      PULLD_CLAUDE_MODEL: 'claude-opus-5-5',
      PULLD_OPENCODE_MODEL: 'anthropic/claude-sonnet-4-6',
      PULLD_MODEL: 'should-not-leak-in-multi-provider',
    }
    expect(resolveProviderModel('claude', { env: multiEnv, allowGlobalModelEnv: false })).toEqual({ _tag: 'Ok', value: 'claude-opus-5-5' })
    expect(resolveProviderModel('codex', { env: multiEnv, allowGlobalModelEnv: false })).toEqual({ _tag: 'Ok', value: 'gpt-5-nano' })
    expect(resolveProviderModel('opencode', { env: multiEnv, allowGlobalModelEnv: false })).toEqual({ _tag: 'Ok', value: 'anthropic/claude-sonnet-4-6' })
    expect(resolveProviderModel('agy', { env: multiEnv, allowGlobalModelEnv: true })).toEqual({ _tag: 'Ok', value: 'should-not-leak-in-multi-provider' })
  })

  it('prefers explicit model override over env variables and rejects invalid tiers', () => {
    expect(resolveProviderModel('claude', {
      model: 'claude-custom-1',
      env: { PULLD_CLAUDE_MODEL: 'claude-sonnet-4-6', PULLD_MODEL_TIER: 'fast' },
    })).toEqual({ _tag: 'Ok', value: 'claude-custom-1' })

    expect(resolveProviderModel('claude', { tier: 'unknown-tier' })).toMatchObject({
      _tag: 'Err',
      error: { _tag: 'Configuration' },
    })
  })
})
