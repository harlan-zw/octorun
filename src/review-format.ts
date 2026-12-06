import type {
  ReviewCommentItem,
  ReviewFindingProposal,
  ReviewScopeFit,
  ReviewVisionFit,
  ReviewWorthTier,
} from './protocol.ts'
import { createHash } from 'node:crypto'
import { formatActionCheckbox } from './interactive-controls.ts'
import {
  hasAdvisoryFindingRisk,
  isBlockingFinding,
  sanitizeConfidence,
  sortReviewFindings,
  worthToValue,
} from './presets/scoring.ts'

export type StatusDot = 'work' | 'ready' | 'act' | 'done'

const STATUS_DOTS: Record<StatusDot, string> = {
  work: '⚪',
  ready: '🟢',
  act: '🟠',
  done: '🟣',
}

/** Non-blocking findings below this confidence (or with `low` severity) are counted only, never listed or threaded. */
export const FOLLOW_UP_CONFIDENCE_FLOOR = 60

/** True when a non-blocking finding should be listed in the overview and eligible for an inline thread. */
export function isListedFollowUpFinding(finding: Pick<ReviewFindingProposal, 'severity' | 'confidence'>): boolean {
  if (isBlockingFinding(finding))
    return false
  return finding.severity !== 'low' && sanitizeConfidence(finding.confidence) >= FOLLOW_UP_CONFIDENCE_FLOOR
}

/** Maximum comment body size GitHub accepts, in characters. */
export const GITHUB_BODY_LIMIT = 65_536

const MAX_LINE_CHARS = 240
const MARKER_FRAGMENT_PATTERN = /<!--|-->|🤖/g
const OPTIONAL_FOLLOW_UP_PREFIX = /^(?:(?:optional follow-up[.:]|as an optional follow-up,)\s*)+/i
const REPOSITORY_PATTERN = /^[\w.-]+\/[\w.-]+$/
const SHA_PATTERN = /^[a-f\d]{6,64}$/i
const FINDING_MARKER_REGEX = /<!--\s*pulld:finding:([a-f\d]{64})\s*-->/gi
const DISMISSED_MARKER_REGEX = /<!--\s*pulld:dismissed:([a-f\d]{64})\s*-->/gi
const REVIEWED_SHA_MARKER_REGEX = /<!--\s*pulld:reviewed-sha:([0-9a-f]{7,40})\s*-->/i
const ACTION_FINGERPRINT_LINE_REGEX = /<!--\s*pulld:action:(?:fix|file-issue|dismiss):([\w.-]{1,128})\s*-->/i
const ACTION_MARKER_ANY_REGEX = /<!--\s*pulld:action:/i
const INDENTED_CHECKBOX_PREFIX_REGEX = /^\s*[-*]\s+\[[ x]\]\s/i
const FOLLOW_UP_HEAD_REGEX = /^-\s+`(?:critical|high|medium|low)\s*·\s*\d+%`\s+(\S.*)$/
const FOLLOW_UP_LOCATION_SUFFIX_REGEX = /\s+·\s+(\[`[^`]+`\]\(https:\/\/github\.com\/[^)]+\)|`[^`]+`\s+\(base\))$/
const BLOCKING_HEAD_REGEX = /^\d+\.\s+\*\*([^*]+)\*\*\s+`(?:critical|high|medium|low)\s*·\s*\d+%`/
const BLOCKING_LOCATION_PREFIX_REGEX = /^(\[`[^`]+`\]\(https:\/\/github\.com\/[^)]+\)|`[^`]+`\s+\(base\))(?:\s+·\s+(\S.*))?$/
const STATUS_HEADLINE_REGEX = /^[⚪🟢🟠🟣]\s+\*\*/u
const LEADING_PULLD_MARKER_REGEX = /^<!--\s*pulld:[^>]+-->$/
const RESOLVED_HEADER_LINE_REGEX = /^🟢\s+\*\*Fixed in\b/u
const FINDING_STATUS_LINE_REGEX = /^[🟠⚪]\s+\*\*([^*]+)\*\*(.*)$/u
const BLOCKS_MERGE_SUFFIX_REGEX = /\s*·\s*blocks merge\b/gi

const SECTION_OVERHEAD = 400
const FIT_NOTES_RESERVE = 200
const BODY_SAFETY_MARGIN = 64

export type ReviewFindingScope = 'change' | 'existing' | 'unknown'

const FOLLOW_UP_GROUPS: readonly ReviewFindingScope[] = ['change', 'existing', 'unknown']

export interface ReviewFooterOptions {
  backend?: string
  model?: string
  runUrl?: string
  policyUrl?: string
  disclosure?: string
  commitLinkText?: string
  includeMergeNote?: boolean
  commands?: readonly string[]
}

export type IssueTriageOutcome = 'ready' | 'needs_info' | 'needs_spec' | 'duplicate'

export interface IssueTriageCommentInput {
  outcome: IssueTriageOutcome
  duplicateOf?: number
  worth?: number
  ease?: number
  summary?: string
  questions?: readonly string[]
  plan?: string
  showImplementCheckbox?: boolean
  runUrl?: string
  policyUrl?: string
  disclosure?: string
}

export interface ReviewRiskFlag {
  kind: 'delicate' | 'review'
  label: string
  reason?: string
}

export interface ReviewScoreBreakdown {
  worth?: ReviewWorthTier
  value?: number
  visionFit?: ReviewVisionFit
  scopeFit?: ReviewScopeFit
  easeFloor?: number
  risk?: 'Contained' | 'Reviewable' | 'Sensitive'
  riskReasons?: readonly string[]
  preset?: string
  model?: string
  backend?: string
  runUrl?: string
}

export interface CanonicalReviewInput {
  repository?: string
  headSha?: string
  baseRef?: string
  prNumber: number
  findings: readonly ReviewFindingProposal[]
  worth?: ReviewWorthTier
  visionFit?: ReviewVisionFit
  scopeFit?: ReviewScopeFit
  riskFlag?: ReviewRiskFlag
  scoreBreakdown?: ReviewScoreBreakdown
  autoMergeEnabled?: boolean
  summaryNote?: string
  backend?: string
  model?: string
  runUrl?: string
  policyUrl?: string
  disclosure?: string
  previousFixedSummaries?: readonly string[]
  showControls?: boolean
  dismissedFingerprints?: ReadonlySet<string>
}

export interface LegacyReviewInput {
  repository?: string
  headSha?: string
  prNumber: number
  event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'
  body: string
  comments?: readonly ReviewCommentItem[]
  backend?: string
  model?: string
  runUrl?: string
  policyUrl?: string
  disclosure?: string
}

export interface InlineFindingRenderOptions {
  headSha?: string
  disclosure?: string
}

function cleanLine(value: string): string {
  return value
    .replaceAll(MARKER_FRAGMENT_PATTERN, ' ')
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .replaceAll(/[\r\n]/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_LINE_CHARS)
}

function cleanText(value: string): string {
  return value
    .replaceAll(MARKER_FRAGMENT_PATTERN, ' ')
    .replaceAll('\r\n', '\n')
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .trim()
}

export function cleanFindingSummary(value: string): string {
  return cleanLine(value)
    .replace(OPTIONAL_FOLLOW_UP_PREFIX, '')
    .replace(/\.+$/, '')
    .trim()
}

function cleanFindingAction(value: string): string {
  return cleanText(value)
    .replace(OPTIONAL_FOLLOW_UP_PREFIX, '')
    .replaceAll(/\s+/g, ' ')
    .trim()
}

/** Escapes Markdown block openers so continuation lines stay inside their list item. */
function escapeBlockStart(text: string): string {
  return text
    .replace(/^(\d{1,9})([.)]\s)/, '$1\\$2')
    .replace(/^(?:#{1,6}(?:\s|$)|>|[-+*]\s|`{3}|~{3}|<[a-z/!?])/i, '\\$&')
}

function unescapeBlockStart(text: string): string {
  return text
    .replace(/^(\d{1,9})\\([.)]\s)/, '$1$2')
    .replace(/^\\(#{1,6}(?:\s|$)|>|[-+*]\s|`{3}|~{3}|<[a-z/!?])/i, '$1')
}

function validRepository(repository: string | undefined): repository is string {
  return repository !== undefined && REPOSITORY_PATTERN.test(repository)
}

function validSha(sha: string | undefined): sha is string {
  return sha !== undefined && SHA_PATTERN.test(sha)
}

/** First visible line of every canonical comment and inline thread. */
export function statusLine(dot: StatusDot, outcome: string, detail?: string): string {
  return `${STATUS_DOTS[dot]} **${outcome}**${detail === undefined || detail === '' ? '' : ` · ${detail}`}`
}

/** `1 issue`, `2 issues`. */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}

/** Short commit SHA in a code span, linked when repository and SHA are valid. */
export function commitLink(repository: string | undefined, sha: string | undefined): string {
  if (!sha || !sha.trim())
    return ''
  const trimmed = sha.trim()
  const short = `\`${trimmed.slice(0, 7).replaceAll('`', '')}\``
  return validRepository(repository) && validSha(trimmed)
    ? `[${short}](https://github.com/${repository}/commit/${trimmed})`
    : short
}

/** Links a finding to its reviewed file and optional line on `headSha`. */
export function findingLocation(
  repository: string | undefined,
  headSha: string | undefined,
  path: string | undefined,
  line?: number | null,
  side?: 'LEFT' | 'RIGHT',
): string {
  if (!path || !validRepository(repository) || !validSha(headSha))
    return ''
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(path) || path.startsWith('/') || path.includes('\\'))
    return ''
  const segments = path.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..'))
    return ''
  const encodedPath = segments
    .map(segment => encodeURIComponent(segment).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`))
    .join('/')
  const hasLine = line !== undefined && line !== null && Number.isSafeInteger(line) && line > 0
  const basename = segments.at(-1)!.replaceAll('`', '')
  // LEFT lines belong to the base commit, not headSha, so avoid pointing to a mismatched head line.
  if (side === 'LEFT')
    return hasLine ? `\`${basename}:${line}\` (base)` : `\`${basename}\` (base)`
  const label = `${basename}${hasLine ? `:${line}` : ''}`
  return `[\`${label}\`](https://github.com/${repository}/blob/${headSha}/${encodedPath}${hasLine ? `#L${line}` : ''})`
}

/** Extracts numbered blocking finding summaries from a prior canonical overview comment. */
export function extractBlockingSummaries(overviewBody: string): string[] {
  const summaries: string[] = []
  for (const line of overviewBody.replaceAll('\r\n', '\n').split('\n')) {
    const match = /^\d+\.\s+\*\*([^*]+)\*\*\s+`(?:critical|high|medium|low)\s*·\s*\d+%`/.exec(line)
    if (match?.[1]) {
      const cleaned = match[1].trim()
      if (cleaned.length > 0 && !summaries.includes(cleaned))
        summaries.push(cleaned)
    }
  }
  return summaries
}

/** Stable 64-char sha256 fingerprint across line-number shifts. */
export function findingFingerprint(finding: Pick<ReviewFindingProposal, 'path' | 'summary'>): string {
  const normalizedPath = (finding.path ?? '').trim()
  const normalizedSummary = finding.summary.toLowerCase().trim()
  return createHash('sha256')
    .update(JSON.stringify([normalizedPath, normalizedSummary]), 'utf8')
    .digest('hex')
}

export function formatOverviewMarker(prNumber: number): string {
  return `<!-- pulld:overview:pr-${prNumber} -->`
}

export function formatFindingMarker(fingerprint: string): string {
  return `<!-- pulld:finding:${fingerprint.toLowerCase()} -->`
}

export function formatReviewedShaMarker(headSha: string): string {
  return `<!-- pulld:reviewed-sha:${headSha} -->`
}

export function formatTriageMarker(issueNumber: number): string {
  return `<!-- pulld:triage:issue-${issueNumber} -->`
}

export function formatDismissedMarker(fingerprint: string): string {
  return `<!-- pulld:dismissed:${fingerprint.toLowerCase()} -->`
}

/** Extracts all dismissed finding fingerprints embedded across comment bodies. */
export function extractDismissedFingerprints(bodies: readonly string[]): Set<string> {
  const dismissed = new Set<string>()
  for (const body of bodies) {
    DISMISSED_MARKER_REGEX.lastIndex = 0
    let match = DISMISSED_MARKER_REGEX.exec(body)
    while (match !== null) {
      if (match[1])
        dismissed.add(match[1].toLowerCase())
      match = DISMISSED_MARKER_REGEX.exec(body)
    }
  }
  return dismissed
}

/** Reads the summary, optional location, and optional detail for a finding referenced by an action checkbox fingerprint. */
export function extractFindingSummaryByFingerprint(
  overviewBody: string,
  fingerprint: string,
): { summary: string, location?: string, fix?: string } | null {
  const targetFp = fingerprint.trim().toLowerCase()
  if (!targetFp || !/^[\w.-]{1,128}$/.test(targetFp))
    return null

  const lines = overviewBody.replaceAll('\r\n', '\n').split('\n')
  let inFence = false
  let markerIdx = -1
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      continue
    }
    if (inFence)
      continue
    const match = ACTION_FINGERPRINT_LINE_REGEX.exec(lines[i]!)
    if (match?.[1]?.toLowerCase() === targetFp) {
      markerIdx = i
      break
    }
  }
  if (markerIdx === -1)
    return null

  let detailLine: string | undefined
  for (let i = markerIdx - 1; i >= 0; i--) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (trimmed === '')
      return null
    if (INDENTED_CHECKBOX_PREFIX_REGEX.test(line) && ACTION_MARKER_ANY_REGEX.test(line))
      continue

    const followUpMatch = FOLLOW_UP_HEAD_REGEX.exec(line)
    if (followUpMatch?.[1]) {
      const rawHead = followUpMatch[1].trim()
      const locMatch = FOLLOW_UP_LOCATION_SUFFIX_REGEX.exec(rawHead)
      const location = locMatch?.[1]
      const summary = (location ? rawHead.slice(0, locMatch.index) : rawHead).trim()
      if (!summary)
        return null
      const cleanedDetail = detailLine ? unescapeBlockStart(detailLine).replace(/^Fix:\s*/i, '').trim() : ''
      return {
        summary,
        ...(location ? { location } : {}),
        ...(cleanedDetail ? { fix: cleanedDetail } : {}),
      }
    }

    const blockingMatch = BLOCKING_HEAD_REGEX.exec(line)
    if (blockingMatch?.[1]) {
      const summary = blockingMatch[1].trim()
      if (!summary)
        return null
      let location: string | undefined
      let fix: string | undefined
      if (detailLine) {
        const unescaped = unescapeBlockStart(detailLine)
        const locPrefix = BLOCKING_LOCATION_PREFIX_REGEX.exec(unescaped)
        if (locPrefix?.[1]) {
          location = locPrefix[1]
          const rest = (locPrefix[2] ?? '').replace(/^Fix:\s*/i, '').trim()
          if (rest)
            fix = rest
        }
        else {
          const cleaned = unescaped.replace(/^Fix:\s*/i, '').trim()
          if (cleaned)
            fix = cleaned
        }
      }
      return {
        summary,
        ...(location ? { location } : {}),
        ...(fix ? { fix } : {}),
      }
    }

    if (/^\s+/.test(line)) {
      if (detailLine === undefined)
        detailLine = trimmed
      continue
    }

    return null
  }
  return null
}

/** Extracts the reviewed commit SHA embedded in a canonical overview or thread comment. */
export function extractReviewedSha(overviewBody: string): string | undefined {
  const match = REVIEWED_SHA_MARKER_REGEX.exec(overviewBody)
  return match?.[1]?.toLowerCase()
}

/** Reads the first visible canonical status line as plain concise text. */
export function extractStatusHeadline(overviewBody: string): string | undefined {
  let inFence = false
  for (const rawLine of overviewBody.replaceAll('\r\n', '\n').split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      continue
    }
    if (inFence || !STATUS_HEADLINE_REGEX.test(trimmed))
      continue
    const plain = cleanLine(
      trimmed
        .replace(/^[⚪🟢🟠🟣]\s+/u, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replaceAll('**', '')
        .replaceAll('`', '')
        .replaceAll('~~', ''),
    )
    return plain.length > 0 ? plain : undefined
  }
  return undefined
}

/** Extracts all finding fingerprints embedded in a comment body. */
export function extractFindingFingerprints(body: string): string[] {
  const out: string[] = []
  FINDING_MARKER_REGEX.lastIndex = 0
  let match = FINDING_MARKER_REGEX.exec(body)
  while (match !== null) {
    if (match[1])
      out.push(match[1].toLowerCase())
    match = FINDING_MARKER_REGEX.exec(body)
  }
  return out
}

function cleanDisclosureText(disclosure: string | undefined): string {
  if (!disclosure)
    return ''
  let text = disclosure.trim()
  text = text.replace(/^<sub\b[^>]*>([\s\S]*?)<\/sub>$/i, '$1').trim()
  text = text.replace(/^>\s*/gm, '').trim()
  if ((text.startsWith('_') && text.endsWith('_') && text.length > 2)
    || (text.startsWith('*') && text.endsWith('*') && !text.startsWith('**') && text.length > 2)) {
    text = text.slice(1, -1).trim()
  }
  return cleanLine(text)
}

function sanitizeHttpsUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl)
    return null
  const trimmed = rawUrl.trim()
  // eslint-disable-next-line no-control-regex
  if (!trimmed.startsWith('https://') || /[\u0000-\u001F\u007F\s()[\]<>]/.test(trimmed))
    return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    return null
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.length === 0 || parsed.username.length > 0 || parsed.password.length > 0)
    return null
  return trimmed
}

/** Single subtle `<sub>` footer line at the bottom of a review comment or card. */
export function formatReviewFooter(options: ReviewFooterOptions = {}): string {
  const base = cleanDisclosureText(options.disclosure) || 'pulld automated review'
  const parts: string[] = [base]
  const backend = options.backend ? cleanLine(options.backend).replaceAll('`', '') : ''
  const model = options.model ? cleanLine(options.model).replaceAll('`', '') : ''
  if (backend)
    parts.push(`\`${backend}\``)
  if (model)
    parts.push(`\`${model}\``)
  const safeRunUrl = sanitizeHttpsUrl(options.runUrl)
  if (safeRunUrl)
    parts.push(`[run logs](${safeRunUrl})`)
  const safePolicyUrl = sanitizeHttpsUrl(options.policyUrl)
  if (safePolicyUrl)
    parts.push(`[AI policy](${safePolicyUrl})`)
  if (options.commitLinkText && options.commitLinkText.trim().length > 0)
    parts.push(options.commitLinkText.trim())
  if (options.commands && options.commands.length > 0) {
    for (const rawCommand of options.commands) {
      const cleaned = cleanLine(rawCommand).replaceAll('`', '')
      if (cleaned.length > 0)
        parts.push(`\`${cleaned}\``)
    }
  }
  if (options.includeMergeNote !== false)
    parts.push('a person merges')
  return `<sub>${parts.join(' · ')}</sub>`
}

function followUpScope(finding: ReviewFindingProposal): ReviewFindingScope {
  return finding.scope ?? 'unknown'
}

function followUpGroupLabel(group: ReviewFindingScope, baseRef?: string): string {
  switch (group) {
    case 'change':
      return '**In this change.**'
    case 'existing': {
      const cleanRef = baseRef ? cleanLine(baseRef).replaceAll('`', '') : ''
      return cleanRef ? `**Already in \`${cleanRef}\`.**` : '**Already in the base branch.**'
    }
    case 'unknown':
      return '**Not matched to the diff.**'
  }
}

function lineSize(lines: readonly string[]): number {
  return lines.join('\n').length + 1
}

function formatFindingBadge(finding: Pick<ReviewFindingProposal, 'severity' | 'confidence'>): string {
  return `\`${finding.severity} · ${sanitizeConfidence(finding.confidence)}%\``
}

function sortFindings(findings: readonly ReviewFindingProposal[]): ReviewFindingProposal[] {
  return sortReviewFindings(
    findings.map(finding => ({
      finding,
      severity: finding.severity,
      confidence: finding.confidence,
      path: finding.path ?? '',
      line: finding.line ?? 0,
    })),
  ).map(entry => entry.finding)
}

function joinDetail(...parts: readonly (string | undefined)[]): string | undefined {
  const filtered = parts.filter((part): part is string => part !== undefined && part.length > 0)
  return filtered.length > 0 ? filtered.join(' · ') : undefined
}

function formatBlockingRow(
  repository: string | undefined,
  headSha: string | undefined,
  finding: ReviewFindingProposal,
  index: number,
): string[] {
  const title = cleanFindingSummary(finding.summary)
  const badge = ` ${formatFindingBadge(finding)}`
  const location = findingLocation(repository, headSha, finding.path, finding.line, finding.side)
  const fixText = finding.fix ? cleanFindingAction(finding.fix) : ''
  const detailText = fixText ? `Fix: ${fixText}` : cleanLine(finding.proof)
  const detail = location && detailText
    ? `${location} · ${detailText}`
    : location || detailText
  if (!detail)
    return [`${index + 1}. **${title}**${badge}`]
  return [
    `${index + 1}. **${title}**${badge}  `,
    `   ${escapeBlockStart(detail)}`,
  ]
}

interface FollowUpEntry {
  finding: ReviewFindingProposal
  head: string
  detail: string
  controls: readonly string[]
  showDetail: boolean
}

function formatFollowUpEntryLines(entry: FollowUpEntry): string[] {
  return [
    entry.head,
    ...(entry.showDetail && entry.detail !== '' ? [`  ${escapeBlockStart(entry.detail)}`] : []),
    ...entry.controls,
  ]
}

function buildFollowUpSection(
  repository: string | undefined,
  headSha: string | undefined,
  listed: readonly ReviewFindingProposal[],
  hiddenCount: number,
  baseRef: string | undefined,
  budget: number,
  showControls: boolean,
): string[] {
  const ordered = FOLLOW_UP_GROUPS.flatMap(group => listed.filter(f => followUpScope(f) === group))
  let room = budget - SECTION_OVERHEAD - FIT_NOTES_RESERVE
  const fitted: FollowUpEntry[] = []

  for (const finding of ordered) {
    const location = findingLocation(repository, headSha, finding.path, finding.line, finding.side)
    const head = `- ${formatFindingBadge(finding)} ${cleanFindingSummary(finding.summary)}${location ? ` · ${location}` : ''}`
    const fixText = finding.fix ? cleanFindingAction(finding.fix) : ''
    const detail = fixText ? `Fix: ${fixText}` : cleanLine(finding.proof)
    const fp = findingFingerprint(finding)
    const controls = showControls
      ? [
          `  ${formatActionCheckbox({ kind: 'fix', fingerprint: fp }, 'Fix')}`,
          `  ${formatActionCheckbox({ kind: 'file-issue', fingerprint: fp }, 'File issue')}`,
          `  ${formatActionCheckbox({ kind: 'dismiss', fingerprint: fp }, 'Dismiss')}`,
        ]
      : []
    const entry: FollowUpEntry = { finding, head, detail, controls, showDetail: false }
    const cost = lineSize(formatFollowUpEntryLines(entry))
    if (cost > room)
      break
    room -= cost
    fitted.push(entry)
  }

  for (const entry of fitted) {
    if (!entry.detail)
      continue
    const added = lineSize(formatFollowUpEntryLines({ ...entry, showDetail: true })) - lineSize(formatFollowUpEntryLines(entry))
    if (added <= room) {
      room -= added
      entry.showDetail = true
    }
  }

  const unlisted = ordered.length - fitted.length
  const groupBlocks = FOLLOW_UP_GROUPS.flatMap((group) => {
    const rows = fitted.filter(entry => followUpScope(entry.finding) === group)
    if (rows.length === 0)
      return []
    return [
      followUpGroupLabel(group, baseRef),
      '',
      ...rows.flatMap(formatFollowUpEntryLines),
      '',
    ]
  })

  return [
    ...(fitted.length === 0
      ? []
      : [
          `<details><summary><b>${plural(fitted.length, 'follow-up')}</b> · none block merge</summary>`,
          '',
          ...groupBlocks,
          '</details>',
          '',
        ]),
    ...(unlisted === 0
      ? []
      : [`<sub>${plural(unlisted, 'more follow-up', 'more follow-ups')} not listed to fit GitHub's size limit.</sub>`, '']),
    ...(hiddenCount === 0
      ? []
      : [`<sub>${plural(hiddenCount, 'low-priority note')} not shown.</sub>`, '']),
  ]
}

const MAX_SCORE_BREAKDOWN_REASONS = 3

function cleanCodeToken(value: string): string {
  return cleanLine(value)
    .replaceAll('`', '')
    .replaceAll(/[<>]/g, '')
    .replaceAll(/\s*[\u2014\u2013]\s*/g, ', ')
    .replaceAll(/\s+-\s+/g, ', ')
    .replaceAll(/\s+/g, ' ')
    .trim()
}

function cleanBreakdownReason(value: string): string {
  return cleanLine(value)
    .replaceAll(/[<>]/g, '')
    .replaceAll(/\s*[\u2014\u2013]\s*/g, ', ')
    .replaceAll(/\s+-\s+/g, ', ')
    .replaceAll(/\s+/g, ' ')
    .replace(/\.+$/, '')
    .trim()
}

function buildScoreBreakdownSection(breakdown: ReviewScoreBreakdown | undefined): string[] {
  if (!breakdown)
    return []

  const preset = breakdown.preset ? cleanCodeToken(breakdown.preset) : ''
  const hasExplicitValue = breakdown.value !== undefined && Number.isFinite(breakdown.value)
  const hasEaseFloor = breakdown.easeFloor !== undefined && Number.isFinite(breakdown.easeFloor)

  const hasMeaningfulField = breakdown.worth !== undefined
    || hasExplicitValue
    || breakdown.visionFit !== undefined
    || breakdown.scopeFit !== undefined
    || breakdown.risk !== undefined
    || hasEaseFloor
    || preset.length > 0

  if (!hasMeaningfulField)
    return []

  const bullets: string[] = []

  const isHardReject = breakdown.worth === 0
    || breakdown.visionFit === 'Misaligned'
    || breakdown.scopeFit === 'WrongPremise'
  const effectiveValue = hasExplicitValue
    ? Math.max(0, Math.min(100, Math.round(breakdown.value!)))
    : breakdown.worth !== undefined
      ? (isHardReject ? 0 : worthToValue(breakdown.worth, breakdown.visionFit ?? 'Aligned'))
      : undefined
  const valueDetails: string[] = []
  if (breakdown.worth !== undefined)
    valueDetails.push(`worth ${breakdown.worth}/5`)
  if (breakdown.visionFit !== undefined)
    valueDetails.push(`vision ${breakdown.visionFit}`)
  if (breakdown.scopeFit !== undefined)
    valueDetails.push(`scope ${breakdown.scopeFit}`)
  if (effectiveValue !== undefined && valueDetails.length > 0)
    bullets.push(`- **Value:** \`V${effectiveValue}\` (${valueDetails.join(' · ')})`)
  else if (effectiveValue !== undefined)
    bullets.push(`- **Value:** \`V${effectiveValue}\``)
  else if (valueDetails.length > 0)
    bullets.push(`- **Value:** ${valueDetails.join(' · ')}`)

  const riskHeadParts: string[] = []
  if (breakdown.risk !== undefined)
    riskHeadParts.push(`\`${breakdown.risk}\``)
  if (hasEaseFloor) {
    const clampedEase = Math.max(0, Math.min(5, Math.round(breakdown.easeFloor!)))
    riskHeadParts.push(`ease ${clampedEase}/5`)
  }
  const reasons: string[] = []
  for (const rawReason of breakdown.riskReasons ?? []) {
    const cleaned = cleanBreakdownReason(rawReason)
    if (cleaned.length > 0 && !reasons.includes(cleaned)) {
      reasons.push(cleaned)
      if (reasons.length >= MAX_SCORE_BREAKDOWN_REASONS)
        break
    }
  }
  const riskHead = riskHeadParts.join(' · ')
  if (riskHead && reasons.length > 0)
    bullets.push(`- **Risk floor:** ${riskHead} (${reasons.join('; ')})`)
  else if (riskHead)
    bullets.push(`- **Risk floor:** ${riskHead}`)
  else if (reasons.length > 0)
    bullets.push(`- **Risk floor:** ${reasons.join('; ')}`)

  const backend = breakdown.backend ? cleanCodeToken(breakdown.backend) : ''
  const model = breakdown.model ? cleanCodeToken(breakdown.model) : ''
  const configParts: string[] = []
  if (preset)
    configParts.push(`preset \`${preset}\``)
  if (backend && model)
    configParts.push(`\`${backend}\` (\`${model}\`)`)
  else if (backend)
    configParts.push(`\`${backend}\``)
  else if (model)
    configParts.push(`\`${model}\``)
  if (configParts.length > 0)
    bullets.push(`- **Config:** ${configParts.join(' · ')}`)

  const safeRunUrl = sanitizeHttpsUrl(breakdown.runUrl)
  if (safeRunUrl)
    bullets.push(`- **Logs:** [View CI run](${safeRunUrl})`)

  if (bullets.length === 0)
    return []

  return [
    '<details><summary>Score breakdown</summary>',
    '',
    ...bullets,
    '',
    '</details>',
    '',
  ]
}

/** Renders the single canonical PR overview comment from structured review findings. */
export function renderCanonicalReviewComment(input: CanonicalReviewInput): string {
  const dismissed = input.dismissedFingerprints
  const activeFindings = dismissed && dismissed.size > 0
    ? input.findings.filter(f => !dismissed.has(findingFingerprint(f)))
    : input.findings
  const blocking = sortFindings(activeFindings.filter(isBlockingFinding))
  const nonBlocking = activeFindings.filter(f => !isBlockingFinding(f))
  const listedFollowUps = sortFindings(nonBlocking.filter(isListedFollowUpFinding))
  const hiddenCount = nonBlocking.length - listedFollowUps.length
  const advisoryRisk = hasAdvisoryFindingRisk(activeFindings)

  const isHardReject = input.worth === 0 || input.visionFit === 'Misaligned' || input.scopeFit === 'WrongPremise'
  const valueBadge = input.worth !== undefined
    ? `V${isHardReject ? 0 : worthToValue(input.worth, input.visionFit ?? 'Aligned')}`
    : undefined

  const riskLabel = input.riskFlag ? cleanLine(input.riskFlag.label) : ''
  const riskReason = !isHardReject && blocking.length === 0 && input.riskFlag?.reason
    ? cleanLine(input.riskFlag.reason)
    : ''

  const status = isHardReject
    ? statusLine('act', 'Dismissal recommended', valueBadge)
    : blocking.length > 0
      ? statusLine('act', 'Blocked', joinDetail(`${plural(blocking.length, 'issue')} to fix before merge`, valueBadge))
      : input.riskFlag
        ? statusLine(
            'work',
            input.riskFlag.kind === 'delicate' ? 'Delicate' : 'Review',
            joinDetail(
              riskLabel || undefined,
              listedFollowUps.length > 0 ? plural(listedFollowUps.length, 'follow-up') : undefined,
              valueBadge,
            ),
          )
        : advisoryRisk
          ? statusLine('work', 'Review', joinDetail(listedFollowUps.length > 0 ? plural(listedFollowUps.length, 'follow-up') : undefined, valueBadge))
          : statusLine(
              'ready',
              'Ready',
              joinDetail(
                input.autoMergeEnabled === true ? 'auto-merge' : undefined,
                listedFollowUps.length > 0 ? plural(listedFollowUps.length, 'follow-up') : undefined,
                valueBadge,
              ),
            )

  const markers: string[] = [
    formatOverviewMarker(input.prNumber),
    ...(input.headSha && input.headSha.trim().length > 0 ? [formatReviewedShaMarker(input.headSha.trim())] : []),
  ]

  const fixedLines = (input.previousFixedSummaries ?? [])
    .map(cleanFindingSummary)
    .filter(summary => summary.length > 0)
    .map(summary => `- ~~${summary}~~ fixed`)

  const commitRef = commitLink(input.repository, input.headSha)
  const cleanReviewLine = !isHardReject && blocking.length === 0
    ? listedFollowUps.length === 0 && !input.riskFlag
      ? (commitRef ? `No issues found in ${commitRef}.` : 'No issues found.')
      : (commitRef ? `No blocking issues found in ${commitRef}.` : 'No blocking issues found.')
    : ''
  const riskReasonLine = riskReason ? `Needs human review: ${riskReason}` : ''

  const cleanSummaryNote = input.summaryNote ? cleanLine(input.summaryNote) : ''

  const footer = formatReviewFooter({
    ...(input.backend ? { backend: input.backend } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.runUrl ? { runUrl: input.runUrl } : {}),
    ...(input.policyUrl ? { policyUrl: input.policyUrl } : {}),
    ...(input.disclosure ? { disclosure: input.disclosure } : {}),
  })

  const headerAndSummary: string[] = [
    ...markers,
    status,
    '',
  ]

  const scoreBreakdownLines = buildScoreBreakdownSection(input.scoreBreakdown)
  const below: string[] = [
    ...scoreBreakdownLines,
    footer,
  ]

  // Fit blocking rows within GitHub's body limit first so large reviews never fail to publish.
  const fixedAndReviewLines: string[] = [
    ...(fixedLines.length > 0 ? [...fixedLines, ''] : []),
    ...(cleanReviewLine ? [cleanReviewLine, ''] : []),
    ...(riskReasonLine ? [riskReasonLine, ''] : []),
    ...(cleanSummaryNote ? [cleanSummaryNote, ''] : []),
  ]

  const maxBlockingRoom = GITHUB_BODY_LIMIT
    - BODY_SAFETY_MARGIN
    - FIT_NOTES_RESERVE
    - lineSize(headerAndSummary)
    - lineSize(fixedAndReviewLines)
    - lineSize(below)

  const fittedBlockingLines: string[] = []
  let usedBlockingRoom = 0
  let omittedBlocking = 0
  for (let i = 0; i < blocking.length; i++) {
    const row = formatBlockingRow(input.repository, input.headSha, blocking[i]!, i)
    const cost = lineSize(row)
    if (usedBlockingRoom + cost > maxBlockingRoom) {
      omittedBlocking = blocking.length - i
      break
    }
    fittedBlockingLines.push(...row)
    usedBlockingRoom += cost
  }

  const above: string[] = [
    ...headerAndSummary,
    ...(fittedBlockingLines.length > 0 ? [...fittedBlockingLines, ''] : []),
    ...(omittedBlocking > 0
      ? [`<sub>${plural(omittedBlocking, 'more issue', 'more issues')} not listed to fit GitHub's size limit.</sub>`, '']
      : []),
    ...fixedAndReviewLines,
  ]

  const remainingBudget = GITHUB_BODY_LIMIT - BODY_SAFETY_MARGIN - lineSize(above) - lineSize(below)
  const followUpLines = buildFollowUpSection(
    input.repository,
    input.headSha,
    listedFollowUps,
    hiddenCount,
    input.baseRef,
    remainingBudget,
    input.showControls === true,
  )

  return [...above, ...followUpLines, ...below].join('\n')
}

/** Renders a clean canonical overview comment for legacy unstructured `post_review` payloads. */
export function renderLegacyReviewComment(input: LegacyReviewInput): string {
  const commitRef = commitLink(input.repository, input.headSha)
  const status = input.event === 'REQUEST_CHANGES'
    ? statusLine('act', 'Changes needed', commitRef || undefined)
    : input.event === 'APPROVE'
      ? statusLine('ready', 'Ready', commitRef || undefined)
      : statusLine('work', 'Review', commitRef || undefined)

  const markers: string[] = [
    formatOverviewMarker(input.prNumber),
    ...(input.headSha && input.headSha.trim().length > 0 ? [formatReviewedShaMarker(input.headSha.trim())] : []),
  ]

  const footer = formatReviewFooter({
    ...(input.backend ? { backend: input.backend } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.runUrl ? { runUrl: input.runUrl } : {}),
    ...(input.policyUrl ? { policyUrl: input.policyUrl } : {}),
    ...(input.disclosure ? { disclosure: input.disclosure } : {}),
  })

  const cleanedBody = cleanText(input.body)
  const commentNotes = (input.comments ?? []).map((item) => {
    const location = findingLocation(input.repository, input.headSha, item.path, item.line)
    const label = location || `\`${cleanLine(item.path)}:${item.line}\``
    return `- ${label} · ${cleanLine(item.body)}`
  })

  const headerLines = [...markers, status, '']
  const footerLines = [footer]
  const notesBlock = commentNotes.length > 0
    ? [
        `<details><summary><b>${plural(commentNotes.length, 'inline note')}</b></summary>`,
        '',
        ...commentNotes,
        '',
        '</details>',
        '',
      ]
    : []

  const maxBodyChars = Math.max(
    200,
    GITHUB_BODY_LIMIT - BODY_SAFETY_MARGIN - lineSize(headerLines) - lineSize(notesBlock) - lineSize(footerLines),
  )
  const fittedBody = cleanedBody.length > maxBodyChars
    ? `${cleanedBody.slice(0, maxBodyChars - 16).trimEnd()}\n...[truncated]`
    : cleanedBody

  return [
    ...headerLines,
    ...(fittedBody ? [fittedBody, ''] : []),
    ...notesBlock,
    ...footerLines,
  ].join('\n')
}

/** Renders one inline review thread card beside the code. */
export function renderInlineFindingComment(
  finding: ReviewFindingProposal,
  options: InlineFindingRenderOptions = {},
): string {
  const fingerprint = findingFingerprint(finding)
  const summary = cleanFindingSummary(finding.summary)
  const blocking = isBlockingFinding(finding)
  const detail = `${formatFindingBadge(finding)} · ${blocking ? 'blocks merge' : 'does not block merge'}`
  const proof = cleanText(finding.proof)
  const fixText = finding.fix ? cleanFindingAction(finding.fix) : ''
  const rawSuggestion = finding.suggestion
    ? finding.suggestion
        .replaceAll('\r\n', '\n')
        // eslint-disable-next-line no-control-regex
        .replaceAll(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    : ''
  const hasSuggestion = rawSuggestion.trim().length > 0 && !rawSuggestion.includes('```')

  const lines: string[] = [
    formatFindingMarker(fingerprint),
    ...(options.headSha && options.headSha.trim().length > 0 ? [formatReviewedShaMarker(options.headSha.trim())] : []),
    statusLine(blocking ? 'act' : 'work', summary, detail),
    '',
    proof,
  ]

  if (fixText)
    lines.push('', `**Fix:** ${fixText}`)

  if (hasSuggestion)
    lines.push('', '```suggestion', rawSuggestion, '```')

  lines.push(
    '',
    formatReviewFooter({
      ...(options.disclosure ? { disclosure: options.disclosure } : {}),
      includeMergeNote: false,
    }),
  )

  return lines.join('\n')
}

/** Header line added when a finding thread is resolved in a commit. */
export function renderResolvedFindingHeader(repository: string | undefined, commitSha: string): string {
  return statusLine('ready', `Fixed in ${commitLink(repository, commitSha)}`)
}

/** Prepends the resolved header, strikes through the original finding summary, and strips `blocks merge`. */
export function renderResolvedThreadBody(existingBody: string, commitSha: string, repository?: string): string {
  const header = renderResolvedFindingHeader(repository, commitSha)
  const rawLines = existingBody.replaceAll('\r\n', '\n').split('\n')

  const leadingMarkers: string[] = []
  let idx = 0
  while (idx < rawLines.length && LEADING_PULLD_MARKER_REGEX.test(rawLines[idx]!.trim())) {
    leadingMarkers.push(rawLines[idx]!)
    idx++
  }

  while (idx < rawLines.length && rawLines[idx]!.trim() === '')
    idx++

  if (idx < rawLines.length && RESOLVED_HEADER_LINE_REGEX.test(rawLines[idx]!.trim())) {
    idx++
    while (idx < rawLines.length && rawLines[idx]!.trim() === '')
      idx++
  }

  const remaining = rawLines.slice(idx)
  let inFence = false
  let transformedHeadline = false
  const bodyLines = remaining.map((line) => {
    const trimmed = line.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      return line
    }
    if (inFence || transformedHeadline)
      return line
    const match = FINDING_STATUS_LINE_REGEX.exec(trimmed)
    if (match?.[1]) {
      transformedHeadline = true
      const rest = (match[2] ?? '').replaceAll(BLOCKS_MERGE_SUFFIX_REGEX, '')
      return `~~${match[1].trim()}~~${rest}`
    }
    if (trimmed.startsWith('~~')) {
      transformedHeadline = true
      return line.replaceAll(BLOCKS_MERGE_SUFFIX_REGEX, '')
    }
    return line
  })

  while (bodyLines.length > 0 && bodyLines[0]!.trim() === '')
    bodyLines.shift()

  return [
    ...leadingMarkers,
    header,
    ...(bodyLines.length > 0 ? ['', ...bodyLines] : []),
  ].join('\n')
}

function formatFiveScale(label: string, value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value))
    return undefined
  const clamped = Math.max(0, Math.min(5, Math.round(value)))
  return `${label} ${clamped}/5`
}

/** Renders a concise canonical issue triage comment with optional questions, collapsed plan, and action checkbox. */
export function renderIssueTriageComment(input: IssueTriageCommentInput): string {
  const detail = joinDetail(formatFiveScale('worth', input.worth), formatFiveScale('ease', input.ease))
  let status: string
  switch (input.outcome) {
    case 'ready':
      status = statusLine('ready', 'Ready', detail)
      break
    case 'needs_info':
      status = statusLine('act', 'Needs info', detail)
      break
    case 'needs_spec':
      status = statusLine('work', 'Needs spec', detail)
      break
    case 'duplicate': {
      const hasValidDuplicate = input.duplicateOf !== undefined && Number.isSafeInteger(input.duplicateOf) && input.duplicateOf > 0
      status = statusLine('work', hasValidDuplicate ? `Duplicate of #${input.duplicateOf}` : 'Duplicate', detail)
      break
    }
  }

  const lines: string[] = [status]

  const cleanedSummary = input.summary ? cleanText(input.summary) : ''
  if (cleanedSummary)
    lines.push('', cleanedSummary)

  const cleanedQuestions = (input.questions ?? [])
    .map(cleanLine)
    .filter(question => question.length > 0)
  if (cleanedQuestions.length > 0)
    lines.push('', ...cleanedQuestions.map(question => `- ${question}`))

  const cleanedPlan = input.plan ? cleanText(input.plan) : ''
  if (cleanedPlan) {
    lines.push(
      '',
      '<details><summary><b>Implementation plan</b></summary>',
      '',
      cleanedPlan,
      '',
      '</details>',
    )
  }

  if (input.showImplementCheckbox && input.outcome === 'ready')
    lines.push('', '- [ ] Implement this plan <!-- pulld:action:implement-plan -->')

  lines.push(
    '',
    formatReviewFooter({
      ...(input.runUrl ? { runUrl: input.runUrl } : {}),
      ...(input.policyUrl ? { policyUrl: input.policyUrl } : {}),
      ...(input.disclosure ? { disclosure: input.disclosure } : {}),
      includeMergeNote: false,
    }),
  )

  return lines.join('\n')
}
