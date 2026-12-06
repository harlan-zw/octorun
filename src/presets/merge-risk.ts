import { isProtectedPath, matchesGlob } from '../profile.ts'

/** Deterministic Ease tier (`0` hardest / blocked .. `5` trivial). */
export type EaseTier = 0 | 1 | 2 | 3 | 4 | 5

export type MergeRisk
  = | { _tag: 'Contained' }
    | { _tag: 'Reviewable', reason: string }
    | { _tag: 'Sensitive', reason: string }

export interface MergeRiskPolicy {
  containedPaths: string[]
  maximumChangedFiles: number
  maximumChangedLines: number
  requireTestChange: boolean
  sensitivePaths: string[]
  ignorePaths?: readonly string[]
}

export interface PullRequestFile {
  path: string
  status: 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged'
  additions: number
  deletions: number
  previousFilename: string | null
}

export interface MergeRiskFloorOptions {
  /** Extra protected patterns in addition to Pulld's default protected paths. */
  extraProtectedPaths?: readonly string[]
  /** Extra ignore patterns in addition to `policy.ignorePaths`. */
  ignorePaths?: readonly string[]
  /** True when GitHub reports merge conflicts on the pull request head. */
  hasMergeConflicts?: boolean
  /** True when the diff includes binary files that cannot be line-audited. */
  hasBinaryFiles?: boolean
}

export interface MergeRiskFloorResult {
  risk: MergeRisk
  easeFloor: EaseTier
  hasProtectedPaths: boolean
  hasSensitivePaths: boolean
  prodFiles: number
  prodLines: number
  testFiles: number
  lockFiles: number
  isProseOnly: boolean
  reasons: string[]
}

const TEST_PATH = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i
const LOCKFILE_PATH = /(?:^|\/)(?:pnpm-lock\.ya?ml|package-lock\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|composer\.lock|Gemfile\.lock|poetry\.lock|uv\.lock)$/i
const PROSE_FILE_PATTERN = /(?:^|\/)(?:[^/]+\.(?:md|mdx|txt)|LICENSE[^/]*|CHANGELOG[^/]*)$/i
const NON_PROSE_TXT_PATTERN = /(?:^|\/)(?:requirements[^/]*\.txt|constraints[^/]*\.txt|CMakeLists\.txt)$/i

export function isTestFilePath(path: string): boolean {
  return TEST_PATH.test(path)
}

export function isLockfilePath(path: string): boolean {
  return LOCKFILE_PATH.test(path)
}

export function isPureTestFile(file: PullRequestFile): boolean {
  return isTestFilePath(file.path) && (file.previousFilename === null || isTestFilePath(file.previousFilename))
}

export function isPureLockfile(file: PullRequestFile): boolean {
  return isLockfilePath(file.path) && (file.previousFilename === null || isLockfilePath(file.previousFilename))
}

export function isProsePath(path: string, extraProtectedPaths: readonly string[] = []): boolean {
  if (isProtectedPath(path, extraProtectedPaths) || NON_PROSE_TXT_PATTERN.test(path))
    return false
  return PROSE_FILE_PATTERN.test(path)
}

function touchedPaths(file: PullRequestFile): string[] {
  return file.previousFilename === null ? [file.path] : [file.path, file.previousFilename]
}

function isIgnoredFile(
  file: PullRequestFile,
  patterns: readonly string[],
  isProtectedOrSensitive: (path: string) => boolean,
): boolean {
  if (patterns.length === 0)
    return false
  const paths = touchedPaths(file)
  if (paths.some(isProtectedOrSensitive))
    return false
  return paths.every(path => patterns.some(pattern => matchesGlob(path, pattern)))
}

/**
 * Deterministic Merge risk + Ease floor computed strictly from changed paths and counts.
 *
 * - Evaluates protected and sensitive paths across ALL raw touched paths (including `previousFilename`)
 *   BEFORE applying ignorePaths or excluding pure test files or lockfiles.
 * - Excludes ignored generated files (when neither protected nor sensitive), pure test files,
 *   and lockfiles from production file/line/move limits.
 * - Exempts pure prose-only pull requests from `requireTestChange`.
 */
export function evaluateMergeRiskFloor(
  files: readonly PullRequestFile[],
  policy: MergeRiskPolicy,
  options: MergeRiskFloorOptions = {},
): MergeRiskFloorResult {
  const reasons: string[] = []
  const extraProtected = options.extraProtectedPaths ?? []
  const ignorePatterns = [...(policy.ignorePaths ?? []), ...(options.ignorePaths ?? [])]
  if (files.length === 0) {
    const reason = 'The pull request changes no file.'
    return {
      risk: { _tag: 'Reviewable', reason },
      easeFloor: 3,
      hasProtectedPaths: false,
      hasSensitivePaths: false,
      prodFiles: 0,
      prodLines: 0,
      testFiles: 0,
      lockFiles: 0,
      isProseOnly: false,
      reasons: [reason],
    }
  }

  const touched = files.flatMap(touchedPaths)
  const protectedPath = touched.find(path => isProtectedPath(path, extraProtected))
  const hasProtectedPaths = protectedPath !== undefined

  const sensitivePath = touched.find(path => policy.sensitivePaths.some(pattern => matchesGlob(path, pattern)))
  const hasSensitivePaths = sensitivePath !== undefined

  const isProtectedOrSensitive = (path: string): boolean =>
    isProtectedPath(path, extraProtected) || policy.sensitivePaths.some(pattern => matchesGlob(path, pattern))

  const effectiveFiles = ignorePatterns.length > 0
    ? files.filter(file => !isIgnoredFile(file, ignorePatterns, isProtectedOrSensitive))
    : files
  const effectiveTouched = effectiveFiles.flatMap(touchedPaths)

  const testFileEntries = effectiveFiles.filter(isPureTestFile)
  const lockFileEntries = effectiveFiles.filter(isPureLockfile)
  const prodFileEntries = effectiveFiles.filter(file => !isPureTestFile(file) && !isPureLockfile(file))
  const prodLines = prodFileEntries.reduce((total, file) => total + file.additions + file.deletions, 0)
  const isProseOnly = effectiveTouched.length > 0 && effectiveTouched.every(path => isProsePath(path, extraProtected))

  const removedLockfile = lockFileEntries.find(file => file.status === 'removed')
  const testDeletions = testFileEntries.reduce((total, file) => total + file.deletions, 0)
  const removedAnyTest = testFileEntries.some(file => file.status === 'removed')
  const testDeletionRisk = removedAnyTest || (prodFileEntries.length === 0 && testDeletions > 20)
  const addedOrUpdatedTests = testFileEntries.filter(file => file.status !== 'removed' && file.additions > 0)

  let risk: MergeRisk = { _tag: 'Contained' }
  if (protectedPath !== undefined) {
    const reason = `\`${protectedPath}\` is a protected path.`
    risk = { _tag: 'Sensitive', reason }
    reasons.push(reason)
  }
  else if (sensitivePath !== undefined) {
    const reason = `\`${sensitivePath}\` is a sensitive path for this repository.`
    risk = { _tag: 'Sensitive', reason }
    reasons.push(reason)
  }
  else if (prodFileEntries.length > policy.maximumChangedFiles) {
    const reason = `The pull request changes ${prodFileEntries.length} files, above ${policy.maximumChangedFiles}.`
    risk = { _tag: 'Reviewable', reason }
    reasons.push(reason)
  }
  else if (prodLines > policy.maximumChangedLines) {
    const reason = `The pull request changes ${prodLines} lines, above ${policy.maximumChangedLines}.`
    risk = { _tag: 'Reviewable', reason }
    reasons.push(reason)
  }
  else {
    const moved = prodFileEntries.find(file => file.status === 'removed' || file.status === 'renamed')
    if (moved !== undefined) {
      const reason = `\`${moved.path}\` is ${moved.status}, so something outside the diff may still reference it.`
      risk = { _tag: 'Reviewable', reason }
      reasons.push(reason)
    }
    else if (removedLockfile !== undefined) {
      const reason = `\`${removedLockfile.path}\` is removed, so dependency resolution requires human review.`
      risk = { _tag: 'Reviewable', reason }
      reasons.push(reason)
    }
    else if (policy.containedPaths.length > 0) {
      const outsidePath = effectiveTouched.find(path => !policy.containedPaths.some(pattern => matchesGlob(path, pattern)))
      if (outsidePath !== undefined) {
        const reason = `\`${outsidePath}\` is outside the paths this repository lets auto-merge cover.`
        risk = { _tag: 'Reviewable', reason }
        reasons.push(reason)
      }
    }
    if (risk._tag === 'Contained' && testDeletionRisk) {
      const reason = 'Removing test coverage requires human review.'
      risk = { _tag: 'Reviewable', reason }
      reasons.push(reason)
    }
    if (risk._tag === 'Contained' && policy.requireTestChange && !isProseOnly && prodFileEntries.length > 0 && addedOrUpdatedTests.length === 0) {
      const reason = 'No test changed beside the change.'
      risk = { _tag: 'Reviewable', reason }
      reasons.push(reason)
    }
  }

  let easeFloor: EaseTier = 5
  if (prodFileEntries.length > 4 || prodLines > 150)
    easeFloor = Math.min(easeFloor, 4) as EaseTier
  if (risk._tag === 'Reviewable')
    easeFloor = Math.min(easeFloor, 3) as EaseTier
  if (prodFileEntries.length > policy.maximumChangedFiles * 2 || prodLines > policy.maximumChangedLines * 2)
    easeFloor = Math.min(easeFloor, 2) as EaseTier
  if (risk._tag === 'Sensitive' || hasProtectedPaths || hasSensitivePaths)
    easeFloor = Math.min(easeFloor, 2) as EaseTier
  if (options.hasBinaryFiles) {
    easeFloor = Math.min(easeFloor, 2) as EaseTier
    reasons.push('Binary file changes require manual review.')
  }
  if (options.hasMergeConflicts) {
    easeFloor = 0
    reasons.push('Pull request has merge conflicts.')
  }

  return {
    risk,
    easeFloor,
    hasProtectedPaths,
    hasSensitivePaths,
    prodFiles: prodFileEntries.length,
    prodLines,
    testFiles: testFileEntries.length,
    lockFiles: lockFileEntries.length,
    isProseOnly,
    reasons,
  }
}
