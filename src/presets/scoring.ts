import type { EaseTier, MergeRiskFloorResult } from './merge-risk.ts'
import type { ReviewPolicy } from './policy.ts'
import { BUILTIN_REVIEW_POLICIES } from './policy.ts'

/** Anchored 0..5 Worth bucket (Reach + User Utility + Vision Fit). */
export type WorthTier = 0 | 1 | 2 | 3 | 4 | 5

/** Project vision alignment for a pull request or issue. */
export type VisionFit = 'Aligned' | 'Reconsider' | 'Misaligned'

/** Scope alignment between a pull request diff and its linked issue or goal. */
export type ScopeFit = 'Focused' | 'BatchedFollowUp' | 'ScopeCreep' | 'WrongPremise'

/** Finding severity inside a single pull request review. */
export type ReviewFindingSeverity = 'critical' | 'high' | 'medium' | 'low'

/** Canonical pull request verdict bucket shown beside Value (`Verdict · V##`). */
export type PullRequestVerdict = 'Fast' | 'Review' | 'Delicate' | 'Pending' | 'Unproven' | 'Blocked' | 'Reject'

export type CiEvidenceStatus = 'passing' | 'failing' | 'missing' | 'pending'

export interface ScoringFindingInput {
  severity: ReviewFindingSeverity
  confidence: number
  path: string
  line: number
}

export interface PullRequestAssessmentInput {
  worth: WorthTier
  visionFit?: VisionFit
  /** Required to emit `Misaligned` -> `Reject`; missing doc downgrades to `Reconsider`. */
  citedVisionDoc?: string | null
  scopeFit?: ScopeFit
  /** Verified linked issue/PR refs count (required to accept `BatchedFollowUp`). */
  verifiedLinkedRefs?: number
  floor: MergeRiskFloorResult
  /** Optional agent-assessed Ease (`0..5`); monotonically clamped against `floor.easeFloor`. */
  agentEase?: EaseTier
  ciStatus: CiEvidenceStatus
  /** True when any required CI or reviewer check is still running. */
  requiredChecksPending?: boolean
  /** True when a required check has exceeded the stale timeout (escalates out of Pending). */
  requiredCheckHung?: boolean
  /** True when the pull request includes or ran a targeted test for the changed behavior. */
  hasTargetedTest?: boolean
  /** True when the diff is pure documentation/prose. */
  isProseOnly?: boolean
  /** Diff coverage completeness. */
  coverage?: 'complete' | 'incomplete'
  /** Findings from review agent(s). */
  findings?: ReadonlyArray<Pick<ScoringFindingInput, 'severity' | 'confidence'>>
  /** True when the gate ran a full merge-proof review. */
  mergeProofEligible?: boolean
  /** True when a lightweight sanity review ran without full merge proof. */
  ranSanityOnly?: boolean
  /** True when the author is untrusted or the pull request comes from an external fork. */
  isUntrustedAuthor?: boolean
  isFork?: boolean
  /** True when the repository has no CI workflows configured. */
  repoHasNoCi?: boolean
  /** Number of repair rounds already attempted for this pull request. */
  repairRound?: number
  /** Number of findings repeated identically across consecutive repair rounds. */
  repeatedBlockingFindings?: number
  /** Active repository review policy (defaults to `balanced`). */
  policy?: ReviewPolicy
}

export interface PullRequestAssessment {
  verdict: PullRequestVerdict
  /** Strict 20-step grid: `0 | 20 | 40 | 60 | 80 | 100`. */
  value: number
  /** Compact face badge (`Verdict · V##`). */
  face: string
  /** Service copy uses `Dismissal recommended` for `Reject`. */
  serviceLabel: string
  worth: WorthTier
  visionFit: VisionFit
  scopeFit: ScopeFit
  confidence: number
  ease: EaseTier
  easeFloor: EaseTier
  blockingFindings: number
  advisoryRisk: boolean
  fastEligible: boolean
  skipRepair: boolean
  needsYou: boolean
  reason: string
}

const SEVERITY_ORDER: Record<ReviewFindingSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
}

/** Fail-closed confidence sanitizer: `NaN`/`Infinity` -> `0`, clamped to `0..100`. */
export function sanitizeConfidence(value: number): number {
  if (!Number.isFinite(value))
    return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

/** Maps `(worth, visionFit)` onto the strict 20-step Value grid (`0..100`). */
export function worthToValue(worth: WorthTier, visionFit: VisionFit = 'Aligned'): number {
  if (visionFit === 'Misaligned' || worth === 0)
    return 0
  const raw = worth * 20
  return visionFit === 'Reconsider' ? Math.min(raw, 60) : raw
}

/** Blocking rule: `critical` at `>= 75` or `high` at `>= 80`. */
export function isBlockingFinding(finding: Pick<ScoringFindingInput, 'severity' | 'confidence'>): boolean {
  const confidence = sanitizeConfidence(finding.confidence)
  if (finding.severity === 'critical')
    return confidence >= 75
  if (finding.severity === 'high')
    return confidence >= 80
  return false
}

/** Advisory risk: `critical` at `60..74`, `high` at `60..79`, or `>= 2` `medium` findings at `>= 80`. */
export function hasAdvisoryFindingRisk(findings: ReadonlyArray<Pick<ScoringFindingInput, 'severity' | 'confidence'>>): boolean {
  let mediumHighConfidence = 0
  for (const finding of findings) {
    const confidence = sanitizeConfidence(finding.confidence)
    if (finding.severity === 'critical' && confidence >= 60 && confidence < 75)
      return true
    if (finding.severity === 'high' && confidence >= 60 && confidence < 80)
      return true
    if (finding.severity === 'medium' && confidence >= 80)
      mediumHighConfidence++
  }
  return mediumHighConfidence >= 2
}

/** Level 1: Deterministic finding order (`severity desc`, `confidence desc`, `path asc`, `line asc`). */
export function sortReviewFindings<T extends ScoringFindingInput>(findings: readonly T[]): T[] {
  return [...findings].sort((left, right) => {
    const severityDelta = SEVERITY_ORDER[right.severity] - SEVERITY_ORDER[left.severity]
    if (severityDelta !== 0)
      return severityDelta
    const confidenceDelta = sanitizeConfidence(right.confidence) - sanitizeConfidence(left.confidence)
    if (confidenceDelta !== 0)
      return confidenceDelta
    const pathDelta = left.path.localeCompare(right.path)
    if (pathDelta !== 0)
      return pathDelta
    return left.line - right.line
  })
}

/** Level 2: Deterministic W · C · E pull request verdict + Value engine with all red-team guardrails. */
export function assessPullRequest(input: PullRequestAssessmentInput): PullRequestAssessment {
  const policy = input.policy ?? BUILTIN_REVIEW_POLICIES.balanced
  const untrusted = input.isUntrustedAuthor === true || input.isFork === true

  const worth: WorthTier = input.isProseOnly && input.worth > 2 ? 2 : input.worth

  let visionFit: VisionFit = input.visionFit ?? 'Aligned'
  if (visionFit === 'Misaligned' && !input.citedVisionDoc)
    visionFit = 'Reconsider'

  const rawScope: ScopeFit = input.scopeFit ?? 'Focused'
  const validBatch = !untrusted && (input.verifiedLinkedRefs ?? 0) >= 2 && input.hasTargetedTest === true
  const scopeFit: ScopeFit = rawScope === 'BatchedFollowUp' && !validBatch ? 'ScopeCreep' : rawScope

  const findings = input.findings ?? []
  const blockingFindings = findings.filter(isBlockingFinding).length
  const advisoryRisk = hasAdvisoryFindingRisk(findings)

  let ease: EaseTier = Math.min(input.floor.easeFloor, input.agentEase ?? input.floor.easeFloor) as EaseTier
  if (input.floor.hasProtectedPaths && ease > 2)
    ease = 2
  if (scopeFit === 'BatchedFollowUp' && ease > 3)
    ease = 3

  let confidence = 75
  if (input.ciStatus === 'passing') {
    confidence = input.hasTargetedTest || input.isProseOnly ? 95 : 75
  }
  else if (input.ciStatus === 'pending') {
    confidence = input.hasTargetedTest ? 75 : 65
  }
  else if (input.ciStatus === 'missing' && input.repoHasNoCi === true) {
    confidence = input.hasTargetedTest || input.isProseOnly ? 75 : 65
  }
  else {
    confidence = 40
  }

  if (advisoryRisk)
    confidence = Math.min(confidence, 80)
  if (input.coverage === 'incomplete' || scopeFit === 'ScopeCreep')
    confidence = Math.min(confidence, 60)
  if (blockingFindings > 0)
    confidence = Math.min(confidence, 40)

  const isHardReject = visionFit === 'Misaligned' || worth === 0 || scopeFit === 'WrongPremise'
  const value = isHardReject ? 0 : worthToValue(worth, visionFit)

  const make = (verdict: PullRequestVerdict, fastEligible: boolean, skipRepair: boolean, needsYou: boolean, reason: string): PullRequestAssessment => {
    const finalFast = untrusted ? false : fastEligible
    const finalSkipRepair = untrusted ? true : skipRepair
    let finalVerdict = verdict
    let finalNeedsYou = needsYou
    if (untrusted && finalVerdict === 'Fast') {
      finalVerdict = 'Review'
      finalNeedsYou = true
    }
    return {
      verdict: finalVerdict,
      value,
      face: `${finalVerdict} · V${value}`,
      serviceLabel: finalVerdict === 'Reject' ? 'Dismissal recommended' : finalVerdict,
      worth,
      visionFit,
      scopeFit,
      confidence,
      ease,
      easeFloor: input.floor.easeFloor,
      blockingFindings,
      advisoryRisk,
      fastEligible: finalFast,
      skipRepair: finalSkipRepair,
      needsYou: finalNeedsYou,
      reason,
    }
  }

  if (isHardReject)
    return make('Reject', false, true, true, 'Pull request violates repository vision or premise. Skip Repair.')

  if (blockingFindings > 0) {
    const repairExhausted = (input.repairRound ?? 0) >= policy.repairMaxRounds || (input.repeatedBlockingFindings ?? 0) > 0
    if (repairExhausted)
      return make('Delicate', false, true, true, 'Repair budget exhausted with open blocking findings; escalated to Needs you.')
    return make('Blocked', false, visionFit === 'Reconsider', false, `${blockingFindings} blocking ${blockingFindings === 1 ? 'finding requires' : 'findings require'} repair before merge.`)
  }

  if (input.ciStatus === 'failing') {
    const repairExhausted = (input.repairRound ?? 0) >= policy.repairMaxRounds
    return make('Unproven', false, repairExhausted, repairExhausted, 'Required CI checks are failing.')
  }

  if (input.requiredCheckHung)
    return make('Unproven', false, true, true, 'A required check exceeded the stale timeout and requires human attention.')

  if (input.requiredChecksPending || input.ciStatus === 'pending')
    return make('Pending', false, false, false, 'Required checks are still running.')

  if (input.ciStatus === 'missing' || confidence < 65) {
    if (input.repoHasNoCi && confidence >= 65)
      return make('Review', false, true, true, 'Repository has no CI configured; requires human verification.')
    const reason = scopeFit === 'ScopeCreep'
      ? 'Scope creep beyond the linked issue. Trim unrelated edits before merge.'
      : input.coverage === 'incomplete'
        ? 'Diff coverage is incomplete. Review remaining files before merge.'
        : 'Missing passing CI or targeted test proof.'
    const escalated = input.repoHasNoCi === true || (input.repairRound ?? 0) >= policy.repairMaxRounds
    return make('Unproven', false, escalated, escalated, reason)
  }

  if (worth === 1 && ease <= 2)
    return make('Reject', false, true, true, 'Low worth combined with high maintenance friction. Dismissal recommended.')

  if (visionFit === 'Reconsider')
    return make('Review', false, true, true, 'Direction flagged Reconsider. Confirm trade-off before merging.')

  const proofClears = input.mergeProofEligible === true
    || (input.ranSanityOnly === true && policy.fastMerge.allowSanityProof && !input.floor.hasProtectedPaths)
  const strictDocsCheck = !policy.fastMerge.docsAndDepsOnly || input.isProseOnly === true || input.floor.prodFiles === 0
  if (
    worth < 5
    && input.floor.risk._tag === 'Contained'
    && !input.floor.hasProtectedPaths
    && !advisoryRisk
    && proofClears
    && strictDocsCheck
    && ease >= policy.fastMerge.minEase
    && confidence >= policy.fastMerge.minConfidence
    && input.ciStatus === 'passing'
  ) {
    return make('Fast', true, false, false, 'Proven and isolated pull request eligible for auto-merge.')
  }

  if (ease <= policy.delicateMaxEase || worth === 5) {
    return make('Delicate', false, false, true, worth === 5
      ? 'Critical pull request requires human eyes before merge.'
      : 'High coupling or sensitive paths require deep human review.')
  }

  return make('Review', false, false, true, 'Proven pull request ready for human review.')
}

export type IssueKind = 'bug' | 'feature' | 'chore' | 'question'
export type IssueScoringRoute = 'READY_TO_IMPLEMENT' | 'READY_TO_SPEC' | 'NEEDS_INFO' | 'WAIT_TO_IMPLEMENT' | 'DISCUSSION'

export interface IssueIntakeInput {
  kind: IssueKind
  worth: WorthTier
  visionFit?: VisionFit
  citedVisionDoc?: string | null
  hasSufficientContext: boolean
  missingContextReason?: string
}

export type IssueIntakeDecision
  = | { _tag: 'Reject', route: 'WAIT_TO_IMPLEMENT', value: 0, face: 'Reject · V0', reason: string }
    | { _tag: 'NeedsInfo', route: 'NEEDS_INFO', value: number, face: string, reason: string }
    | { _tag: 'Discussion', route: 'DISCUSSION', value: number, face: string, reason: string }
    | { _tag: 'ProceedToTriage', value: number }

export interface IssueScoreInput {
  kind: IssueKind
  worth: WorthTier
  visionFit?: VisionFit
  citedVisionDoc?: string | null
  hasSufficientContext: boolean
  confidence: number
  ease: EaseTier
  needsDesignSpec?: boolean
  policy?: ReviewPolicy
}

export interface IssueScore {
  route: IssueScoringRoute
  shortLabel: 'Ready' | 'Spec' | 'Needs info' | 'Reject' | 'Discussion'
  value: number
  face: string
  worth: WorthTier
  visionFit: VisionFit
  confidence: number
  ease: EaseTier
  needsYouDecision: boolean
  reason: string
}

export interface DriftCheckInput {
  linkedIssueEase: EaseTier
  diffEaseFloor: EaseTier
}

export type ImplementationDriftDecision
  = | { _tag: 'WithinScope' }
    | { _tag: 'DemoteToSpec', reason: string }

export function evaluateIssueIntake(input: IssueIntakeInput): IssueIntakeDecision {
  const visionFit: VisionFit = input.visionFit ?? 'Aligned'
  const value = worthToValue(input.worth, visionFit)

  if (input.kind === 'question')
    return { _tag: 'Discussion', route: 'DISCUSSION', value, face: `Discussion · V${value}`, reason: 'Support or usage question belongs in Discussions.' }
  if ((visionFit === 'Misaligned' && input.citedVisionDoc) || input.worth === 0) {
    return {
      _tag: 'Reject',
      route: 'WAIT_TO_IMPLEMENT',
      value: 0,
      face: 'Reject · V0',
      reason: input.citedVisionDoc
        ? `Outside repository vision (${input.citedVisionDoc}). Reject at Stage 1 intake.`
        : 'Net-zero worth. Reject at Stage 1 intake.',
    }
  }
  if (!input.hasSufficientContext) {
    return {
      _tag: 'NeedsInfo',
      route: 'NEEDS_INFO',
      value,
      face: `Needs info · V${value}`,
      reason: input.missingContextReason ?? (input.kind === 'bug'
        ? 'Missing reproduction, logs, or version details.'
        : 'Missing concrete use case or expected behavior.'),
    }
  }
  return { _tag: 'ProceedToTriage', value }
}

export function evaluateIssueScore(input: IssueScoreInput): IssueScore {
  const policy = input.policy ?? BUILTIN_REVIEW_POLICIES.balanced
  const confidence = sanitizeConfidence(input.confidence)
  let visionFit: VisionFit = input.visionFit ?? 'Aligned'
  if (visionFit === 'Misaligned' && !input.citedVisionDoc)
    visionFit = 'Reconsider'

  const isReject = visionFit === 'Misaligned' || input.worth === 0
  const value = isReject ? 0 : worthToValue(input.worth, visionFit)

  const make = (
    route: IssueScoringRoute,
    shortLabel: IssueScore['shortLabel'],
    needsYouDecision: boolean,
    reason: string,
  ): IssueScore => ({
    route,
    shortLabel,
    value,
    face: `${shortLabel} · V${value}`,
    worth: input.worth,
    visionFit,
    confidence,
    ease: input.ease,
    needsYouDecision,
    reason,
  })

  if (input.kind === 'question')
    return make('DISCUSSION', 'Discussion', false, 'Support or usage question belongs in Discussions.')
  if (isReject)
    return make('WAIT_TO_IMPLEMENT', 'Reject', false, 'Outside repository vision or net-zero worth.')
  if (!input.hasSufficientContext || confidence < 50)
    return make('NEEDS_INFO', 'Needs info', false, 'Missing reproduction, logs, or clear expected behavior.')
  if (input.needsDesignSpec || confidence < 80 || input.ease <= policy.issueSpecMaxEase || visionFit === 'Reconsider') {
    const needsYou = input.needsDesignSpec === true || visionFit === 'Reconsider'
    return make('READY_TO_SPEC', 'Spec', needsYou, 'Open design choice, cross-repo ownership, or architectural coupling requires a spec first.')
  }
  return make('READY_TO_IMPLEMENT', 'Ready', false, 'Clear context and bounded implementation scope.')
}

export function detectImplementationDrift(input: DriftCheckInput): ImplementationDriftDecision {
  if (input.linkedIssueEase >= 4 && input.diffEaseFloor <= 2) {
    return {
      _tag: 'DemoteToSpec',
      reason: `Implementation ease dropped from E${input.linkedIssueEase} to E${input.diffEaseFloor}. Demote issue to Spec before opening a pull request.`,
    }
  }
  return { _tag: 'WithinScope' }
}

export interface RankedPullRequestEntry {
  id: string
  assessment: PullRequestAssessment
  fleetPriority: number
}

export interface RankedIssueEntry {
  id: string
  score: IssueScore
  fleetPriority: number
}

export type ServiceQueueEntry
  = | { kind: 'pr_review_repair', id: string, value: number, fleetPriority: number, ease: EaseTier }
    | { kind: 'pr_fast_merge', id: string, value: number, fleetPriority: number, ease: EaseTier }
    | { kind: 'issue_ready', id: string, value: number, fleetPriority: number, ease: EaseTier }
    | { kind: 'routine', id: string, value: number, fleetPriority: number }

const ISSUE_ROUTE_ORDER: Record<IssueScoringRoute, number> = {
  READY_TO_IMPLEMENT: 1,
  READY_TO_SPEC: 2,
  NEEDS_INFO: 3,
  DISCUSSION: 4,
  WAIT_TO_IMPLEMENT: 5,
}

const SERVICE_QUEUE_ORDER: Record<ServiceQueueEntry['kind'], number> = {
  pr_review_repair: 1,
  pr_fast_merge: 2,
  issue_ready: 3,
  routine: 4,
}

export function rankNeedsYouPullRequests<T extends RankedPullRequestEntry>(entries: readonly T[]): T[] {
  return entries
    .filter(entry => entry.assessment.needsYou)
    .sort((left, right) => {
      const valueDelta = right.assessment.value - left.assessment.value
      if (valueDelta !== 0)
        return valueDelta
      const priorityDelta = right.fleetPriority - left.fleetPriority
      if (priorityDelta !== 0)
        return priorityDelta
      const easeDelta = right.assessment.ease - left.assessment.ease
      if (easeDelta !== 0)
        return easeDelta
      return left.id.localeCompare(right.id)
    })
}

export function rankIssues<T extends RankedIssueEntry>(entries: readonly T[]): T[] {
  return [...entries].sort((left, right) => {
    const laneDelta = ISSUE_ROUTE_ORDER[left.score.route] - ISSUE_ROUTE_ORDER[right.score.route]
    if (laneDelta !== 0)
      return laneDelta
    const valueDelta = right.score.value - left.score.value
    if (valueDelta !== 0)
      return valueDelta
    const priorityDelta = right.fleetPriority - left.fleetPriority
    if (priorityDelta !== 0)
      return priorityDelta
    const easeDelta = right.score.ease - left.score.ease
    if (easeDelta !== 0)
      return easeDelta
    return left.id.localeCompare(right.id)
  })
}

export function rankServiceQueue<T extends ServiceQueueEntry>(entries: readonly T[]): T[] {
  return [...entries].sort((left, right) => {
    const kindDelta = SERVICE_QUEUE_ORDER[left.kind] - SERVICE_QUEUE_ORDER[right.kind]
    if (kindDelta !== 0)
      return kindDelta
    const valueDelta = right.value - left.value
    if (valueDelta !== 0)
      return valueDelta
    const priorityDelta = right.fleetPriority - left.fleetPriority
    if (priorityDelta !== 0)
      return priorityDelta
    const leftEase = 'ease' in left ? left.ease : 0
    const rightEase = 'ease' in right ? right.ease : 0
    if (rightEase !== leftEase)
      return rightEase - leftEase
    return left.id.localeCompare(right.id)
  })
}
