import { describe, expect, it } from 'vitest'
import { mergeRiskFloor } from '../src/merge-risk.ts'
import {
  evaluateIssueIntake,
  evaluateIssueScore,
  evaluatePullRequestScore,
  isBlockingFinding,
  prEaseFloor,
  rankBoardWork,
  rankIssues,
  rankPullRequestsForHumanQueue,
  sortReviewFindings,
} from '../src/scoring.ts'

describe('unified W · C · E scoring and ranking (T1-T16)', () => {
  it('t1: ranks review findings by severity then confidence and blocks only critical/high >= 80', () => {
    const findings = [
      { severity: 'medium' as const, confidence: 95, path: 'src/a.ts', line: 10 },
      { severity: 'high' as const, confidence: 85, path: 'src/b.ts', line: 4 },
      { severity: 'critical' as const, confidence: 92, path: 'src/c.ts', line: 2 },
    ]
    const sorted = sortReviewFindings(findings)
    expect(sorted.map(f => f.severity)).toEqual(['critical', 'high', 'medium'])
    expect(sorted.map(isBlockingFinding)).toEqual([true, true, false])
  })

  it('t2: treats high-severity findings with confidence < 80 as non-blocking', () => {
    const unverified = { severity: 'high' as const, confidence: 65, path: 'src/auth.ts', line: 12 }
    expect(isBlockingFinding(unverified)).toBe(false)

    const pr = evaluatePullRequestScore({
      worth: 4,
      easeFloor: 5,
      ciStatus: 'passing',
      hasTargetedTest: true,
      findings: [unverified],
    })
    expect(pr.gate).toBe('Fast')
    expect(pr.blockingFindings).toBe(0)
  })

  it('t3: caps PR confidence <= 40% and routes to Blocked when 1 open blocking finding exists', () => {
    const pr = evaluatePullRequestScore({
      worth: 5,
      easeFloor: 5,
      ciStatus: 'passing',
      hasTargetedTest: true,
      findings: [{ severity: 'critical', confidence: 92 }],
    })
    expect(pr.gate).toBe('Blocked')
    expect(pr.face).toBe('Blocked · V100')
    expect(pr.confidence).toBeLessThanOrEqual(40)
    expect(pr.autoMerge).toBe(false)
    expect(pr.skipRepair).toBe(false)
  })

  it('t4: routes clean high-value fix (unhead#1104) to Fast · V100 with auto-merge', () => {
    const floor = prEaseFloor([
      { path: 'packages/unhead/src/dom.ts', status: 'modified', additions: 14, deletions: 4 },
      { path: 'packages/unhead/test/dom.test.ts', status: 'modified', additions: 20, deletions: 0 },
    ])
    expect(floor.floor).toBe(5)

    const pr = evaluatePullRequestScore({
      worth: 5,
      easeFloor: floor.floor,
      hasProtectedPaths: floor.hasProtectedPaths,
      ciStatus: 'passing',
      hasTargetedTest: true,
    })
    expect(pr.gate).toBe('Fast')
    expect(pr.face).toBe('Fast · V100')
    expect(pr.autoMerge).toBe(true)
    expect(pr.humanQueue).toBe(false)
  })

  it('t5: routes 2-line README typo (unhead#1182) to Fast · V20 and excludes it from human review queue', () => {
    const typo = evaluatePullRequestScore({
      worth: 1,
      easeFloor: 5,
      ciStatus: 'passing',
      isTinyDocOrConfig: true,
    })
    const d1Fix = evaluatePullRequestScore({
      worth: 5,
      easeFloor: 2,
      hasProtectedPaths: true,
      ciStatus: 'passing',
      hasTargetedTest: true,
    })
    expect(typo.gate).toBe('Fast')
    expect(typo.face).toBe('Fast · V20')
    expect(typo.autoMerge).toBe(true)

    const humanQueue = rankPullRequestsForHumanQueue([
      { id: 'unhead#1182', score: typo },
      { id: 'gscdump#1881', score: d1Fix },
    ])
    expect(humanQueue.map(item => item.id)).toEqual(['gscdump#1881'])
  })

  it('t6: routes critical gnarly diff (gscdump#1891) to Delicate · V100 at Rank 1 of human queue (never closed)', () => {
    const criticalGnarly = evaluatePullRequestScore({
      worth: 5,
      easeFloor: 2,
      hasProtectedPaths: true,
      ciStatus: 'passing',
      hasTargetedTest: true,
    })
    const everydayReview = evaluatePullRequestScore({
      worth: 4,
      easeFloor: 3,
      ciStatus: 'passing',
      hasTargetedTest: true,
    })
    expect(criticalGnarly.gate).toBe('Delicate')
    expect(criticalGnarly.face).toBe('Delicate · V100')
    expect(criticalGnarly.autoMerge).toBe(false)
    expect(criticalGnarly.skipRepair).toBe(false)

    const humanQueue = rankPullRequestsForHumanQueue([
      { id: 'pulld#40', score: everydayReview },
      { id: 'gscdump#1891', score: criticalGnarly },
    ])
    expect(humanQueue.map(item => item.id)).toEqual(['gscdump#1891', 'pulld#40'])
  })

  it('t7: excludes regression tests and ignorePaths from prod Ease and mergeRisk LOC caps (gscdump#1881, pulld#40)', () => {
    const gscdumpFiles = [
      { path: 'server/utils/d1-provision.ts', status: 'modified', additions: 25, deletions: 12 },
      { path: 'server/api/cli/revoke.post.ts', status: 'modified', additions: 10, deletions: 2 },
      { path: 'test/d1-timestamps.test.ts', status: 'added', additions: 444, deletions: 0 },
    ]
    const gscFloor = prEaseFloor(gscdumpFiles)
    expect(gscFloor.prodFiles).toBe(2)
    expect(gscFloor.prodLines).toBe(49)
    expect(gscFloor.floor).toBe(5)
    expect(mergeRiskFloor(gscdumpFiles)._tag).toBe('Contained')

    const pulldFiles = [
      { path: 'src/review.ts', status: 'modified', additions: 11, deletions: 1 },
      { path: 'src/runner.ts', status: 'modified', additions: 15, deletions: 3 },
      { path: 'src/action.ts', status: 'modified', additions: 24, deletions: 8 },
      { path: 'dist/action.mjs', status: 'modified', additions: 90, deletions: 90 },
      { path: 'test/gated-review.test.ts', status: 'modified', additions: 55, deletions: 0 },
      { path: 'test/action-job-dispatch.test.ts', status: 'modified', additions: 85, deletions: 0 },
      { path: 'test/runner.test.ts', status: 'modified', additions: 20, deletions: 0 },
    ]
    const pulldFloor = prEaseFloor(pulldFiles, { ignorePaths: ['dist/**'] })
    expect(pulldFloor.prodFiles).toBe(3)
    expect(pulldFloor.prodLines).toBe(62)
    expect(pulldFloor.floor).toBe(5)
  })

  it('t8: routes planned breaking rename (pulld#38) to Delicate, never Reject', () => {
    const floor = prEaseFloor(
      [
        { path: '.github/workflows/pulld-review.yml', status: 'added', additions: 35, deletions: 0 },
        { path: 'src/cli.ts', status: 'modified', additions: 120, deletions: 120 },
      ],
      { isBreakingRename: true },
    )
    expect(floor.floor).toBe(2)

    const pr = evaluatePullRequestScore({
      worth: 3,
      easeFloor: floor.floor,
      agentEase: 1,
      hasProtectedPaths: floor.hasProtectedPaths,
      ciStatus: 'passing',
      hasTargetedTest: true,
    })
    expect(pr.gate).toBe('Delicate')
    expect(pr.face).toBe('Delicate · V60')
    expect(pr.skipRepair).toBe(false)
  })

  it('t9: routes PRs with running CI or Review checks (gscdump#1883) to InFlight, not Unproven', () => {
    const pr = evaluatePullRequestScore({
      worth: 4,
      easeFloor: 3,
      ciStatus: 'passing',
      checksInFlight: true,
      hasTargetedTest: true,
    })
    expect(pr.gate).toBe('InFlight')
    expect(pr.face).toBe('In flight · V80')
    expect(pr.humanQueue).toBe(false)
    expect(pr.autoMerge).toBe(false)
  })

  it('t10: lowers Ease for intentional tested follow-up batches (gscdump#1883) without crashing Confidence', () => {
    const pr = evaluatePullRequestScore({
      worth: 4,
      scopeFit: 'BatchedFollowUp',
      easeFloor: 4,
      ciStatus: 'passing',
      hasTargetedTest: true,
    })
    expect(pr.gate).toBe('Review')
    expect(pr.ease).toBe(3)
    expect(pr.confidence).toBe(95)
    expect(pr.humanQueue).toBe(true)
  })

  it('t11: routes high-worth PR missing tests/CI (pulld#44) to Unproven · V100 without closing', () => {
    const pr = evaluatePullRequestScore({
      worth: 5,
      easeFloor: 4,
      ciStatus: 'missing',
      hasTargetedTest: false,
    })
    expect(pr.gate).toBe('Unproven')
    expect(pr.face).toBe('Unproven · V100')
    expect(pr.skipRepair).toBe(false)
    expect(pr.autoMerge).toBe(false)
  })

  it('t12: routes VISION.md violations (W0) and bloated low-worth PRs (W1, E2) to Reject and skips Repair', () => {
    const visionViolation = evaluatePullRequestScore({
      worth: 0,
      visionFit: 'Misaligned',
      scopeFit: 'WrongPremise',
      easeFloor: 2,
      ciStatus: 'passing',
      hasTargetedTest: true,
    })
    expect(visionViolation.gate).toBe('Reject')
    expect(visionViolation.face).toBe('Reject · V0')
    expect(visionViolation.skipRepair).toBe(true)

    const bloated = evaluatePullRequestScore({
      worth: 1,
      visionFit: 'Aligned',
      easeFloor: 2,
      ciStatus: 'passing',
      hasTargetedTest: true,
    })
    expect(bloated.gate).toBe('Reject')
    expect(bloated.face).toBe('Reject · V20')
    expect(bloated.skipRepair).toBe(true)
  })

  it('t13: rejects VISION.md non-goal issues at Stage 1 intake with zero repo read (pulld#52)', () => {
    const intake = evaluateIssueIntake({
      worth: 0,
      visionFit: 'Misaligned',
      hasRepro: false,
    })
    expect(intake._tag).toBe('Reject')
    if (intake._tag === 'Reject')
      expect(intake.face).toBe('Reject · V0')
  })

  it('t14: routes issues missing repro/logs to NeedsInfo at Stage 1 intake (og-image#840)', () => {
    const intake = evaluateIssueIntake({
      worth: 4,
      visionFit: 'Aligned',
      hasRepro: false,
    })
    expect(intake._tag).toBe('NeedsInfo')
    if (intake._tag === 'NeedsInfo')
      expect(intake.face).toBe('Needs info · V80')
  })

  it('t15: ranks Ready issues by Value desc then Ease desc (unhead#1173 -> mdream#509 -> gscdump#1859)', () => {
    const ranked = rankIssues([
      { id: 'gscdump#1859', score: evaluateIssueScore({ worth: 2, hasRepro: true, confidence: 90, ease: 5 }) },
      { id: 'mdream#509', score: evaluateIssueScore({ worth: 3, hasRepro: true, confidence: 95, ease: 3 }) },
      { id: 'unhead#1173', score: evaluateIssueScore({ worth: 4, hasRepro: true, confidence: 95, ease: 5 }) },
    ])
    expect(ranked.map(item => [item.id, item.score.face])).toEqual([
      ['unhead#1173', 'Ready · V80'],
      ['mdream#509', 'Ready · V60'],
      ['gscdump#1859', 'Ready · V40'],
    ])
  })

  it('t16: routes cross-repo/API design issues and huge epics to Spec sorted by Value desc, plus ranks whole board', () => {
    const ranked = rankIssues([
      { id: 'sitemap#761', score: evaluateIssueScore({ worth: 3, hasRepro: true, confidence: 75, ease: 3, needsDesignSpec: true }) },
      { id: 'og-image#791', score: evaluateIssueScore({ worth: 3, hasRepro: true, confidence: 75, ease: 2, needsDesignSpec: true }) },
      { id: 'gscdump#1902', score: evaluateIssueScore({ worth: 5, hasRepro: true, confidence: 85, ease: 1 }) },
    ])
    expect(ranked.map(item => [item.id, item.score.face])).toEqual([
      ['gscdump#1902', 'Spec · V100'],
      ['sitemap#761', 'Spec · V60'],
      ['og-image#791', 'Spec · V60'],
    ])

    const board = rankBoardWork([
      { kind: 'routine', id: 'daily-checkin', value: 40 },
      { kind: 'issue_ready', id: 'unhead#1173', value: 80, ease: 5 },
      { kind: 'pr_fast_merge', id: 'unhead#1182', value: 20, ease: 5 },
      { kind: 'pr_review_repair', id: 'gscdump#1881', value: 100, ease: 2 },
    ])
    expect(board.map(item => item.id)).toEqual([
      'gscdump#1881',
      'unhead#1182',
      'unhead#1173',
      'daily-checkin',
    ])
  })
})
