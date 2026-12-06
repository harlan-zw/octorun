import type { ReviewPolicy } from './presets/policy.ts'
import type { PullRequestAssessment } from './presets/scoring.ts'
import type { AgentBackend, JobTrigger, SafeOutputType } from './protocol.ts'
import type { Result, TaskFailure } from './types.ts'
import { execFile } from 'node:child_process'
import { lstat, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { parse as parseYaml } from 'yaml'
import { BUILTIN_REVIEW_POLICIES, parseReviewPolicyYaml } from './presets/policy.ts'
import { rankNeedsYouPullRequests } from './presets/scoring.ts'
import { VALID_BACKENDS } from './protocol.ts'
import { err, isPlainObject, ok } from './types.ts'

const execFileAsync = promisify(execFile)

export const PULLD_CONFIG_FILENAME = '.pulld.yaml'
export const FLEET_NEEDS_YOU_STATE_KEY = 'fleet-needs-you'
export const FLEET_NEEDS_YOU_MARKER = '<!-- pulld:state:fleet-needs-you -->'
export const IMPLEMENT_TRIGGER_LABEL = 'pulld:implement'
export const REPAIR_TRIGGER_LABEL = 'pulld:repair'
export const REVIEW_TRIGGER_LABEL = 'pulld:review'

const MAX_CONFIG_FILE_BYTES = 1 * 1024 * 1024
const MAX_VERIFY_CHARS = 1024
const MAX_REVIEW_PROMPT_CHARS = 32_768
const MAX_MODEL_CHARS = 128
const MAX_POLICY_URL_CHARS = 2048
const MAX_PROTECTED_PATHS = 200
const MAX_PR_CONFORMANCE_AUTHORS = 100
const MAX_AUTHOR_CHARS = 128
const MAX_CELL_CHARS = 240
const MARKER_FRAGMENT_PATTERN = /<!--|-->/g

export interface RepoPulldConfig {
  policy: ReviewPolicy
  verify?: string
  reviewPrompt?: string
  inlineFollowUps?: boolean
  allowPushToPrBranch?: boolean
  autoMerge?: boolean
  prConformance?: boolean | { authors?: string[] }
  agent?: AgentBackend
  model?: string
  protectedPaths?: string[]
  aiPolicyUrl?: string
}

export type ZeroTouchTrigger = JobTrigger | 'repair' | 'review_comment'
export type ZeroTouchSafeOutputType = SafeOutputType | 'reply_review_comment'

export interface ResolvedEventDefaults {
  trigger: ZeroTouchTrigger
  prompt: string
  allowedOutputs: ZeroTouchSafeOutputType[]
  priority: number
  stateKey?: string
}

export interface ZeroTouchEventInput {
  eventName?: string
  eventAction?: string
  labelName?: string
  commandKind?: string
  config: RepoPulldConfig
}

export interface NeedsYouPullRequestInput {
  repo: string
  prNumber: number
  title?: string
  url?: string
  assessment: PullRequestAssessment
  fleetPriority?: number
}

export interface RenderFleetNeedsYouDigestOptions {
  updatedAt?: string
}

function configError(message: string): TaskFailure {
  return { _tag: 'Configuration', message }
}

function isValidGitRef(ref: string): boolean {
  return ref.length > 0 && ref.length <= 256 && !ref.startsWith('-') && !/[\s\0~^:?*[\\]/.test(ref) && !ref.includes('..')
}

export function defaultRepoPulldConfig(): RepoPulldConfig {
  return {
    policy: BUILTIN_REVIEW_POLICIES.balanced,
  }
}

/** Parses `.pulld.yaml` text into a validated `RepoPulldConfig`, defaulting to `balanced` when empty. */
export function parseRepoPulldConfigYaml(yamlText: string): Result<RepoPulldConfig, TaskFailure> {
  if (yamlText.trim().length === 0)
    return ok(defaultRepoPulldConfig())

  let raw: unknown
  try {
    raw = parseYaml(yamlText)
  }
  catch {
    return err(configError('Invalid YAML in .pulld.yaml.'))
  }

  if (raw === null || raw === undefined)
    return ok(defaultRepoPulldConfig())
  if (!isPlainObject(raw))
    return err(configError('.pulld.yaml must be a YAML object.'))

  const policyResult = parseReviewPolicyYaml(yamlText)
  if (policyResult._tag === 'Err')
    return policyResult

  let verify: string | undefined
  if (raw.verify !== undefined) {
    if (typeof raw.verify !== 'string' || raw.verify.trim().length === 0 || raw.verify.length > MAX_VERIFY_CHARS || /[\r\n\0]/.test(raw.verify))
      return err(configError('verify must be a single-line non-empty string up to 1024 chars.'))
    verify = raw.verify.trim()
  }

  let reviewPrompt: string | undefined
  if (raw.reviewPrompt !== undefined) {
    if (typeof raw.reviewPrompt !== 'string' || raw.reviewPrompt.trim().length === 0 || raw.reviewPrompt.length > MAX_REVIEW_PROMPT_CHARS)
      return err(configError('reviewPrompt must be a non-empty string up to 32768 chars.'))
    reviewPrompt = raw.reviewPrompt.trim()
  }

  let inlineFollowUps: boolean | undefined
  if (raw.inlineFollowUps !== undefined) {
    if (typeof raw.inlineFollowUps !== 'boolean')
      return err(configError('inlineFollowUps must be a boolean.'))
    inlineFollowUps = raw.inlineFollowUps
  }

  let allowPushToPrBranch: boolean | undefined
  if (raw.allowPushToPrBranch !== undefined) {
    if (typeof raw.allowPushToPrBranch !== 'boolean')
      return err(configError('allowPushToPrBranch must be a boolean.'))
    allowPushToPrBranch = raw.allowPushToPrBranch
  }

  let autoMerge: boolean | undefined
  if (raw.autoMerge !== undefined) {
    if (typeof raw.autoMerge !== 'boolean')
      return err(configError('autoMerge must be a boolean.'))
    autoMerge = raw.autoMerge
  }

  let prConformance: boolean | { authors?: string[] } | undefined
  if (raw.prConformance !== undefined) {
    if (typeof raw.prConformance === 'boolean') {
      prConformance = raw.prConformance
    }
    else if (isPlainObject(raw.prConformance)) {
      const allowedKeys = new Set(['authors'])
      for (const key of Object.keys(raw.prConformance)) {
        if (!allowedKeys.has(key))
          return err(configError(`Unknown prConformance option: "${key}".`))
      }
      if (raw.prConformance.authors !== undefined) {
        if (!Array.isArray(raw.prConformance.authors) || raw.prConformance.authors.length > MAX_PR_CONFORMANCE_AUTHORS)
          return err(configError(`prConformance.authors must be an array of at most ${MAX_PR_CONFORMANCE_AUTHORS} strings.`))
        const cleanedAuthors: string[] = []
        for (const item of raw.prConformance.authors) {
          // eslint-disable-next-line no-control-regex
          if (typeof item !== 'string' || item.trim().length === 0 || item.length > MAX_AUTHOR_CHARS || /[\u0000-\u001F\u007F]/.test(item))
            return err(configError('prConformance.authors entries must be non-empty strings without control characters.'))
          const trimmed = item.trim()
          if (!cleanedAuthors.includes(trimmed))
            cleanedAuthors.push(trimmed)
        }
        prConformance = { authors: cleanedAuthors }
      }
      else {
        prConformance = {}
      }
    }
    else {
      return err(configError('prConformance must be a boolean or an object with an optional authors array.'))
    }
  }

  let agent: AgentBackend | undefined
  if (raw.agent !== undefined) {
    if (typeof raw.agent !== 'string' || !VALID_BACKENDS.has(raw.agent.trim() as AgentBackend))
      return err(configError('agent must be auto, claude, codex, agy, or opencode.'))
    agent = raw.agent.trim() as AgentBackend
  }

  let model: string | undefined
  if (raw.model !== undefined) {
    // eslint-disable-next-line no-control-regex
    if (typeof raw.model !== 'string' || raw.model.trim().length === 0 || raw.model.length > MAX_MODEL_CHARS || /[\u0000-\u001F\u007F]/.test(raw.model))
      return err(configError('model must be a non-empty string up to 128 chars.'))
    model = raw.model.trim()
  }

  let protectedPaths: string[] | undefined
  if (raw.protectedPaths !== undefined) {
    if (!Array.isArray(raw.protectedPaths) || raw.protectedPaths.length > MAX_PROTECTED_PATHS)
      return err(configError(`protectedPaths must be an array of at most ${MAX_PROTECTED_PATHS} strings.`))
    const cleaned: string[] = []
    for (const item of raw.protectedPaths) {
      // eslint-disable-next-line no-control-regex
      if (typeof item !== 'string' || item.trim().length === 0 || /[\u0000-\u001F\u007F]/.test(item))
        return err(configError('protectedPaths entries must be non-empty strings.'))
      const trimmed = item.trim()
      if (!cleaned.includes(trimmed))
        cleaned.push(trimmed)
    }
    protectedPaths = cleaned
  }

  let aiPolicyUrl: string | undefined
  if (raw.aiPolicyUrl !== undefined) {
    if (typeof raw.aiPolicyUrl !== 'string')
      return err(configError('aiPolicyUrl must be a valid https:// URL.'))
    const trimmed = raw.aiPolicyUrl.trim()
    // eslint-disable-next-line no-control-regex
    if (!trimmed.startsWith('https://') || trimmed.length > MAX_POLICY_URL_CHARS || /[\u0000-\u001F\u007F\s()[\]<>]/.test(trimmed))
      return err(configError('aiPolicyUrl must be a valid https:// URL without whitespace, brackets, parentheses, or credentials.'))
    let parsedUrl: URL
    try {
      parsedUrl = new URL(trimmed)
    }
    catch {
      return err(configError('aiPolicyUrl must be a valid https:// URL without whitespace, brackets, parentheses, or credentials.'))
    }
    if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname.length === 0 || parsedUrl.username.length > 0 || parsedUrl.password.length > 0)
      return err(configError('aiPolicyUrl must be a valid https:// URL without whitespace, brackets, parentheses, or credentials.'))
    aiPolicyUrl = trimmed
  }

  return ok({
    policy: policyResult.value,
    ...(verify !== undefined ? { verify } : {}),
    ...(reviewPrompt !== undefined ? { reviewPrompt } : {}),
    ...(inlineFollowUps !== undefined ? { inlineFollowUps } : {}),
    ...(allowPushToPrBranch !== undefined ? { allowPushToPrBranch } : {}),
    ...(autoMerge !== undefined ? { autoMerge } : {}),
    ...(prConformance !== undefined ? { prConformance } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(protectedPaths !== undefined ? { protectedPaths } : {}),
    ...(aiPolicyUrl !== undefined ? { aiPolicyUrl } : {}),
  })
}

async function resolveGitBaseRef(workspaceRoot: string, baseRef: string): Promise<Result<string, TaskFailure>> {
  if (!isValidGitRef(baseRef))
    return err(configError(`Invalid baseRef for repository policy: ${baseRef}.`))

  const candidates = baseRef.startsWith('origin/') || baseRef.startsWith('refs/')
    ? [baseRef]
    : [baseRef, `origin/${baseRef}`]
  for (const candidate of candidates) {
    const resolved = await execFileAsync('git', ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], {
      cwd: workspaceRoot,
      maxBuffer: 64 * 1024,
    }).then(() => candidate, () => null)
    if (resolved !== null)
      return ok(resolved)
  }

  return err(configError(`Cannot resolve baseRef "${baseRef}" in workspace.`))
}

async function readGitConfigFile(workspaceRoot: string, resolvedBaseRef: string): Promise<Result<string | null, TaskFailure>> {
  const treeResult = await execFileAsync('git', ['ls-tree', '--', resolvedBaseRef, PULLD_CONFIG_FILENAME], {
    cwd: workspaceRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024,
  }).then(result => ok(result.stdout.trim()), (error: unknown) => err(configError(
    `Cannot inspect ${PULLD_CONFIG_FILENAME} in ${resolvedBaseRef}: ${error instanceof Error ? error.message : String(error)}.`,
  )))
  if (treeResult._tag === 'Err')
    return treeResult

  if (treeResult.value.length === 0)
    return ok(null)

  const firstLine = treeResult.value.split('\n')[0] ?? ''
  const match = /^(\d{6}) (\w+) [0-9a-f]+\t\.pulld\.yaml$/.exec(firstLine)
  if (!match || (match[1] !== '100644' && match[1] !== '100755') || match[2] !== 'blob')
    return err(configError(`${PULLD_CONFIG_FILENAME} in ${resolvedBaseRef} must be a regular file.`))

  return execFileAsync('git', ['show', `${resolvedBaseRef}:${PULLD_CONFIG_FILENAME}`], {
    cwd: workspaceRoot,
    encoding: 'utf8',
    maxBuffer: MAX_CONFIG_FILE_BYTES,
  }).then(result => ok(result.stdout), (error: unknown) => err(configError(
    `Cannot read ${PULLD_CONFIG_FILENAME} from ${resolvedBaseRef}: ${error instanceof Error ? error.message : String(error)}.`,
  )))
}

/**
 * Loads `.pulld.yaml` from a workspace.
 * When `baseRef` is supplied, reads strictly from `git show <resolvedBaseRef>:.pulld.yaml`
 * so untrusted pull request branches cannot alter their own policy.
 */
export async function loadRepoPulldConfig(
  workspaceDir: string,
  baseRef?: string,
): Promise<Result<RepoPulldConfig, TaskFailure>> {
  const workspaceRoot = resolve(workspaceDir)

  if (baseRef !== undefined) {
    const trimmedBaseRef = baseRef.trim()
    if (trimmedBaseRef.length === 0)
      return err(configError('baseRef must be a non-empty git ref when provided.'))

    const resolvedRef = await resolveGitBaseRef(workspaceRoot, trimmedBaseRef)
    if (resolvedRef._tag === 'Err')
      return resolvedRef

    const gitFile = await readGitConfigFile(workspaceRoot, resolvedRef.value)
    if (gitFile._tag === 'Err')
      return gitFile
    if (gitFile.value === null)
      return ok(defaultRepoPulldConfig())

    return parseRepoPulldConfigYaml(gitFile.value)
  }

  const configPath = join(workspaceRoot, PULLD_CONFIG_FILENAME)
  const statResult = await lstat(configPath).then(ok, (error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
      return ok(null)
    return err(configError(`Cannot stat ${configPath}.`))
  })
  if (statResult._tag === 'Err')
    return statResult
  if (statResult.value === null)
    return ok(defaultRepoPulldConfig())
  if (!statResult.value.isFile())
    return err(configError(`${PULLD_CONFIG_FILENAME} must be a regular file.`))
  if (statResult.value.size > MAX_CONFIG_FILE_BYTES)
    return err(configError(`${PULLD_CONFIG_FILENAME} exceeds the ${MAX_CONFIG_FILE_BYTES} byte limit.`))

  const rawText = await readFile(configPath, 'utf8').then(ok, (error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
      return ok('')
    return err(configError(`Cannot read ${configPath}.`))
  })
  if (rawText._tag === 'Err')
    return rawText

  return parseRepoPulldConfigYaml(rawText.value)
}

function defaultPullRequestReviewPrompt(config: RepoPulldConfig, fullReview = false): string {
  const reviewers = config.policy.reviewers.length > 0
    ? config.policy.reviewers.join(', ')
    : 'correctness'
  const scopeNote = fullReview
    ? `Inspect the full pull request diff carefully across ${reviewers} lenses, including edge cases and security boundaries.`
    : `Review the pull request diff across ${reviewers} lenses.`
  const parts = [
    scopeNote,
    `Active repository policy preset: ${config.policy.name}.`,
    'Emit a structured post_review proposal with evidence-backed findings (summary, proof, fix, severity, confidence, path, line, scope), plus worth, visionFit, and scopeFit.',
    'Report only concrete, verifiable findings backed by the code.',
  ]
  if (config.autoMerge === true)
    parts.push('Emit enable_auto_merge only when zero findings exist and mergeRiskFloor is Contained.')
  return parts.join(' ')
}

function defaultReviewCommentPrompt(): string {
  return [
    'Answer the inline pull request review comment directly and concisely using reply_review_comment.',
    'Ground the answer in the changed code and surrounding context without unnecessary filler.',
  ].join(' ')
}

function defaultRepairPrompt(config: RepoPulldConfig): string {
  const parts = [
    'Fix the blocking review findings on this pull request with the smallest clean change.',
    'Add or update targeted tests for each fix.',
  ]
  if (config.verify)
    parts.push(`Verify with "${config.verify}".`)
  parts.push('Emit the verified patch using propose_patch, or explain any blocker using comment.')
  return parts.join(' ')
}

function defaultIssueTriagePrompt(config: RepoPulldConfig): string {
  const { ready, spec, needsInfo } = config.policy.labels
  return [
    'Triage this newly opened issue for clarity, scope, and repository vision fit.',
    `Emit a structured triage_issue proposal with outcome ("ready", "needs_info", "needs_spec", or "duplicate"), optional questions or plan, and the matching status label ("${ready}" when scoped and ready, "${spec}" when design choices are open, or "${needsInfo}" when reproduction or details are missing).`,
  ].join(' ')
}

function defaultIssueImplementPrompt(config: RepoPulldConfig): string {
  const parts = [
    'Implement this ready issue with a focused, minimal change and targeted tests.',
  ]
  if (config.verify)
    parts.push(`Verify with "${config.verify}".`)
  parts.push('Open a pull request using propose_patch, or report any blocking ambiguity via comment.')
  return parts.join(' ')
}

function defaultCiFailurePrompt(config: RepoPulldConfig): string {
  const parts = [
    'Diagnose the failing CI workflow run and fix the root cause with a minimal patch and regression test.',
  ]
  if (config.verify)
    parts.push(`Verify with "${config.verify}".`)
  parts.push('Submit the fix via propose_patch, or report findings via comment when no code fix applies.')
  return parts.join(' ')
}

function defaultPostReleasePrompt(): string {
  return [
    'Run post-release follow-up checks for documentation, release notes, and smoke verification.',
    'Emit a follow-up patch via propose_patch, file a tracking issue via create_issue, or post a status update via comment.',
  ].join(' ')
}

/**
 * Pure zero-touch router that derives default `trigger`, `prompt`, `allowedOutputs`, and `priority`
 * for standard GitHub Actions events when the workflow does not pass explicit overrides.
 * Returns `null` when an event should be skipped with zero agent spend.
 */
export function resolveZeroTouchDefaults(input: ZeroTouchEventInput): ResolvedEventDefaults | null {
  const eventName = input.eventName?.trim().toLowerCase()
  const eventAction = input.eventAction?.trim().toLowerCase()
  const labelName = input.labelName?.trim().toLowerCase()
  const commandKind = input.commandKind?.trim().toLowerCase()

  switch (eventName) {
    case 'pull_request':
    case 'pull_request_target':
      if (eventAction === 'labeled') {
        if (labelName === REPAIR_TRIGGER_LABEL) {
          return {
            trigger: 'repair',
            priority: 15,
            allowedOutputs: ['propose_patch', 'comment'],
            prompt: defaultRepairPrompt(input.config),
          }
        }
        if (labelName && labelName !== REVIEW_TRIGGER_LABEL)
          return null
      }
      return {
        trigger: 'pr_review',
        priority: 10,
        allowedOutputs: input.config.autoMerge === true
          ? ['post_review', 'comment', 'enable_auto_merge']
          : ['post_review', 'comment'],
        prompt: input.config.reviewPrompt ?? defaultPullRequestReviewPrompt(input.config, false),
      }

    case 'pull_request_review_comment':
      return {
        trigger: 'review_comment',
        priority: 15,
        allowedOutputs: ['reply_review_comment', 'comment'],
        prompt: defaultReviewCommentPrompt(),
      }

    case 'issue_comment': {
      if (commandKind === 'repair') {
        return {
          trigger: 'repair',
          priority: 15,
          allowedOutputs: ['propose_patch', 'comment'],
          prompt: defaultRepairPrompt(input.config),
        }
      }
      if (commandKind === 'review' || commandKind === 'review full' || commandKind === 'review_full') {
        const isFull = commandKind !== 'review'
        return {
          trigger: 'pr_review',
          priority: 15,
          allowedOutputs: ['post_review', 'comment'],
          prompt: input.config.reviewPrompt ?? defaultPullRequestReviewPrompt(input.config, isFull),
        }
      }
      return null
    }

    case 'issues': {
      if (eventAction === 'opened') {
        return {
          trigger: 'issue_opened',
          priority: 0,
          allowedOutputs: ['triage_issue', 'set_labels', 'comment'],
          prompt: defaultIssueTriagePrompt(input.config),
        }
      }
      if (eventAction === 'labeled') {
        const readyLabel = input.config.policy.labels.ready.trim().toLowerCase()
        if (labelName && (labelName === readyLabel || labelName === IMPLEMENT_TRIGGER_LABEL)) {
          return {
            trigger: 'issue_opened',
            priority: 5,
            allowedOutputs: ['propose_patch', 'comment'],
            prompt: defaultIssueImplementPrompt(input.config),
          }
        }
        return null
      }
      return null
    }

    case 'workflow_run':
      return {
        trigger: 'ci_failure',
        priority: 5,
        allowedOutputs: ['propose_patch', 'comment'],
        prompt: defaultCiFailurePrompt(input.config),
      }

    case 'release':
      return {
        trigger: 'post_release',
        priority: 5,
        allowedOutputs: ['propose_patch', 'create_issue', 'comment'],
        prompt: defaultPostReleasePrompt(),
      }

    default:
      return null
  }
}

function cleanTableCell(value: string): string {
  return value
    .replaceAll(MARKER_FRAGMENT_PATTERN, ' ')
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\u0000-\u001F\u007F]/g, ' ')
    .replaceAll('|', '\\|')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CELL_CHARS)
}

function cleanCodeSpanText(value: string): string {
  return cleanTableCell(value).replaceAll('`', '')
}

function sanitizeHttpsUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl)
    return null
  const trimmed = rawUrl.trim()
  // eslint-disable-next-line no-control-regex
  if (trimmed.length === 0 || /[\u0000-\u001F\u007F\s]/.test(trimmed))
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
  return parsed.toString()
    .replaceAll('(', '%28')
    .replaceAll(')', '%29')
    .replaceAll('|', '%7C')
}

/**
 * Renders a scannable Markdown body for a pinned GitHub state Issue listing pull requests
 * that need human attention, ranked deterministically by `rankNeedsYouPullRequests`.
 */
export function renderFleetNeedsYouDigest(
  items: readonly NeedsYouPullRequestInput[],
  options: RenderFleetNeedsYouDigestOptions = {},
): string {
  const ranked = rankNeedsYouPullRequests(
    items.map(item => ({
      id: `${item.repo}#${item.prNumber}`,
      assessment: item.assessment,
      fleetPriority: item.fleetPriority ?? BUILTIN_REVIEW_POLICIES.balanced.fleetPriority,
      item,
    })),
  )

  const updatedAt = options.updatedAt ? cleanTableCell(options.updatedAt) : ''
  const footerParts = ['pulld fleet digest']
  if (updatedAt)
    footerParts.push(`updated ${updatedAt}`)
  const footer = `<sub>${footerParts.join(' · ')}</sub>`

  if (ranked.length === 0) {
    return [
      FLEET_NEEDS_YOU_MARKER,
      '🟢 **Queue clear**',
      '',
      'No pull requests need human attention.',
      '',
      footer,
    ].join('\n')
  }

  const statusHeadline = ranked.length === 1
    ? '🟠 **1 pull request needs you**'
    : `🟠 **${ranked.length} pull requests need you**`

  const rows = ranked.map(({ item, assessment }) => {
    const repoText = cleanCodeSpanText(item.repo)
    const prRef = `${repoText}#${item.prNumber}`
    const safeUrl = sanitizeHttpsUrl(item.url)
    const prCell = safeUrl ? `[${prRef}](${safeUrl})` : `\`${prRef}\``
    const verdict = cleanTableCell(assessment.serviceLabel)
    const value = `V${assessment.value}`
    const reason = cleanTableCell(assessment.reason)
    return `| \`${repoText}\` | ${prCell} | ${verdict} | \`${value}\` | ${reason} |`
  })

  return [
    FLEET_NEEDS_YOU_MARKER,
    statusHeadline,
    '',
    '| Repo | PR | Verdict | Value | Reason |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
    footer,
  ].join('\n')
}
