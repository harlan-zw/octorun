import type { MergeRiskFloorResult, PullRequestAssessmentInput, PullRequestFile } from '../src/presets/index.ts'
import { describe, expect, it } from 'vitest'
import {
  assessPullRequest,
  BUILTIN_REVIEW_POLICIES,
  BUILTIN_SENSITIVE_PATHS,
  detectImplementationDrift,
  evaluateIssueIntake,
  evaluateIssueScore,
  evaluateMergeRiskFloor,
  hasAdvisoryFindingRisk,
  isBlockingFinding,
  isPresetBucket,
  parsePresetSelectionConfig,
  parseReviewPolicyYaml,
  rankIssues,
  rankNeedsYouPullRequests,
  resolveReviewPolicy,
  sanitizeConfidence,
  selectEffectiveModelTier,
  sortReviewFindings,
  worthToValue,
} from '../src/presets/index.ts'
import { matchesGlob } from '../src/profile.ts'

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

describe('pulld/presets policy resolution and model tier selection', () => {
  it('resolves all four built-in presets and rejects unknown presets', () => {
    expect(isPresetBucket('strict')).toBe(true)
    expect(isPresetBucket('balanced')).toBe(true)
    expect(isPresetBucket('frugal')).toBe(true)
    expect(isPresetBucket('rapid')).toBe(true)
    expect(isPresetBucket('custom')).toBe(false)

    expect(BUILTIN_REVIEW_POLICIES.strict.reviewers).toEqual(['correctness', 'security', 'regression'])
    expect(BUILTIN_REVIEW_POLICIES.balanced.reviewers).toEqual(['correctness'])
    expect(BUILTIN_REVIEW_POLICIES.frugal.reviewers).toEqual(['correctness'])
    expect(BUILTIN_REVIEW_POLICIES.rapid.reviewers).toEqual(['correctness'])

    for (const preset of ['strict', 'balanced', 'frugal', 'rapid'] as const) {
      const parsed = parseReviewPolicyYaml(`preset: ${preset}\n`)
      expect(parsed._tag).toBe('Ok')
      if (parsed._tag === 'Ok') {
        expect(parsed.value).toEqual(BUILTIN_REVIEW_POLICIES[preset])
      }
    }

    expect(parseReviewPolicyYaml('preset: unknown-preset\n')._tag).toBe('Err')
    expect(parseReviewPolicyYaml('preset: constructor\n')._tag).toBe('Err')
  })

  it('parses legacy v1 .pulld.yaml review keys and top-level ignorePaths/sensitivePaths while keeping built-in sensitive paths immutable', () => {
    const legacyYaml = [
      'preset: balanced',
      'review:',
      '  roles:',
      '    - correctness',
      '    - security',
      '  ignorePaths:',
      '    - "**/dist/**"',
      '    - "**/*.snap"',
      '  mergeRisk:',
      '    sensitivePaths:',
      '      - "**/payments/**"',
      'ignorePaths:',
      '  - "**/generated/**"',
      'sensitivePaths:',
      '  - "**/webhooks/**"',
      'labels:',
      '  ready: bot:ready',
      '  spec: bot:spec',
      '  needsInfo: bot:needs-info',
    ].join('\n')

    const parsed = parseReviewPolicyYaml(legacyYaml)
    expect(parsed._tag).toBe('Ok')
    if (parsed._tag === 'Ok') {
      expect(parsed.value.preset).toBe('balanced')
      expect(parsed.value.reviewers).toEqual(['correctness', 'security'])
      expect(parsed.value.mergeRisk.ignorePaths).toEqual(['**/dist/**', '**/*.snap', '**/generated/**'])
      expect(parsed.value.mergeRisk.sensitivePaths).toContain('**/payments/**')
      expect(parsed.value.mergeRisk.sensitivePaths).toContain('**/webhooks/**')
      for (const builtinPath of BUILTIN_SENSITIVE_PATHS)
        expect(parsed.value.mergeRisk.sensitivePaths).toContain(builtinPath)
      expect(parsed.value.labels).toEqual({
        ready: 'bot:ready',
        spec: 'bot:spec',
        needsInfo: 'bot:needs-info',
      })
    }

    // Explicit reviewers.set overrides legacy review.roles, and reviewers.add appends.
    const precedenceYaml = [
      'preset: frugal',
      'review:',
      '  roles: [perf]',
      'reviewers:',
      '  set: [correctness]',
      '  add: [regression]',
      'policy:',
      '  ignorePaths:',
      '    - "**/*.gen.ts"',
      '  sensitivePaths:',
      '    add:',
      '      - "**/crypto/**"',
    ].join('\n')
    const precedence = parseReviewPolicyYaml(precedenceYaml)
    expect(precedence._tag).toBe('Ok')
    if (precedence._tag === 'Ok') {
      expect(precedence.value.reviewers).toEqual(['correctness', 'regression'])
      expect(precedence.value.mergeRisk.ignorePaths).toEqual(['**/*.gen.ts'])
      expect(precedence.value.mergeRisk.sensitivePaths).toContain('**/crypto/**')
    }

    // Rejects invalid shapes on legacy and new fields.
    expect(parsePresetSelectionConfig({ review: 'invalid' })._tag).toBe('Err')
    expect(parsePresetSelectionConfig({ review: { roles: ['unknown'] } })._tag).toBe('Err')
    expect(parsePresetSelectionConfig({ review: { ignorePaths: [123] } })._tag).toBe('Err')
    expect(parsePresetSelectionConfig({ ignorePaths: 'not-an-array' })._tag).toBe('Err')
    expect(parsePresetSelectionConfig({ sensitivePaths: [42] })._tag).toBe('Err')
    expect(resolveReviewPolicy({ preset: 'balanced', ignorePaths: ['**/dist/**'] })._tag).toBe('Ok')
  })

  it('selects effective model tier with risk elevation, trivial downgrade, and stage1 behavior', () => {
    const { strict, balanced, frugal, rapid } = BUILTIN_REVIEW_POLICIES

    // High-risk elevation always returns flagship, even on rapid/frugal or when isTrivial is true.
    expect(selectEffectiveModelTier(frugal, { ease: 5, worth: 2, hasProtectedPaths: true, isTrivial: true })).toBe('flagship')
    expect(selectEffectiveModelTier(rapid, { ease: 5, worth: 1, hasProtectedPaths: false, hasSensitivePaths: true, isTrivial: true })).toBe('flagship')
    expect(selectEffectiveModelTier(rapid, { ease: 5, worth: 1, hasProtectedPaths: false, isExternalFork: true, isTrivial: true })).toBe('flagship')
    expect(selectEffectiveModelTier(rapid, { ease: 2, worth: 3, hasProtectedPaths: false })).toBe('flagship')
    expect(selectEffectiveModelTier(rapid, { ease: 5, worth: 5, hasProtectedPaths: false })).toBe('flagship')

    // Trivial diffs (when not elevated) use stage1 tier.
    expect(selectEffectiveModelTier(strict, { ease: 5, worth: 1, hasProtectedPaths: false, isTrivial: true })).toBe('flagship')
    expect(selectEffectiveModelTier(balanced, { ease: 5, worth: 1, hasProtectedPaths: false, isTrivial: true })).toBe('standard')
    expect(selectEffectiveModelTier(frugal, { ease: 5, worth: 1, hasProtectedPaths: false, isTrivial: true })).toBe('fast')
    expect(selectEffectiveModelTier(rapid, { ease: 5, worth: 1, hasProtectedPaths: false, isTrivial: true })).toBe('fast')

    // Explicit stage 1 uses stage1 tier; normal non-trivial uses default tier.
    expect(selectEffectiveModelTier(balanced, { ease: 4, worth: 3, hasProtectedPaths: false, stage: 1 })).toBe('standard')
    expect(selectEffectiveModelTier(balanced, { ease: 4, worth: 3, hasProtectedPaths: false, stage: 2 })).toBe('flagship')
    expect(selectEffectiveModelTier(frugal, { ease: 5, worth: 2, hasProtectedPaths: false })).toBe('standard')
    expect(selectEffectiveModelTier(frugal, { ease: 5, worth: 2, hasProtectedPaths: false, stage: 1 })).toBe('fast')
    expect(selectEffectiveModelTier(rapid, { ease: 4, worth: 3, hasProtectedPaths: false })).toBe('fast')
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
  })

  it('applies ignorePaths AFTER protectedPaths and sensitivePaths so generated files do not inflate limits', () => {
    // Generated dist/snap files are excluded from file/line counts via policy.ignorePaths and options.ignorePaths.
    const withIgnored = evaluateMergeRiskFloor(
      [
        prFile('src/app.ts', { additions: 10, deletions: 2 }),
        prFile('test/app.test.ts', { additions: 15, deletions: 0 }),
        prFile('dist/bundle.mjs', { additions: 2500, deletions: 1200 }),
        prFile('test/__snapshots__/app.test.ts.snap', { additions: 800, deletions: 300 }),
      ],
      { ...policy, ignorePaths: ['**/dist/**'] },
      { ignorePaths: ['**/*.snap'] },
    )
    expect(withIgnored.risk._tag).toBe('Contained')
    expect(withIgnored.prodFiles).toBe(1)
    expect(withIgnored.prodLines).toBe(12)
    expect(withIgnored.easeFloor).toBe(5)

    // Protected and sensitive paths are NEVER ignored even when ignorePaths matches them.
    const sensitiveNotIgnored = evaluateMergeRiskFloor(
      [
        prFile('src/auth/session.ts', { additions: 20, deletions: 5 }),
      ],
      { ...policy, ignorePaths: ['**/auth/**', '**/*.ts'] },
    )
    expect(sensitiveNotIgnored.risk._tag).toBe('Sensitive')
    expect(sensitiveNotIgnored.hasSensitivePaths).toBe(true)
    expect(sensitiveNotIgnored.prodFiles).toBe(1)
    expect(sensitiveNotIgnored.prodLines).toBe(25)
    expect(sensitiveNotIgnored.easeFloor).toBe(2)

    const protectedNotIgnored = evaluateMergeRiskFloor(
      [
        prFile('CLAUDE.md', { additions: 10, deletions: 2 }),
      ],
      policy,
      { ignorePaths: ['**/*.md'] },
    )
    expect(protectedNotIgnored.risk._tag).toBe('Sensitive')
    expect(protectedNotIgnored.hasProtectedPaths).toBe(true)
    expect(protectedNotIgnored.prodFiles).toBe(1)

    // Renaming a non-ignored source file into an ignored path is NOT ignored.
    const renameIntoIgnored = evaluateMergeRiskFloor(
      [
        prFile('dist/app.js', { previousFilename: 'src/app.ts', status: 'renamed', additions: 5, deletions: 5 }),
      ],
      { ...policy, ignorePaths: ['**/dist/**'] },
    )
    expect(renameIntoIgnored.risk._tag).toBe('Reviewable')
    expect(renameIntoIgnored.prodFiles).toBe(1)

    // Prose + ignored generated files remains isProseOnly.
    const proseWithIgnored = evaluateMergeRiskFloor(
      [
        prFile('README.md', { additions: 4, deletions: 1 }),
        prFile('dist/index.mjs', { additions: 500, deletions: 100 }),
      ],
      { ...policy, ignorePaths: ['**/dist/**'] },
    )
    expect(proseWithIgnored.risk._tag).toBe('Contained')
    expect(proseWithIgnored.isProseOnly).toBe(true)
    expect(proseWithIgnored.prodFiles).toBe(1)
    expect(proseWithIgnored.prodLines).toBe(5)
  })

  it('parses documented .pulld.yaml with reviewers array and top-level mergeRisk block', () => {
    const parsed = parseReviewPolicyYaml([
      'preset: balanced',
      'reviewers:',
      '  - correctness',
      '  - security',
      'mergeRisk:',
      '  ignorePaths:',
      '    - "**/dist/**"',
      '    - "**/*.snap"',
      '  sensitivePaths:',
      '    - "relay/**"',
      '    - "src/*auth*"',
      '  containedPaths:',
      '    - "src/**"',
    ].join('\n'))
    expect(parsed._tag).toBe('Ok')
    if (parsed._tag === 'Ok') {
      expect(parsed.value.reviewers).toEqual(['correctness', 'security'])
      expect(parsed.value.mergeRisk.ignorePaths).toEqual(['**/dist/**', '**/*.snap'])
      expect(parsed.value.mergeRisk.sensitivePaths).toContain('relay/**')
      expect(parsed.value.mergeRisk.sensitivePaths).toContain('src/*auth*')
      expect(parsed.value.mergeRisk.containedPaths).toEqual(['src/**'])
    }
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
  })

  it('fixes review edge cases: rapid respects Reviewable floor, test deletion fails requireTestChange, repoHasNoCi reaches Review, strict config parsing, and matchesGlob', () => {
    // Rapid must never Fast-merge a Reviewable floor (e.g. removed file or outside containedPaths).
    const rapidReviewable = assess({
      policy: BUILTIN_REVIEW_POLICIES.rapid,
      floor: floor({ risk: { _tag: 'Reviewable', reason: 'File removed' }, easeFloor: 3 }),
    })
    expect(rapidReviewable.verdict).toBe('Review')
    expect(rapidReviewable.fastEligible).toBe(false)

    // Deleting a test alongside prod edits must NOT satisfy requireTestChange.
    const prodPlusRemovedTest = evaluateMergeRiskFloor([
      prFile('src/app.ts', { additions: 5, deletions: 1 }),
      prFile('test/app.test.ts', { status: 'removed', additions: 0, deletions: 20 }),
    ], policy)
    expect(prodPlusRemovedTest.risk._tag).toBe('Reviewable')

    // docs/*.ts config files are not pure prose.
    expect(evaluateMergeRiskFloor([prFile('docs/nuxt.config.ts')], policy).isProseOnly).toBe(false)

    // repoHasNoCi routes cleanly to Review instead of dead-coding into Unproven.
    const noCi = assess({ ciStatus: 'missing', repoHasNoCi: true, hasTargetedTest: true })
    expect(noCi.verdict).toBe('Review')
    expect(noCi.needsYou).toBe(true)

    // Config validation rejects string booleans, invalid minEase, and prototype keys.
    expect(parseReviewPolicyYaml('preset: balanced\npolicy:\n  fastMerge:\n    allowSanityProof: "false"\n')._tag).toBe('Err')
    expect(parseReviewPolicyYaml('preset: balanced\npolicy:\n  fastMerge:\n    minEase: 0\n')._tag).toBe('Err')
    expect(parseReviewPolicyYaml('preset: constructor\n')._tag).toBe('Err')

    // Directory-level sensitive patterns work (src/auth/session.ts, docker-compose.yaml).
    expect(evaluateMergeRiskFloor([prFile('src/auth/session.ts')], policy).risk._tag).toBe('Sensitive')
    expect(evaluateMergeRiskFloor([prFile('docker-compose.prod.yaml')], policy).risk._tag).toBe('Sensitive')

    // Direct matchesGlob contract checks.
    expect(matchesGlob('src/auth/session.ts', '**/auth/**')).toBe(true)
    expect(matchesGlob('auth/session.ts', '**/auth/**')).toBe(true)
    expect(matchesGlob('a/b/c.ts', 'a/**')).toBe(true)
    expect(matchesGlob('file.ts', '**/*.ts')).toBe(true)
    expect(matchesGlob('src/a1.ts', 'src/a?.ts')).toBe(true)
    expect(matchesGlob('src/a12.ts', 'src/a?.ts')).toBe(false)
    expect(matchesGlob('src/a+b.ts', 'src/a+b.ts')).toBe(true)
    expect(matchesGlob('src/indexXts', 'src/index.ts')).toBe(false)

    // Parity guards: lockfile removal, containedPaths rename source, non-prose .txt, critical 60..74 advisory.
    expect(evaluateMergeRiskFloor([prFile('pnpm-lock.yaml', { status: 'removed', additions: 0, deletions: 100 })], policy).risk._tag).toBe('Reviewable')
    const renamedTestOutside = evaluateMergeRiskFloor(
      [prFile('src/a.test.ts', { previousFilename: 'scripts/a.test.ts', status: 'renamed' })],
      { ...policy, containedPaths: ['src/**'] },
    )
    expect(renamedTestOutside.risk).toEqual({
      _tag: 'Reviewable',
      reason: '`scripts/a.test.ts` is outside the paths this repository lets auto-merge cover.',
    })
    expect(evaluateMergeRiskFloor([prFile('requirements.txt')], policy).isProseOnly).toBe(false)
    expect(evaluateMergeRiskFloor([prFile('CMakeLists.txt')], policy).isProseOnly).toBe(false)
    expect(hasAdvisoryFindingRisk([{ severity: 'critical', confidence: 70 }])).toBe(true)
    expect(worthToValue(3)).toBe(60)
  })
})
