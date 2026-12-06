import { describe, expect, it } from 'vitest'
import { clampAllowedOutputsForTrustTier, parseJobSpec } from '../src/protocol.ts'

function baseJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'job-proto-01',
    repo: {
      owner: 'acme',
      name: 'widget',
      headSha: 'abcdef1234567',
      prNumber: 12,
    },
    trigger: 'pr_review',
    trustTier: 'trusted',
    prompt: 'Review the pull request diff.',
    backend: 'auto',
    allowedOutputs: ['post_review', 'comment'],
    limits: {
      timeoutSec: 300,
    },
    ...overrides,
  }
}

describe('parseJobSpec', () => {
  it('accepts valid modelTier values and omits modelTier when absent', () => {
    const withoutTier = parseJobSpec(baseJob())
    expect(withoutTier._tag).toBe('Ok')
    if (withoutTier._tag === 'Ok')
      expect(withoutTier.value.modelTier).toBeUndefined()

    for (const tier of ['flagship', 'standard', 'fast'] as const) {
      const parsed = parseJobSpec(baseJob({ modelTier: tier }))
      expect(parsed._tag).toBe('Ok')
      if (parsed._tag === 'Ok')
        expect(parsed.value.modelTier).toBe(tier)
    }

    const withBoth = parseJobSpec(baseJob({ model: ' claude-sonnet-4-6 ', modelTier: 'standard' }))
    expect(withBoth._tag).toBe('Ok')
    if (withBoth._tag === 'Ok') {
      expect(withBoth.value.model).toBe('claude-sonnet-4-6')
      expect(withBoth.value.modelTier).toBe('standard')
    }
  })

  it('rejects invalid modelTier values', () => {
    for (const badTier of ['', 'turbo', 'FLAGSHIP', ' standard ', 123, null, {}]) {
      const parsed = parseJobSpec(baseJob({ modelTier: badTier }))
      expect(parsed._tag, String(badTier)).toBe('Err')
      if (parsed._tag === 'Err')
        expect(parsed.error._tag).toBe('Configuration')
    }
  })

  it('clamps allowed outputs for untrusted jobs', () => {
    expect(clampAllowedOutputsForTrustTier(['post_review', 'propose_patch', 'enable_auto_merge'], 'untrusted')).toEqual([
      'post_review',
    ])
    expect(clampAllowedOutputsForTrustTier(['post_review', 'propose_patch'], 'trusted')).toEqual([
      'post_review',
      'propose_patch',
    ])
  })
})
