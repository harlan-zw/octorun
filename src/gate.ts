import type { DirectionMode } from './direction.ts'
import type { MergeRiskPolicy } from './merge-risk.ts'
import type { RepoCheckConfig, RepoGateConfig } from './repo-config.ts'
import { isInstructionPath, matchesGlob } from './merge-risk.ts'

/** Compiled allowlisted specialized checks a repository may opt into via `.octorun.yaml`. */
export type SpecializedCheckId = 'bundle-cpu' | 'visual-ui' | 'd1-queries'

/** Every compiled PR check id the Gate planner can schedule. */
export type PlannedCheckId = 'direction' | 'sanity' | 'adversarial' | SpecializedCheckId

export type CheckExecutionMode = 'shadow' | 'live'

export interface PlannedCheck {
  id: PlannedCheckId
  stage: 1 | 2
  mode: CheckExecutionMode
  reason: string
  /** Optional safe metric focus for compiled checks such as `bundle-cpu`. */
  metrics?: string[]
  /** Files matched by this check's path filter, or all changed files when unfiltered. */
  matchedPaths: string[]
}

export interface ReviewPlan {
  headSha: string
  skipAll: boolean
  skipReason: string | null
  runDirection: boolean
  directionMode: DirectionMode
  stage1: PlannedCheck[]
  stage2: PlannedCheck[]
  /**
   * Decouples SurfaceOutcome (`clean` / `READY`) from Auto merge proof.
   * True only when `adversarial` is scheduled in Live mode, or the PR is a
   * deterministic trivial prose-only change with zero protected paths.
   */
  mergeProofEligible: boolean
}

export interface GateFileInput {
  path: string
  previousPath?: string
  status: string
  additions: number
  deletions: number
}

export interface GatePlanInput {
  headSha: string
  title: string
  files: readonly GateFileInput[]
  gate: RepoGateConfig
  checks: readonly RepoCheckConfig[]
  mergeRiskPolicy: MergeRiskPolicy
  /** Whether the repository has VISION.md or AGENTS.md at its trusted base. */
  hasProjectValues?: boolean
}

export interface CompiledCheckDefinition {
  id: SpecializedCheckId
  title: string
  defaultMetrics: readonly string[]
  allowedMetrics: readonly string[]
  /** Read-only focus rubric injected only when this compiled check is selected. */
  focusPrompt: (metrics: readonly string[]) => string
}

/**
 * Compiled allowlist of repo-specialized review checks.
 *
 * `.octorun.yaml` selects and parameterizes entries from this table only; it
 * never injects arbitrary shell commands or raw executable code.
 */
export const COMPILED_SPECIALIZED_CHECKS: Record<SpecializedCheckId, CompiledCheckDefinition> = {
  'bundle-cpu': {
    id: 'bundle-cpu',
    title: 'Bundle size & CPU time',
    defaultMetrics: ['bundle-size', 'cpu-time'],
    allowedMetrics: ['bundle-size', 'cpu-time', 'allocations', 'tree-shaking', 'wasm-boundary'],
    focusPrompt: metrics => `You are running the specialized bundle-cpu review (${metrics.join(', ')}).
Focus exclusively on measurable bundle-size growth, hot-loop CPU time, unnecessary allocations, regex backtracking, non-tree-shakeable imports, extra runtime dependencies, and JS/WASM boundary overhead.
Report evidence-backed findings whenever the change grows bundle size or slows hot execution without necessity, and propose a leaner implementation in body/suggestion.
Ignore unrelated style nits.`,
  },
  'visual-ui': {
    id: 'visual-ui',
    title: 'Visual UI & copy',
    defaultMetrics: ['layout', 'accessibility', 'copy'],
    allowedMetrics: ['layout', 'accessibility', 'copy', 'responsive'],
    focusPrompt: metrics => `You are running the specialized visual-ui review (${metrics.join(', ')}).
Focus on UI layout regressions, overflow/clipping, broken responsive states, accessibility semantics, and drift from repository design/copy rules.
Ignore server or build plumbing outside UI impact.`,
  },
  'd1-queries': {
    id: 'd1-queries',
    title: 'D1 / SQLite query cost',
    defaultMetrics: ['rows-read', 'indexes', 'n-plus-one'],
    allowedMetrics: ['rows-read', 'indexes', 'n-plus-one', 'transactions'],
    focusPrompt: metrics => `You are running the specialized d1-queries review (${metrics.join(', ')}).
Focus on full-table scans, missing indexes, N+1 query loops inside request handlers, unbounded SELECT queries, and non-atomic multi-step writes.
Propose an indexed or bounded query alternative for every credible finding.`,
  },
}

export const SPECIALIZED_CHECK_IDS = Object.keys(COMPILED_SPECIALIZED_CHECKS) as SpecializedCheckId[]

const PROSE_FILE_PATTERN = /(?:^|\/)(?:[^/]+\.(?:md|mdx|txt|rst)|LICENSE[^/]*|CHANGELOG[^/]*)$/i
const PROSE_DIRECTORY_PATTERN = /^docs\//
const REPOSITORY_POLICY_PATTERN = /^(?:docs\/)?CODEOWNERS$|(?:^|\/)\.gitattributes$|^\.gitmodules$/
const CONFIG_OR_SCHEMA_PATTERN = /(?:^|\/)(?:package\.json|tsconfig[^/]*\.json|wrangler\.[^/]+|schema\.[^/]+|\.octorun\.ya?ml)$|migrations?\//i
const FEAT_TITLE_PATTERN = /^(?:feat|refactor)(?:\([^)]+\))?!?:/i

export function isProtectedGatePath(path: string): boolean {
  return isInstructionPath(path) || REPOSITORY_POLICY_PATTERN.test(path)
}

export function isProseGatePath(path: string): boolean {
  if (isProtectedGatePath(path))
    return false
  return PROSE_FILE_PATTERN.test(path) || PROSE_DIRECTORY_PATTERN.test(path)
}

function touchedPaths(file: GateFileInput): string[] {
  return file.previousPath ? [file.path, file.previousPath] : [file.path]
}

function matchesAnyGlob(path: string, globs: readonly string[]): boolean {
  return globs.length === 0 || globs.some(pattern => matchesGlob(pattern, path))
}

/**
 * Stage 0 pure Gate planner ($0, deterministic).
 *
 * Inspects changed files, diff size, title, and trusted `.octorun.yaml` gate/check
 * configuration to build an ordered 2-stage `ReviewPlan`.
 */
export function planPullRequestReview(input: GatePlanInput): ReviewPlan {
  const { headSha, title, files, gate, checks, mergeRiskPolicy } = input
  const allPaths = files.flatMap(touchedPaths)
  const totalLines = files.reduce((sum, file) => sum + file.additions + file.deletions, 0)
  const hasProtected = allPaths.some(isProtectedGatePath)
  const hasSensitive = files.some(file => mergeRiskPolicy.sensitivePaths.some(pattern => matchesGlob(pattern, file.path)))
  const proseOnly = files.length > 0 && allPaths.every(isProseGatePath)

  // Evaluate compiled repo-specialized checks from trusted `.octorun.yaml`.
  const specializedStage2: PlannedCheck[] = []
  for (const check of checks) {
    const matched = files.filter(file => touchedPaths(file).some(path => matchesAnyGlob(path, check.paths))).map(file => file.path)
    if (matched.length === 0 && !check.always)
      continue
    const definition = COMPILED_SPECIALIZED_CHECKS[check.id]
    const metrics = check.metrics.length > 0 ? check.metrics : [...definition.defaultMetrics]
    specializedStage2.push({
      id: check.id,
      stage: 2,
      mode: check.mode,
      reason: matched.length > 0
        ? `rule: ${matched.length} changed file${matched.length === 1 ? '' : 's'} matched ${check.id} paths.`
        : `rule: ${check.id} is configured always-on.`,
      metrics,
      matchedPaths: matched.length > 0 ? matched : files.map(file => file.path),
    })
  }

  // Deterministic prose-only skip when enabled and no specialized check applies.
  if (gate.skipProseOnly && proseOnly && specializedStage2.length === 0) {
    return {
      headSha,
      skipAll: true,
      skipReason: 'rule: prose-only change with zero protected paths.',
      runDirection: false,
      directionMode: gate.directionMode,
      stage1: [],
      stage2: [],
      mergeProofEligible: true,
    }
  }

  // Stage 1: Direction check (only when enabled AND the diff warrants a direction check).
  const stage1: PlannedCheck[] = []
  const hasNewFiles = files.some(file => file.status === 'added')
  const hasConfigOrSchema = allPaths.some(path => CONFIG_OR_SCHEMA_PATTERN.test(path))
  const isFeatureTitle = FEAT_TITLE_PATTERN.test(title.trim())
  const warrantsDirection = gate.directionAlways
    || isFeatureTitle
    || hasNewFiles
    || hasConfigOrSchema
    || totalLines >= gate.directionMinLines

  if (gate.directionMode !== 'off' && warrantsDirection && input.hasProjectValues !== false) {
    const reason = gate.directionAlways
      ? 'rule: direction check is always enabled for this repository.'
      : isFeatureTitle
        ? 'rule: feature or refactor title triggers Direction check.'
        : hasNewFiles
          ? 'rule: pull request adds new files.'
          : hasConfigOrSchema
            ? 'rule: pull request modifies configuration or schema.'
            : `rule: pull request changes ${totalLines} lines (threshold ${gate.directionMinLines}).`
    stage1.push({
      id: 'direction',
      stage: 1,
      mode: gate.directionMode,
      reason,
      matchedPaths: files.map(file => file.path),
    })
  }

  // Stage 2: Core review tier (`sanity` for tiny low-risk diffs, `adversarial` otherwise).
  const isSmallLowRisk = gate.sanityMaxFiles > 0
    && gate.sanityMaxLines > 0
    && files.length > 0
    && files.length <= gate.sanityMaxFiles
    && totalLines <= gate.sanityMaxLines
    && !hasProtected
    && !hasSensitive
    && !hasConfigOrSchema
    && !files.some(file => file.status === 'removed' || file.status === 'renamed')

  const coreCheck: PlannedCheck = isSmallLowRisk
    ? {
        id: 'sanity',
        stage: 2,
        mode: 'live',
        reason: `rule: small isolated change (${files.length} file${files.length === 1 ? '' : 's'}, ${totalLines} lines) with no protected or sensitive paths.`,
        matchedPaths: files.map(file => file.path),
      }
    : {
        id: 'adversarial',
        stage: 2,
        mode: 'live',
        reason: hasProtected
          ? 'rule: changes a protected instruction or policy path.'
          : hasSensitive
            ? 'rule: changes a sensitive path.'
            : `rule: standard adversarial review (${files.length} files, ${totalLines} lines).`,
        matchedPaths: files.map(file => file.path),
      }

  const stage2: PlannedCheck[] = [coreCheck, ...specializedStage2]

  return {
    headSha,
    skipAll: false,
    skipReason: null,
    runDirection: stage1.some(check => check.id === 'direction'),
    directionMode: gate.directionMode,
    stage1,
    stage2,
    mergeProofEligible: coreCheck.id === 'adversarial',
  }
}

export const SANITY_ROLE_PROMPT = `You are running a lightweight sanity review on a small isolated pull request.
Check only for obvious correctness bugs, broken imports/types, unhandled edge cases, or unintended behaviour regressions in the changed lines.
Do not flag style nits or speculative architecture concerns.`
