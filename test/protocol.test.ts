import { describe, expect, it } from 'vitest'
import { buildDriverSystemPrompt, extractProposalsFromText } from '../src/drivers/proposals.ts'
import {
  clampAllowedOutputsForTrustTier,
  parseJobSpec,
  parseSafeOutputProposal,
  UNTRUSTED_ALLOWED_OUTPUTS,
} from '../src/protocol.ts'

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

  it('clamps allowed outputs for untrusted jobs including update_pr', () => {
    expect(UNTRUSTED_ALLOWED_OUTPUTS).not.toContain('update_pr')
    expect(clampAllowedOutputsForTrustTier(['post_review', 'propose_patch', 'enable_auto_merge', 'update_pr'], 'untrusted')).toEqual([
      'post_review',
    ])
    expect(clampAllowedOutputsForTrustTier(['post_review', 'propose_patch', 'update_pr'], 'trusted')).toEqual([
      'post_review',
      'propose_patch',
      'update_pr',
    ])
  })

  it('validates update_pr proposals and documents update_pr in driver system prompts', () => {
    const titleOnly = parseSafeOutputProposal({
      type: 'update_pr',
      prNumber: 42,
      title: '  feat(conformance): enforce PR title rules  ',
    })
    expect(titleOnly).toEqual({
      _tag: 'Ok',
      value: {
        type: 'update_pr',
        prNumber: 42,
        title: 'feat(conformance): enforce PR title rules',
      },
    })

    const bodyOnly = parseSafeOutputProposal({
      type: 'update_pr',
      prNumber: 42,
      body: '### 📚 Description\n\nFixes PR conformance checks.',
    })
    expect(bodyOnly).toEqual({
      _tag: 'Ok',
      value: {
        type: 'update_pr',
        prNumber: 42,
        body: '### 📚 Description\n\nFixes PR conformance checks.',
      },
    })

    const both = parseSafeOutputProposal({
      type: 'update_pr',
      prNumber: 42,
      title: 'fix: clean title',
      body: 'Updated body',
    })
    expect(both._tag).toBe('Ok')

    for (const invalid of [
      { type: 'update_pr', prNumber: 0, title: 'fix: bad prNumber' },
      { type: 'update_pr', prNumber: 42 },
      { type: 'update_pr', prNumber: 42, title: '   ' },
      { type: 'update_pr', prNumber: 42, title: 'line1\nline2' },
      { type: 'update_pr', prNumber: 42, title: 'a'.repeat(257) },
      { type: 'update_pr', prNumber: 42, body: '   ' },
      { type: 'update_pr', prNumber: 42, body: 'b'.repeat(65_537) },
    ]) {
      const parsed = parseSafeOutputProposal(invalid)
      expect(parsed._tag, JSON.stringify(invalid)).toBe('Err')
    }

    const jobResult = parseJobSpec(baseJob({ allowedOutputs: ['post_review', 'update_pr'] }))
    expect(jobResult._tag).toBe('Ok')
    if (jobResult._tag === 'Ok') {
      const prompt = buildDriverSystemPrompt(jobResult.value)
      expect(prompt).toContain('- update_pr: {"type":"update_pr","prNumber":<int>')
    }

    const extracted = extractProposalsFromText(
      '```pulld-proposals\n{"proposals":[{"type":"update_pr","prNumber":12,"title":"fix: valid title"}]}\n```',
      ['post_review', 'update_pr'],
    )
    expect(extracted).toEqual([
      { type: 'update_pr', prNumber: 12, title: 'fix: valid title' },
    ])
  })
})
