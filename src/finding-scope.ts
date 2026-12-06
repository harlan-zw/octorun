export type FindingScope = 'change' | 'existing' | 'unknown'

export interface ScopedFindingInput {
  path?: string
  line?: number
  side?: 'LEFT' | 'RIGHT'
}

export interface RevertTarget {
  targetPrNumber?: number
  targetSha?: string
}

const HUNK_HEADER_PATTERN = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const GITHUB_REVERT_TITLE_PATTERN = /^Revert\s+["'\u201C].+["'\u201D]/
const CONVENTIONAL_REVERT_TITLE_PATTERN = /^revert(?:\([^)\r\n]+\))?!?:\s*/i
const REVERTS_PR_REF_PATTERN = /\bReverts\s+(?:[\w.-]+\/[\w.-]+)?#(\d+)\b/i
const REVERTS_PR_URL_PATTERN = /\bReverts\s+https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)\b/i
const TITLE_PR_NUMBER_PATTERN = /\(#(\d+)\)|#(\d+)\b/
const REVERTS_COMMIT_SHA_PATTERN = /\bThis reverts commit\s+([0-9a-f]{7,40})\b/i

function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2)
    return raw
  const inner = raw.slice(1, -1)
  return inner.replace(/\\([\\"'tnr]|[0-7]{3})/g, (_match, seq: string) => {
    switch (seq) {
      case '\\':
        return '\\'
      case '"':
        return '"'
      case '\'':
        return '\''
      case 't':
        return '\t'
      case 'n':
        return '\n'
      case 'r':
        return '\r'
      default:
        return String.fromCharCode(Number.parseInt(seq, 8))
    }
  })
}

function normalizeRepoPath(rawPath: string): string {
  let normalized = rawPath.trim().replaceAll('\\', '/')
  while (normalized.startsWith('./'))
    normalized = normalized.slice(2)
  while (normalized.startsWith('/'))
    normalized = normalized.slice(1)
  return normalized
}

function parseTargetDiffPath(headerLine: string): string | null {
  const raw = headerLine.slice(4).trim()
  if (raw === '/dev/null' || raw === '"/dev/null"')
    return null
  const isQuoted = raw.startsWith('"') && raw.endsWith('"')
  let path = isQuoted ? unquoteGitPath(raw) : raw.replace(/\t.*$/, '')
  if (path.startsWith('b/'))
    path = path.slice(2)
  const normalized = normalizeRepoPath(path)
  return normalized.length > 0 ? normalized : null
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw)
    return undefined
  const parsed = Number.parseInt(raw, 10)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

/** Parses added head line numbers per normalized repo-relative file path from a unified git diff. */
export function parseAddedDiffLines(unifiedDiff: string): Map<string, Set<number>> {
  const addedByFile = new Map<string, Set<number>>()
  if (!unifiedDiff)
    return addedByFile

  const lines = unifiedDiff.replaceAll('\r\n', '\n').split('\n')
  let currentPath: string | null = null
  let inHunk = false
  let currentHeadLine = 0
  let oldRemaining = 0
  let newRemaining = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!

    if (line.startsWith('diff --git ')) {
      currentPath = null
      inHunk = false
      currentHeadLine = 0
      oldRemaining = 0
      newRemaining = 0
      continue
    }

    const hunkEnded = !inHunk || (oldRemaining <= 0 && newRemaining <= 0)
    const nextLine = lines[i + 1]
    if (line.startsWith('--- ') && (hunkEnded || nextLine?.startsWith('+++ '))) {
      inHunk = false
      oldRemaining = 0
      newRemaining = 0
      continue
    }

    if (line.startsWith('+++ ') && hunkEnded) {
      inHunk = false
      oldRemaining = 0
      newRemaining = 0
      currentPath = parseTargetDiffPath(line)
      if (currentPath !== null && !addedByFile.has(currentPath))
        addedByFile.set(currentPath, new Set<number>())
      continue
    }

    const hunkMatch = HUNK_HEADER_PATTERN.exec(line)
    if (hunkMatch) {
      const oldCount = hunkMatch[1] !== undefined ? Number.parseInt(hunkMatch[1], 10) : 1
      const newStart = Number.parseInt(hunkMatch[2]!, 10)
      const newCount = hunkMatch[3] !== undefined ? Number.parseInt(hunkMatch[3], 10) : 1
      inHunk = true
      currentHeadLine = newStart
      oldRemaining = oldCount
      newRemaining = newCount
      continue
    }

    if (!inHunk || currentPath === null)
      continue

    if (line.startsWith('\\'))
      continue

    if (line.startsWith('+')) {
      addedByFile.get(currentPath)?.add(currentHeadLine)
      currentHeadLine++
      if (newRemaining > 0)
        newRemaining--
      continue
    }

    if (line.startsWith('-')) {
      if (oldRemaining > 0)
        oldRemaining--
      continue
    }

    if (line.startsWith(' ') || (line === '' && (oldRemaining > 0 || newRemaining > 0))) {
      currentHeadLine++
      if (oldRemaining > 0)
        oldRemaining--
      if (newRemaining > 0)
        newRemaining--
    }
  }

  return addedByFile
}

/** Classifies whether a finding belongs to the current diff, existing untouched lines, or outside the diff. */
export function classifyFindingScope(
  finding: ScopedFindingInput,
  addedLines: ReadonlyMap<string, ReadonlySet<number>>,
): FindingScope {
  if (finding.side === 'LEFT')
    return 'change'
  if (!finding.path || finding.line === undefined || !Number.isSafeInteger(finding.line) || finding.line <= 0)
    return 'unknown'

  const normalizedPath = normalizeRepoPath(finding.path)
  if (!normalizedPath)
    return 'unknown'

  const fileLines = addedLines.get(normalizedPath)
    ?? (finding.path !== normalizedPath ? addedLines.get(finding.path) : undefined)
  if (fileLines === undefined)
    return 'unknown'

  return fileLines.has(finding.line) ? 'change' : 'existing'
}

/** Detects whether a pull request reverts an earlier PR or commit, returning the target reference if known. */
export function detectRevertTarget(title: string, body?: string): RevertTarget | null {
  const trimmedTitle = title.trim()
  const textBody = body ?? ''

  const isRevertTitle = GITHUB_REVERT_TITLE_PATTERN.test(trimmedTitle)
    || CONVENTIONAL_REVERT_TITLE_PATTERN.test(trimmedTitle)

  const bodyPrMatch = REVERTS_PR_REF_PATTERN.exec(textBody) ?? REVERTS_PR_URL_PATTERN.exec(textBody)
  const titlePrMatch = isRevertTitle ? TITLE_PR_NUMBER_PATTERN.exec(trimmedTitle) : null
  const targetPrNumber = parsePositiveInt(bodyPrMatch?.[1] ?? titlePrMatch?.[1] ?? titlePrMatch?.[2])

  const shaMatch = REVERTS_COMMIT_SHA_PATTERN.exec(textBody)
  const targetSha = shaMatch?.[1]?.toLowerCase()

  if (!isRevertTitle && targetPrNumber === undefined && targetSha === undefined)
    return null

  return {
    ...(targetPrNumber !== undefined ? { targetPrNumber } : {}),
    ...(targetSha !== undefined ? { targetSha } : {}),
  }
}
