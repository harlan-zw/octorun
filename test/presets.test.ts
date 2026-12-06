import type { MergeRiskFloorResult, PullRequestAssessmentInput, PullRequestFile } from '../src/presets/index.ts'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assessPullRequest,
  BUILTIN_REVIEW_POLICIES,
  combineMergeRisk,
  createPresetPlugin,
  detectImplementationDrift,
  evaluateIssueIntake,
  evaluateIssueScore,
  evaluateMergeRiskFloor,
  hasAdvisoryFindingRisk,
  isBlockingFinding,
  parseReviewPolicyYaml,
  PRESET_ANCHORS,
  rankIssues,
  rankNeedsYouPullRequests,
  rankServiceQueue,
  resolvePresetBucket,
  resolveReviewPolicy,
  sanitizeConfidence,
  selectEffectiveModelTier,
  sortReviewFindings,
  worthToValue,
} from '../src/presets/index.ts'

function prFile(path: string, overrides: Partial<PullRequestFile> = {}): PullRequestFile {
  return { additions: 5, deletions: 2, path, previousFilename: null, status: 'modified', ...overrides }
}

function floor(overrides: Partial<MergeRiskFloorResult> = {}): MergeRiskFloorResult {
  return {
    risk: { _tag: 'Contained' },
    easeFloor: 5,
    hasProtectedPaths: false,
    hasSensitivePaths: false,
    prodFiles: 1,
    prodLines: 20,
    testFiles: 1,
    lockFiles: 0,
    isProseOnly: false,
    reasons: [],
    ...overrides,
  }
}

function assess(overrides: Partial<PullRequestAssessmentInput> = {}) {
  return assessPullRequest({
    worth: 3,
    floor: floor(),
    ciStatus: 'passing',
    hasTargetedTest: true,
    mergeProofEligible: true,
    ...overrides,
  })
}

describe('pulld/presets policy resolution and plugin wiring', () => {
  it('resolves all 5,151 integer triangle points deterministically with safety-first tie-break', () => {
    let total = 0
    for (let speed = 0; speed <= 100; speed++) {
      for (let mustWork = 0; mustWork <= 100 - speed; mustWork++) {
        const budget = 100 - speed - mustWork
        const resolved = resolvePresetBucket({ speed, mustWork, budget })
        expect(resolved._tag).toBe('Ok')
        total++
      }
    }
    expect(total).toBe(5151)

    for (const anchor of PRESET_ANCHORS) {
      expect(resolvePresetBucket({ speed: anchor.speed, mustWork: anchor.mustWork, budget: anchor.budget })).toEqual({
        _tag: 'Ok',
        value: anchor.bucket,
      })
    }

    expect(resolvePresetBucket({ speed: 27.5, mustWork: 57.5, budget: 15 })).toEqual({ _tag: 'Ok', value: 'strict' })
    expect(resolvePresetBucket({ speed: -1, mustWork: 50, budget: 51 })._tag).toBe('Err')
    expect(resolvePresetBucket({ speed: 0, mustWork: 0, budget: 0 })._tag).toBe('Err')
  })

  it('enables multi-agent specialist pooling only on strict and loads starter YAML examples cleanly', async () => {
    expect(BUILTIN_REVIEW_POLICIES.strict.multiAgentPool).toBe(true)
    expect(BUILTIN_REVIEW_POLICIES.strict.reviewers).toEqual(['correctness', 'security', 'regression'])
    expect(BUILTIN_REVIEW_POLICIES.balanced.multiAgentPool).toBe(false)
    expect(BUILTIN_REVIEW_POLICIES.frugal.multiAgentPool).toBe(false)
    expect(BUILTIN_REVIEW_POLICIES.rapid.multiAgentPool).toBe(false)

    for (const name of ['strict', 'balanced', 'frugal', 'rapid', 'custom'] as const) {
      const yaml = await readFile(resolve(`examples/presets/${name}.yaml`), 'utf8')
      const parsed = parseReviewPolicyYaml(yaml)
      expect(parsed._tag, name).toBe('Ok')
      if (parsed._tag === 'Ok') {
        const plugin = createPresetPlugin({ policy: parsed.value })
        expect(plugin.name).toBe(`pulld-preset:${parsed.value.name}`)
        expect(plugin.policy.preset).toBe(name === 'custom' ? 'balanced' : name)
      }
    }
  })

  it('supports custom YAML extends, generic labels, and risk-floored model tier elevation', () => {
    const resolved = resolveReviewPolicy({
      preset: 'my-saas',
      presets: {
        'my-saas': {
          extends: 'balanced',
          labels: { ready: 'bot:ready' },
          sensitivePathsAdd: ['**/payments/**'],
        },
      },
      labels: { autoMerge: 'bot:auto-merge' },
    })
    expect(resolved._tag).toBe('Ok')
    if (resolved._tag === 'Ok') {
      expect(resolved.value.labels.ready).toBe('bot:ready')
      expect(resolved.value.labels.autoMerge).toBe('bot:auto-merge')
      expect(resolved.value.mergeRisk.sensitivePaths).toContain('**/payments/**')
      expect(resolved.value.mergeRisk.sensitivePaths).toContain('**/migrations/**')
    }

    expect(selectEffectiveModelTier(BUILTIN_REVIEW_POLICIES.frugal, { ease: 5, worth: 2, hasProtectedPaths: false })).toBe('standard')
    expect(selectEffectiveModelTier(BUILTIN_REVIEW_POLICIES.frugal, { ease: 5, worth: 2, hasProtectedPaths: true })).toBe('flagship')
    expect(selectEffectiveModelTier(BUILTIN_REVIEW_POLICIES.rapid, { ease: 2, worth: 3, hasProtectedPaths: false })).toBe('flagship')
    expect(selectEffectiveModelTier(BUILTIN_REVIEW_POLICIES.rapid, { ease: 5, worth: 5, hasProtectedPaths: false })).toBe('flagship')
  })
})

describe('pulld/presets merge-risk floor and W · C · E scoring', () => {
  const policy = BUILTIN_REVIEW_POLICIES.balanced.mergeRisk

  it('excludes pure tests and lockfiles while catching protected paths, renames, and test deletions', () => {
    const contained = evaluateMergeRiskFloor([
      prFile('src/app.ts', { additions: 30, deletions: 5 }),
      prFile('test/app.test.ts', { additions: 400, deletions: 10 }),
      prFile('pnpm-lock.yaml', { additions: 900, deletions: 400 }),
    ], policy)
    expect(contained.risk._tag).toBe('Contained')
    expect(contained.prodFiles).toBe(1)
    expect(contained.prodLines).toBe(35)

    const renameProdToTest = evaluateMergeRiskFloor([
      prFile('test/auth.test.ts', { previousFilename: 'src/auth.ts', status: 'renamed' }),
    ], policy)
    expect(renameProdToTest.risk._tag).toBe('Sensitive')

    const renameProtected = evaluateMergeRiskFloor([
      prFile('NOTES.md', { previousFilename: 'CLAUDE.md', status: 'renamed' }),
    ], policy)
    expect(renameProtected.risk._tag).toBe('Sensitive')
    expect(renameProtected.hasProtectedPaths).toBe(true)

    const prose = evaluateMergeRiskFloor([prFile('README.md'), prFile('docs/guide.md')], policy)
    expect(prose.risk._tag).toBe('Contained')
    expect(prose.isProseOnly).toBe(true)

    const deletedTests = evaluateMergeRiskFloor([prFile('test/old.test.ts', { status: 'removed', additions: 0, deletions: 30 })], policy)
    expect(deletedTests.risk._tag).toBe('Reviewable')

    expect(combineMergeRisk({ _tag: 'Sensitive', reason: 'locked' }, { _tag: 'Contained' })._tag).toBe('Sensitive')
  })

  it('enforces 20-step Value grid, red-team guardrails, issue routes, drift, and ranking', () => {
    expect(worthToValue(5, 'Reconsider')).toBe(60)
    expect(sanitizeConfidence(Number.NaN)).toBe(0)
    expect(isBlockingFinding({ severity: 'critical', confidence: 75 })).toBe(true)
    expect(hasAdvisoryFindingRisk([{ severity: 'high', confidence: 79 }])).toBe(true)

    expect(assess({ worth: 3 }).face).toBe('Fast · V60')
    expect(assess({ worth: 5 }).verdict).toBe('Delicate')
    expect(assess({ worth: 4, scopeFit: 'WrongPremise' }).face).toBe('Reject · V0')
    expect(assess({ worth: 4, visionFit: 'Misaligned', citedVisionDoc: null }).verdict).toBe('Review')
    expect(assess({ worth: 4, visionFit: 'Misaligned', citedVisionDoc: 'VISION.md' }).verdict).toBe('Reject')
    expect(assess({ isFork: true, worth: 3 }).needsYou).toBe(true)
    expect(assess({ ciStatus: 'pending', requiredChecksPending: true, findings: [{ severity: 'high', confidence: 85 }] }).verdict).toBe('Blocked')

    const sorted = sortReviewFindings([
      { severity: 'low', confidence: 90, path: 'a.ts', line: 1 },
      { severity: 'critical', confidence: 80, path: 'b.ts', line: 2 },
    ])
    expect(sorted[0]?.severity).toBe('critical')

    expect(evaluateIssueIntake({ kind: 'feature', worth: 4, hasSufficientContext: true })._tag).toBe('ProceedToTriage')
    expect(evaluateIssueScore({ kind: 'bug', worth: 4, hasSufficientContext: true, confidence: 85, ease: 4 }).route).toBe('READY_TO_IMPLEMENT')
    expect(detectImplementationDrift({ linkedIssueEase: 4, diffEaseFloor: 2 })._tag).toBe('DemoteToSpec')

    const ranked = rankNeedsYouPullRequests([
      { id: 'rapid', assessment: assess({ worth: 3, floor: floor({ easeFloor: 3 }) }), fleetPriority: 1 },
      { id: 'balanced', assessment: assess({ worth: 3, floor: floor({ easeFloor: 3 }) }), fleetPriority: 4 },
    ])
    expect(ranked.map(x => x.id)).toEqual(['balanced', 'rapid'])
    expect(rankIssues([
      { id: 'b', fleetPriority: 4, score: evaluateIssueScore({ kind: 'chore', worth: 0, hasSufficientContext: true, confidence: 90, ease: 4 }) },
      { id: 'a', fleetPriority: 2, score: evaluateIssueScore({ kind: 'bug', worth: 4, hasSufficientContext: true, confidence: 90, ease: 4 }) },
    ]).map(x => x.id)).toEqual(['a', 'b'])
    expect(rankServiceQueue([
      { kind: 'routine', id: 'r', value: 100, fleetPriority: 4 },
      { kind: 'pr_review_repair', id: 'p', value: 40, fleetPriority: 1, ease: 3 },
    ]).map(x => x.id)).toEqual(['p', 'r'])
  })
})
