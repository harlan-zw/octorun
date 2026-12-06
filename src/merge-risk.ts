/**
 * Dual-signal Merge Risk assessment.
 *
 * Combines a deterministic path/size floor with an agent blast-radius verdict.
 * The more dangerous verdict always wins, so `Contained` requires both to agree.
 */
export type MergeRisk
  = | { _tag: 'Contained' }
    | { _tag: 'Reviewable', reason: string }
    | { _tag: 'Sensitive', reason: string }

export interface MergeRiskFile {
  path: string
  status: string
  additions: number
  deletions: number
  previousPath?: string
}

export interface MergeRiskPolicy {
  maximumChangedFiles: number
  maximumChangedLines: number
  /** Any matching path forces `Sensitive`. Built-in instruction paths always apply on top. */
  sensitivePaths: readonly string[]
  /** When non-empty, any path outside this allowlist forces `Reviewable`. */
  containedPaths: readonly string[]
  /** When true, `Contained` requires at least one changed test file. */
  requireTestChange: boolean
}

export const DEFAULT_MERGE_RISK_POLICY: MergeRiskPolicy = {
  maximumChangedFiles: 12,
  maximumChangedLines: 300,
  sensitivePaths: ['**/migrations/**', '**/*.sql', '**/.env*', '**/auth/**', '**/security/**'],
  containedPaths: [],
  requireTestChange: false,
}

const TEST_PATH = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i
const INSTRUCTION_FILE_BASENAMES = new Set(['agents.md', 'claude.md', 'gemini.md', 'skill.md', 'glossary.md', 'copy.md', 'vision.md', '.pulld.yaml', '.pulld.yml'])
const PROTECTED_PREFIXES = ['.github/', '.claude/', '.claude-plugin/', '.codex/', '.codex-plugin/', '.agents/', '.pulld/', 'agent-context/']

function severity(risk: MergeRisk): number {
  return risk._tag === 'Contained' ? 0 : risk._tag === 'Reviewable' ? 1 : 2
}

/**
 * Matches `**` across directories, `*` within one segment, and literal characters.
 * Pulls in no external glob dependency so auto-merge routing remains auditable.
 */
export function matchesGlob(pattern: string, path: string): boolean {
  let expression = ''
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index]!
    if (character !== '*') {
      expression += character.replace(/[.+^${}()|[\]\\?]/, '\\$&')
      continue
    }
    if (pattern[index + 1] !== '*') {
      expression += '[^/]*'
      continue
    }
    if (pattern[index + 2] === '/') {
      expression += '(?:.*/)?'
      index += 2
      continue
    }
    expression += '.*'
    index += 1
  }
  return new RegExp(`^${expression}$`).test(path)
}

export function isInstructionPath(path: string): boolean {
  const normalized = path.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase()
  const base = normalized.split('/').at(-1) ?? normalized
  if (INSTRUCTION_FILE_BASENAMES.has(base))
    return true
  return PROTECTED_PREFIXES.some(prefix => normalized.startsWith(prefix) || normalized.includes(`/${prefix}`))
}

function touchedPaths(file: MergeRiskFile): string[] {
  return file.previousPath ? [file.path, file.previousPath] : [file.path]
}

/**
 * Deterministic merge risk floor computed solely from changed file metadata.
 * An agent cannot lower this floor.
 */
export function mergeRiskFloor(files: readonly MergeRiskFile[], policy: MergeRiskPolicy = DEFAULT_MERGE_RISK_POLICY): MergeRisk {
  if (files.length === 0)
    return { _tag: 'Reviewable', reason: 'The pull request changes no file.' }

  const touched = files.flatMap(touchedPaths)
  const instruction = touched.find(isInstructionPath)
  if (instruction !== undefined)
    return { _tag: 'Sensitive', reason: `\`${instruction}\` controls agent or repository workflow behavior.` }

  const sensitive = files.find(file => touchedPaths(file).some(path => policy.sensitivePaths.some(pattern => matchesGlob(pattern, path))))
  if (sensitive !== undefined)
    return { _tag: 'Sensitive', reason: `\`${sensitive.path}\` matches a sensitive path rule.` }

  const prodFiles = files.filter(file => !TEST_PATH.test(file.path))

  if (prodFiles.length > policy.maximumChangedFiles)
    return { _tag: 'Reviewable', reason: `The pull request changes ${prodFiles.length} production files, above the limit of ${policy.maximumChangedFiles}.` }

  const lines = prodFiles.reduce((total, file) => total + file.additions + file.deletions, 0)
  if (lines > policy.maximumChangedLines)
    return { _tag: 'Reviewable', reason: `The pull request changes ${lines} production lines, above the limit of ${policy.maximumChangedLines}.` }

  const moved = prodFiles.find(file => file.status === 'removed' || file.status === 'renamed')
  if (moved !== undefined)
    return { _tag: 'Reviewable', reason: `\`${moved.path}\` is ${moved.status}, so callers outside the diff may still reference it.` }

  if (policy.containedPaths.length > 0) {
    const outside = files.find(file => !policy.containedPaths.some(pattern => matchesGlob(pattern, file.path)))
    if (outside !== undefined)
      return { _tag: 'Reviewable', reason: `\`${outside.path}\` is outside the configured contained paths.` }
  }

  if (policy.requireTestChange && !files.some(file => TEST_PATH.test(file.path)))
    return { _tag: 'Reviewable', reason: 'No test file changed beside the implementation.' }

  return { _tag: 'Contained' }
}

/** Combines deterministic floor and agent blast-radius claim; the more dangerous answer always wins. */
export function combineMergeRisk(floor: MergeRisk, claim: MergeRisk): MergeRisk {
  return severity(claim) > severity(floor) ? claim : floor
}
