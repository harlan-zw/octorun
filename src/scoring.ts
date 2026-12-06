import type { DirectionStatus } from './direction.ts'
import type { MergeRiskFile, MergeRiskPolicy } from './merge-risk.ts'
import { DEFAULT_MERGE_RISK_POLICY, isInstructionPath, matchesGlob } from './merge-risk.ts'

/** Anchored 0..5 Worth bucket (RICE-derived Reach + User Utility + Vision Fit). */
export type WorthTier = 0 | 1 | 2 | 3 | 4 | 5

/** Anchored 0..5 Ease bucket (higher is easier / safer to merge or implement). */
export type EaseTier = 0 | 1 | 2 | 3 | 4 | 5

/** Project vision alignment for a PR or Issue. */
export type VisionFit = DirectionStatus

/** Scope alignment between a PR diff and its linked issue or stated goal. */
export type ScopeFit = 'Focused' | 'BatchedFollowUp' | 'ScopeCreep' | 'WrongPremise'

/** Finding severity inside a single PR review. */
export type ReviewFindingSeverity = 'critical' | 'high' | 'medium' | 'low'

/** Categorical gate shown on a PR face beside Value (V0..V100). */
export type PullRequestGate = 'Fast' | 'Review' | 'Delicate' | 'InFlight' | 'Unproven' | 'Blocked' | 'Reject'

/** Categorical gate shown on an Issue face beside Value (V0..V100). */
export type IssueGate = 'Ready' | 'Spec' | 'NeedsInfo' | 'Reject'

export type CiEvidenceStatus = 'passing' | 'failing' | 'missing' | 'pending'

export interface ScoringFindingInput {
  severity: ReviewFindingSeverity
  confidence: number
  path: string
  line: number
}

export interface PrEaseFloorOptions {
  ignorePaths?: readonly string[]
  sensitivePaths?: readonly string[]
  hasMergeConflicts?: boolean
  isBreakingRename?: boolean
  maximumProdFiles?: number
  maximumProdLines?: number
}

export interface PrEaseFloorResult {
  floor: EaseTier
  prodFiles: number
  prodLines: number
  hasProtectedPaths: boolean
  reason: string
}

export interface PullRequestScoreInput {
  worth: WorthTier
  visionFit?: VisionFit
  scopeFit?: ScopeFit
  /** Optional agent-claimed Ease (0..5); combined monotonically via Math.min(easeFloor, agentEase). */
  agentEase?: EaseTier
  /** Deterministic Ease floor computed from non-test, non-ignored production files. */
  easeFloor: EaseTier
  hasProtectedPaths?: boolean
  ciStatus: CiEvidenceStatus
  /** True when CI or review checks are currently running (routes to InFlight, not Unproven). */
  checksInFlight?: boolean
  hasTargetedTest?: boolean
  isTinyDocOrConfig?: boolean
  coverage?: 'complete' | 'incomplete'
  /** Findings from review; only blocking findings (critical/high with confidence >= 80) block and cap PR confidence. */
  findings?: readonly Pick<ScoringFindingInput, 'severity' | 'confidence'>[]
}

export interface PullRequestScore {
  gate: PullRequestGate
  /** Single 0..100 Value number used for queue ranking. */
  value: number
  /** Compact scannable label, e.g. `Delicate · V100` or `Fast · V20`. */
  face: string
  worth: WorthTier
  visionFit: VisionFit
  scopeFit: ScopeFit
  /** Deterministic evidence-capped Confidence (0..100). */
  confidence: number
  /** Monotonic effective Ease (0..5). */
  ease: EaseTier
  easeFloor: EaseTier
  blockingFindings: number
  autoMerge: boolean
  skipRepair: boolean
  humanQueue: boolean
  reason: string
}

export interface IssueIntakeInput {
  worth: WorthTier
  visionFit?: VisionFit
  hasRepro: boolean
  missingInfoReason?: string
}

export type IssueIntakeDecision
  = | { _tag: 'Reject', value: number, face: string, reason: string }
    | { _tag: 'NeedsInfo', value: number, face: string, reason: string }
    | { _tag: 'ProceedToTriage', value: number }

export interface IssueScoreInput {
  worth: WorthTier
  visionFit?: VisionFit
  hasRepro: boolean
  /** Problem clarity / root-cause confidence (0..100). */
  confidence: number
  /** Implementation ease (0..5, higher is easier; replaces inverted difficulty 1..5). */
  ease: EaseTier
  /** True when the issue has unresolved API, UX, or cross-repo ownership trade-offs. */
  needsDesignSpec?: boolean
}

export interface IssueScore {
  gate: IssueGate
  value: number
  face: string
  worth: WorthTier
  visionFit: VisionFit
  confidence: number
  ease: EaseTier
  reason: string
}

export type BoardWorkItem
  = | { kind: 'pr_review_repair', id: string, value: number, ease: EaseTier }
    | { kind: 'pr_fast_merge', id: string, value: number, ease: EaseTier }
    | { kind: 'issue_ready', id: string, value: number, ease: EaseTier }
    | { kind: 'routine', id: string, value: number }

const SEVERITY_ORDER: Record<ReviewFindingSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
}

const TEST_FILE_PATTERN = /(?:^|\/)(?:tests?|__tests__|fixtures)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i

/** Returns true for test or fixture files excluded from production Ease LOC caps. */
export function isTestFilePath(path: string): boolean {
  return TEST_FILE_PATTERN.test(path.replaceAll('\\', '/'))
}

/**
 * Level 1: Determines whether a single review finding blocks merge and triggers Repair.
 * Only `critical` or `high` findings with `confidence >= 80` block.
 */
export function isBlockingFinding(finding: Pick<ScoringFindingInput, 'severity' | 'confidence'>): boolean {
  return (finding.severity === 'critical' || finding.severity === 'high') && finding.confidence >= 80
}

/**
 * Level 1: Ranks review findings inside one PR comment by severity desc, confidence desc, path, line.
 */
export function sortReviewFindings<T extends ScoringFindingInput>(findings: readonly T[]): T[] {
  return [...findings].sort((left, right) => {
    const severityDelta = SEVERITY_ORDER[right.severity] - SEVERITY_ORDER[left.severity]
    if (severityDelta !== 0)
      return severityDelta
    if (right.confidence !== left.confidence)
      return right.confidence - left.confidence
    if (left.path !== right.path)
      return left.path.localeCompare(right.path)
    return left.line - right.line
  })
}

/** Converts an anchored 0..5 Worth bucket + visionFit into the 0..100 Value scale. */
export function worthToValue(worth: WorthTier, visionFit: VisionFit = 'Aligned'): number {
  if (visionFit === 'Misaligned' || worth === 0)
    return 0
  const base = worth * 20
  return visionFit === 'Reconsider' ? Math.min(base, 65) : base
}

function isIgnored(file: Pick<MergeRiskFile, 'path' | 'previousPath'>, ignorePaths: readonly string[]): boolean {
  if (ignorePaths.length === 0)
    return false
  const matches = (path: string) => ignorePaths.some(pattern => matchesGlob(pattern, path))
  return matches(file.path) && (file.previousPath === undefined || matches(file.previousPath))
}

function touched(file: Pick<MergeRiskFile, 'path' | 'previousPath'>): string[] {
  return file.previousPath ? [file.path, file.previousPath] : [file.path]
}

/**
 * Level 2: Computes the deterministic PR Ease floor (0..5) strictly on non-test,
 * non-ignored production files so thorough regression tests and generated dist bundles
 * never penalize a pull request's merge Ease.
 */
export function prEaseFloor(
  files: readonly MergeRiskFile[],
  options: PrEaseFloorOptions = {},
): PrEaseFloorResult {
  if (options.hasMergeConflicts) {
    return {
      floor: 0,
      prodFiles: 0,
      prodLines: 0,
      hasProtectedPaths: false,
      reason: 'Pull request has merge conflicts.',
    }
  }

  const ignorePaths = options.ignorePaths ?? []
  const sensitivePaths = options.sensitivePaths ?? DEFAULT_MERGE_RISK_POLICY.sensitivePaths
  const maximumProdFiles = options.maximumProdFiles ?? 10
  const maximumProdLines = options.maximumProdLines ?? 300

  const activeFiles = files.filter(file => !isIgnored(file, ignorePaths))
  const prodFiles = activeFiles.filter(file => !isTestFilePath(file.path))
  const prodLines = prodFiles.reduce((sum, file) => sum + file.additions + file.deletions, 0)

  const protectedMatch = activeFiles.flatMap(touched).find(isInstructionPath)
  const sensitiveMatch = activeFiles.find(file =>
    touched(file).some(path => sensitivePaths.some(pattern => matchesGlob(pattern, path))),
  )

  if (protectedMatch !== undefined) {
    return {
      floor: 2,
      prodFiles: prodFiles.length,
      prodLines,
      hasProtectedPaths: true,
      reason: `\`${protectedMatch}\` controls agent, workflow, or repository policy.`,
    }
  }
  if (sensitiveMatch !== undefined) {
    return {
      floor: 2,
      prodFiles: prodFiles.length,
      prodLines,
      hasProtectedPaths: true,
      reason: `\`${sensitiveMatch.path}\` matches a sensitive path rule.`,
    }
  }
  if (options.isBreakingRename || prodFiles.length > 20) {
    return {
      floor: 2,
      prodFiles: prodFiles.length,
      prodLines,
      hasProtectedPaths: false,
      reason: options.isBreakingRename
        ? 'Breaking cross-repository rename requires deep human review.'
        : `Changes ${prodFiles.length} production files, above the 20-file ceiling.`,
    }
  }
  if (prodFiles.length > maximumProdFiles) {
    return {
      floor: 3,
      prodFiles: prodFiles.length,
      prodLines,
      hasProtectedPaths: false,
      reason: `Changes ${prodFiles.length} production files, above ${maximumProdFiles}.`,
    }
  }
  if (prodLines > maximumProdLines) {
    return {
      floor: 3,
      prodFiles: prodFiles.length,
      prodLines,
      hasProtectedPaths: false,
      reason: `Changes ${prodLines} production lines, above ${maximumProdLines}.`,
    }
  }
  const movedProd = prodFiles.find(file => file.status === 'removed' || file.status === 'renamed')
  if (movedProd !== undefined) {
    return {
      floor: 3,
      prodFiles: prodFiles.length,
      prodLines,
      hasProtectedPaths: false,
      reason: `\`${movedProd.path}\` is ${movedProd.status}, so callers outside the diff may still reference it.`,
    }
  }
  if (prodFiles.length <= 3 && prodLines <= 80) {
    return {
      floor: 5,
      prodFiles: prodFiles.length,
      prodLines,
      hasProtectedPaths: false,
      reason: 'Isolated production change within 3 files and 80 lines.',
    }
  }
  return {
    floor: 4,
    prodFiles: prodFiles.length,
    prodLines,
    hasProtectedPaths: false,
    reason: 'Bounded production change with clear revert scope.',
  }
}

function formatGateLabel(gate: PullRequestGate): string {
  return gate === 'InFlight' ? 'In flight' : gate
}

function formatIssueGateLabel(gate: IssueGate): string {
  return gate === 'NeedsInfo' ? 'Needs info' : gate
}

/**
 * Level 2: Evaluates a pull request into a cohesive `Gate · V##` face backed by
 * three independent W · C · E axes (no composite multiplication).
 */
export function evaluatePullRequestScore(input: PullRequestScoreInput): PullRequestScore {
  const visionFit: VisionFit = input.visionFit ?? 'Aligned'
  const scopeFit: ScopeFit = input.scopeFit ?? 'Focused'
  const blockingFindings = (input.findings ?? []).filter(isBlockingFinding).length
  const value = worthToValue(input.worth, visionFit)

  let ease: EaseTier = Math.min(input.easeFloor, input.agentEase ?? input.easeFloor) as EaseTier
  if (scopeFit === 'BatchedFollowUp' && ease > 3)
    ease = 3

  let confidence = 75
  if (input.ciStatus === 'passing') {
    if (input.hasTargetedTest)
      confidence = 95
    else if (input.isTinyDocOrConfig)
      confidence = 95
    else
      confidence = 75
  }
  else if (input.ciStatus === 'pending') {
    confidence = input.hasTargetedTest ? 75 : 65
  }
  else {
    confidence = 40
  }

  if (input.coverage === 'incomplete' || scopeFit === 'ScopeCreep')
    confidence = Math.min(confidence, 60)
  if (blockingFindings > 0)
    confidence = Math.min(confidence, 40)

  const make = (gate: PullRequestGate, autoMerge: boolean, skipRepair: boolean, humanQueue: boolean, reason: string): PullRequestScore => ({
    gate,
    value,
    face: `${formatGateLabel(gate)} · V${value}`,
    worth: input.worth,
    visionFit,
    scopeFit,
    confidence,
    ease,
    easeFloor: input.easeFloor,
    blockingFindings,
    autoMerge,
    skipRepair,
    humanQueue,
    reason,
  })

  if (visionFit === 'Misaligned' || input.worth === 0 || scopeFit === 'WrongPremise') {
    return make('Reject', false, true, false, 'Violates repository vision or has net-negative worth. Skip Repair.')
  }
  if (input.checksInFlight || input.ciStatus === 'pending') {
    return make('InFlight', false, false, false, 'CI or review checks are still running.')
  }
  if (blockingFindings > 0) {
    return make('Blocked', false, visionFit === 'Reconsider', false, `${blockingFindings} blocking ${blockingFindings === 1 ? 'finding' : 'findings'} require repair before merge.`)
  }
  if (input.ciStatus === 'failing' || input.ciStatus === 'missing' || confidence < 65) {
    const reason = scopeFit === 'ScopeCreep'
      ? 'Scope creep beyond the linked issue. Trim unrelated edits before merge.'
      : input.coverage === 'incomplete'
        ? 'Diff coverage is incomplete. Review remaining files before merge.'
        : 'Missing passing CI or targeted test proof. Do not merge or close yet.'
    return make('Unproven', false, false, false, reason)
  }
  if (input.worth === 1 && ease <= 2) {
    return make('Reject', false, true, false, 'Low worth combined with high maintenance friction. Recommend closing.')
  }
  if (visionFit === 'Reconsider') {
    return make('Review', false, true, true, 'Direction flagged Reconsider. Confirm trade-off before merging.')
  }
  if (ease >= 4 && confidence >= 85 && input.ciStatus === 'passing' && !input.hasProtectedPaths) {
    return make('Fast', true, false, false, 'Proven and isolated change eligible for automatic merge.')
  }
  if (ease <= 2) {
    return make('Delicate', false, false, true, 'High coupling or sensitive paths require deep human review.')
  }
  return make('Review', false, false, true, 'Proven change ready for standard human review.')
}

/**
 * Level 2: Ranks PRs waiting on human review.
 * Excludes hands-free `Fast` auto-merge PRs and `InFlight` PRs, then sorts strictly
 * by `Value` descending, tie-broken by `Ease` descending.
 */
export function rankPullRequestsForHumanQueue<T extends { score: PullRequestScore }>(items: readonly T[]): T[] {
  return items
    .filter(item => item.score.humanQueue)
    .sort((left, right) => {
      if (right.score.value !== left.score.value)
        return right.score.value - left.score.value
      return right.score.ease - left.score.ease
    })
}

/**
 * Level 3 (Stage 1): Cheap zero-repo-read Issue intake check using Worth + VisionFit + Repro.
 */
export function evaluateIssueIntake(input: IssueIntakeInput): IssueIntakeDecision {
  const visionFit: VisionFit = input.visionFit ?? 'Aligned'
  const value = worthToValue(input.worth, visionFit)
  if (visionFit === 'Misaligned' || input.worth === 0) {
    return {
      _tag: 'Reject',
      value: 0,
      face: 'Reject · V0',
      reason: 'Outside repository VISION.md. Reject at intake without codebase triage.',
    }
  }
  if (!input.hasRepro) {
    return {
      _tag: 'NeedsInfo',
      value,
      face: `Needs info · V${value}`,
      reason: input.missingInfoReason ?? 'Missing reproduction or environment details. Ask reporter before reading codebase.',
    }
  }
  return { _tag: 'ProceedToTriage', value }
}

/**
 * Level 3 (Stage 2): Full Issue evaluation into `Gate · V##` backed by W · C · E.
 */
export function evaluateIssueScore(input: IssueScoreInput): IssueScore {
  const visionFit: VisionFit = input.visionFit ?? 'Aligned'
  const value = worthToValue(input.worth, visionFit)

  const make = (gate: IssueGate, reason: string): IssueScore => ({
    gate,
    value,
    face: `${formatIssueGateLabel(gate)} · V${value}`,
    worth: input.worth,
    visionFit,
    confidence: input.confidence,
    ease: input.ease,
    reason,
  })

  if (visionFit === 'Misaligned' || input.worth === 0) {
    return make('Reject', 'Outside repository VISION.md.')
  }
  if (!input.hasRepro || input.confidence < 50) {
    return make('NeedsInfo', 'Missing reproduction, logs, or clear expected behavior.')
  }
  if (input.needsDesignSpec || input.confidence < 80 || input.ease <= 2 || visionFit === 'Reconsider') {
    return make('Spec', 'Open design, cross-repo ownership, or architectural coupling requires a human spec first.')
  }
  return make('Ready', 'Clear reproduction and bounded implementation scope.')
}

const ISSUE_BUCKET_ORDER: Record<IssueGate, number> = {
  Ready: 1,
  Spec: 2,
  NeedsInfo: 3,
  Reject: 4,
}

/**
 * Level 3: Ranks Issues by lane (`Ready` -> `Spec` -> `NeedsInfo` -> `Reject`),
 * sorting by `Value` descending, then `Ease` descending inside `Ready`.
 */
export function rankIssues<T extends { score: IssueScore }>(items: readonly T[]): T[] {
  return [...items].sort((left, right) => {
    const bucketDelta = ISSUE_BUCKET_ORDER[left.score.gate] - ISSUE_BUCKET_ORDER[right.score.gate]
    if (bucketDelta !== 0)
      return bucketDelta
    if (right.score.value !== left.score.value)
      return right.score.value - left.score.value
    return right.score.ease - left.score.ease
  })
}

const BOARD_KIND_ORDER: Record<BoardWorkItem['kind'], number> = {
  pr_review_repair: 1,
  pr_fast_merge: 2,
  issue_ready: 3,
  routine: 4,
}

/**
 * Level 4: Ranks mixed PR, Issue, and Routine work for scarce agent slots.
 * Finishing open PRs beats starting new Issues; Routines yield to active user work.
 */
export function rankBoardWork<T extends BoardWorkItem>(items: readonly T[]): T[] {
  return [...items].sort((left, right) => {
    const kindDelta = BOARD_KIND_ORDER[left.kind] - BOARD_KIND_ORDER[right.kind]
    if (kindDelta !== 0)
      return kindDelta
    if (right.value !== left.value)
      return right.value - left.value
    const leftEase = 'ease' in left ? left.ease : 0
    const rightEase = 'ease' in right ? right.ease : 0
    return rightEase - leftEase
  })
}

/** Maps a MergeRiskPolicy into PrEaseFloorOptions so `.pulld.yaml` stays the single source of truth. */
export function easeFloorOptionsFromPolicy(policy: MergeRiskPolicy, ignorePaths?: readonly string[]): PrEaseFloorOptions {
  return {
    ...(ignorePaths !== undefined ? { ignorePaths } : {}),
    sensitivePaths: policy.sensitivePaths,
    maximumProdFiles: policy.maximumChangedFiles,
    maximumProdLines: policy.maximumChangedLines,
  }
}
