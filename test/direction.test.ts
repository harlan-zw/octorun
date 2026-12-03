import { describe, expect, it } from 'vitest'
import {
  directionHoldsAutomation,
  directionShortCircuitsStage2,
  directionStatusFromScore,
  formatDirectionLines,
  parseDirectionPayload,
  parseStoredDirection,
} from '../src/direction.ts'

describe('direction scoring, parsing, and comment rendering', () => {
  it('maps scores to Aligned, Reconsider, and Misaligned deterministically', () => {
    expect(directionStatusFromScore(100)).toBe('Aligned')
    expect(directionStatusFromScore(80)).toBe('Aligned')
    expect(directionStatusFromScore(79)).toBe('Reconsider')
    expect(directionStatusFromScore(50)).toBe('Reconsider')
    expect(directionStatusFromScore(49)).toBe('Misaligned')
    expect(directionStatusFromScore(0)).toBe('Misaligned')
  })

  it('parses valid Aligned, Reconsider, and Misaligned payloads', () => {
    const aligned = parseDirectionPayload({
      score: 92,
      verdict: 'aligned',
      basis: null,
      reason: 'Fits the single-pass parser design.',
      alternative: null,
      citedDoc: null,
    }, 'vision')
    expect(aligned._tag).toBe('Ok')
    if (aligned._tag === 'Ok') {
      expect(aligned.value).toEqual({
        _tag: 'Aligned',
        score: 92,
        reason: 'Fits the single-pass parser design.',
        valuesSource: 'vision',
      })
    }

    const reconsider = parseDirectionPayload({
      score: 64,
      verdict: 'reconsider',
      basis: 'simplicity',
      reason: 'Adds a second config parser next to the existing boundary parser.',
      alternative: 'Extend parseRepoConfig with one optional section.',
      citedDoc: 'AGENTS.md',
    }, 'agents_only')
    expect(reconsider._tag).toBe('Ok')
    if (reconsider._tag === 'Ok') {
      expect(reconsider.value._tag).toBe('Reconsider')
      expect(reconsider.value.valuesSource).toBe('agents_only')
    }

    const misaligned = parseDirectionPayload({
      score: 25,
      verdict: 'misaligned',
      basis: 'vision',
      reason: 'Introduces an HTML DOM dependency listed under non-goals.',
      alternative: 'Stream HTML tokens directly without constructing a DOM.',
      citedDoc: 'VISION.md',
    }, 'vision')
    expect(misaligned._tag).toBe('Ok')
    if (misaligned._tag === 'Ok')
      expect(misaligned.value._tag).toBe('Misaligned')
  })

  it('rejects score/verdict mismatches, missing alternatives on Reconsider, and unknown fields', () => {
    expect(parseDirectionPayload({
      score: 85,
      verdict: 'reconsider',
      basis: 'simplicity',
      reason: 'Mismatch.',
      alternative: 'Simplify.',
      citedDoc: null,
    })._tag).toBe('Err')

    expect(parseDirectionPayload({
      score: 60,
      verdict: 'reconsider',
      basis: 'architecture',
      reason: 'No alternative given.',
      alternative: null,
      citedDoc: null,
    })._tag).toBe('Err')

    expect(parseDirectionPayload({
      score: 90,
      verdict: 'aligned',
      basis: null,
      reason: 'Extra field.',
      alternative: null,
      citedDoc: null,
      extra: true,
    })._tag).toBe('Err')
  })

  it('round-trips stored direction assessments and rejects tampered score bands', () => {
    const valid = parseStoredDirection({
      _tag: 'Misaligned',
      score: 30,
      basis: 'vision',
      reason: 'Violates non-goal.',
      alternative: null,
      citedDoc: 'VISION.md',
      valuesSource: 'vision',
    })
    expect(valid._tag).toBe('Ok')

    const tampered = parseStoredDirection({
      _tag: 'Aligned',
      score: 30,
      reason: 'Tampered tag.',
    })
    expect(tampered._tag).toBe('Err')
  })

  it('short-circuits Stage 2 only on Live Misaligned and stays silent in Shadow or Aligned mode', () => {
    const misaligned = parseDirectionPayload({
      score: 32,
      verdict: 'misaligned',
      basis: 'vision',
      reason: 'Violates non-goal.',
      alternative: 'Drop the runtime dependency.',
      citedDoc: 'VISION.md',
    })
    const reconsider = parseDirectionPayload({
      score: 62,
      verdict: 'reconsider',
      basis: 'simplicity',
      reason: 'Over-engineered wrapper.',
      alternative: 'Inline the single helper function.',
      citedDoc: null,
    })
    const aligned = parseDirectionPayload({
      score: 91,
      verdict: 'aligned',
      basis: null,
      reason: 'Clean match.',
      alternative: null,
      citedDoc: null,
    })
    if (misaligned._tag !== 'Ok' || reconsider._tag !== 'Ok' || aligned._tag !== 'Ok')
      throw new Error('Expected valid direction fixtures.')

    expect(directionShortCircuitsStage2(misaligned.value, 'live')).toBe(true)
    expect(directionShortCircuitsStage2(misaligned.value, 'shadow')).toBe(false)
    expect(directionShortCircuitsStage2(reconsider.value, 'live')).toBe(false)

    expect(directionHoldsAutomation(reconsider.value, 'live')).toBe(true)
    expect(directionHoldsAutomation(reconsider.value, 'shadow')).toBe(false)
    expect(directionHoldsAutomation(aligned.value, 'live')).toBe(false)

    expect(formatDirectionLines(aligned.value, 'live')).toEqual([])
    expect(formatDirectionLines(misaligned.value, 'shadow')).toEqual([])
    expect(formatDirectionLines(misaligned.value, 'live')).toEqual([
      'Direction: **Misaligned** `32/100` (`vision` · `VISION.md`). Violates non-goal.',
      'Alternative: Drop the runtime dependency.',
    ])
  })
})
