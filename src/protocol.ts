import type { ModelTier } from './model-tier.ts'
import type { ReviewFindingSeverity, ScopeFit, VisionFit, WorthTier } from './presets/scoring.ts'
import type { JsonObject, JsonValue, Result, TaskFailure, Usage } from './types.ts'
import { MODEL_TIERS } from './model-tier.ts'
import { err, isJsonValue, isPlainObject, ok } from './types.ts'

export type { ModelTier, ReviewFindingSeverity }
export type ReviewWorthTier = WorthTier
export type ReviewVisionFit = VisionFit
export type ReviewScopeFit = ScopeFit

export const PROTOCOL_VERSION = 1 as const
export const MAX_SNAPSHOT_BYTES = 25 * 1024 * 1024
export const SNAPSHOT_TTL_MS = 15 * 60 * 1000
export const MAX_PROMPT_CHARS = 200_000
export const MAX_VERIFY_OUTPUT_CHARS = 32_000

export type TrustTier = 'untrusted' | 'trusted'
export type SafeOutputType = 'comment' | 'post_review' | 'reply_review_comment' | 'set_labels' | 'propose_patch' | 'create_issue' | 'upsert_issue' | 'enable_auto_merge' | 'triage_issue' | 'update_pr'
export type JobTrigger = 'pr_review' | 'issue_comment' | 'review_comment' | 'issue_opened' | 'ci_failure' | 'repair' | 'schedule' | 'post_release' | 'manual'
export type AgentBackend = 'auto' | 'claude' | 'codex' | 'agy' | 'opencode'
export type ConcreteAgentBackend = Exclude<AgentBackend, 'auto'>
export type JobTerminalStatus = 'succeeded' | 'failed' | 'cancelled'
export type JobState = 'queued' | 'running' | JobTerminalStatus

export const VALID_TRUST_TIERS = new Set<TrustTier>(['untrusted', 'trusted'])
export const VALID_SAFE_OUTPUTS = new Set<SafeOutputType>(['comment', 'post_review', 'reply_review_comment', 'set_labels', 'propose_patch', 'create_issue', 'upsert_issue', 'enable_auto_merge', 'triage_issue', 'update_pr'])
export const VALID_TRIGGERS = new Set<JobTrigger>(['pr_review', 'issue_comment', 'review_comment', 'issue_opened', 'ci_failure', 'repair', 'schedule', 'post_release', 'manual'])
export const VALID_BACKENDS = new Set<AgentBackend>(['auto', 'claude', 'codex', 'agy', 'opencode'])
export const VALID_CONCRETE_BACKENDS = new Set<ConcreteAgentBackend>(['claude', 'codex', 'agy', 'opencode'])
export const VALID_MODEL_TIERS = new Set<ModelTier>(MODEL_TIERS)
export const VALID_FINDING_SEVERITIES = new Set<ReviewFindingSeverity>(['critical', 'high', 'medium', 'low'])
export const VALID_VISION_FITS = new Set<ReviewVisionFit>(['Aligned', 'Reconsider', 'Misaligned'])
export const VALID_SCOPE_FITS = new Set<ReviewScopeFit>(['Focused', 'BatchedFollowUp', 'ScopeCreep', 'WrongPremise'])

export const UNTRUSTED_ALLOWED_OUTPUTS: readonly SafeOutputType[] = ['comment', 'post_review', 'reply_review_comment', 'triage_issue']
export const STATE_KEY_PATTERN = /^[a-z0-9][\w.:-]{0,63}$/i

export function normalizeStateKey(value: string): string {
  return value.trim().toLowerCase()
}

export function isValidStateKey(value: string): boolean {
  return STATE_KEY_PATTERN.test(value)
}

export interface JobRepoContext {
  owner: string
  name: string
  headSha: string
  baseRef?: string
  prNumber?: number
  issueNumber?: number
}

export interface JobLimits {
  timeoutSec: number
  maxTurns?: number
  maxVerifyRounds?: number
}

export interface JobSpec {
  id: string
  repo: JobRepoContext
  trigger: JobTrigger
  trustTier: TrustTier
  prompt: string
  snapshotUrl?: string
  backend: AgentBackend
  model?: string
  modelTier?: ModelTier
  allowedOutputs: SafeOutputType[]
  limits: JobLimits
  /** Optional scheduling priority (higher claimed first; default 0). */
  priority?: number
  idempotencyKey?: string
  metadata?: JsonObject
}

export interface ReviewCommentItem {
  path: string
  line: number
  side?: 'LEFT' | 'RIGHT'
  body: string
}

export interface ReviewFindingProposal {
  summary: string
  proof: string
  fix?: string
  severity: ReviewFindingSeverity
  confidence: number
  path?: string
  line?: number
  side?: 'LEFT' | 'RIGHT'
  scope?: 'change' | 'existing' | 'unknown'
  suggestion?: string
}

export type SafeOutputProposal
  = | {
    type: 'comment'
    target: 'issue' | 'pr'
    number: number
    body: string
  }
  | {
    type: 'post_review'
    prNumber: number
    event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'
    body: string
    comments: ReviewCommentItem[]
    findings?: ReviewFindingProposal[]
    worth?: ReviewWorthTier
    visionFit?: ReviewVisionFit
    scopeFit?: ReviewScopeFit
  }
  | {
    type: 'set_labels'
    number: number
    add?: string[]
    remove?: string[]
  }
  | {
    type: 'propose_patch'
    branchName?: string
    title: string
    body: string
    diff: string
    draft?: boolean
    targetPrNumber?: number
  }
  | {
    type: 'create_issue'
    title: string
    body: string
    labels?: string[]
  }
  | {
    type: 'upsert_issue'
    stateKey: string
    title: string
    body: string
    state?: 'open' | 'closed'
    labels?: string[]
  }
  | {
    type: 'reply_review_comment'
    prNumber: number
    commentId: number
    body: string
  }
  | {
    type: 'enable_auto_merge'
    prNumber: number
    mergeMethod?: 'SQUASH' | 'MERGE' | 'REBASE'
  }
  | {
    type: 'triage_issue'
    issueNumber: number
    outcome: 'ready' | 'needs_info' | 'needs_spec' | 'duplicate'
    duplicateOf?: number
    worth?: ReviewWorthTier
    ease?: ReviewWorthTier
    summary?: string
    questions?: string[]
    plan?: string
    labels?: string[]
    showImplementCheckbox?: boolean
  }
  | {
    type: 'update_pr'
    prNumber: number
    title?: string
    body?: string
  }

export type JobEventPayload
  = | {
    type: 'job.queued'
    repo: string
    trigger: JobTrigger
    trustTier: TrustTier
  }
  | {
    type: 'job.claimed'
    daemonId: string
    backend: ConcreteAgentBackend
    model?: string
  }
  | {
    type: 'agent.log'
    stream: 'thought' | 'tool' | 'text' | 'system'
    summary: string
  }
  | {
    type: 'job.proposal'
    round: number
    proposal: SafeOutputProposal
  }
  | {
    type: 'job.verify_result'
    round: number
    passed: boolean
    outputTail: string
  }
  | {
    type: 'job.completed'
    status: JobTerminalStatus
    message?: string
    usage?: Usage
  }

export type JobEvent = JobEventPayload & {
  seq: number
  ts: number
  jobId: string
}

export interface DaemonDriverStatus {
  kind: ConcreteAgentBackend
  id: string
  ready: boolean
  detail?: string
}

export interface DaemonStatus {
  daemonId: string
  hostname?: string
  maxConcurrency: number
  activeJobs: number
  drivers: DaemonDriverStatus[]
  connectedAt: number
}

export interface JobSummary {
  id: string
  repo: string
  trigger: JobTrigger
  trustTier: TrustTier
  backend: AgentBackend
  state: JobState
  daemonId?: string
  createdAt: number
  updatedAt: number
  lastSeq: number
}

export type DaemonToRelayFrame
  = | {
    _tag: 'DaemonHello'
    version: 1
    token: string
    daemonId: string
    hostname?: string
    maxConcurrency: number
    drivers: DaemonDriverStatus[]
  }
  | {
    _tag: 'DaemonEvent'
    jobId: string
    event: JobEventPayload
  }
  | {
    _tag: 'DaemonPong'
    ts: number
  }

export type RelayToDaemonFrame
  = | {
    _tag: 'RelayWelcome'
    version: 1
    daemonId: string
    pool: string
  }
  | {
    _tag: 'JobAssign'
    job: JobSpec
  }
  | {
    _tag: 'JobVerifyFeedback'
    jobId: string
    round: number
    passed: boolean
    outputTail: string
  }
  | {
    _tag: 'JobCancel'
    jobId: string
    reason: string
  }
  | {
    _tag: 'RelayPing'
    ts: number
  }
  | {
    _tag: 'RelayError'
    message: string
    jobId?: string
  }

export type ClientToRelayFrame
  = | {
    _tag: 'ClientSubscribe'
    jobId: string
    afterSeq: number
    cancelOnDisconnect?: boolean
  }
  | {
    _tag: 'ClientVerifyResult'
    jobId: string
    round: number
    passed: boolean
    outputTail: string
  }
  | {
    _tag: 'ClientCancel'
    jobId: string
    reason: string
  }
  | {
    _tag: 'ClientPing'
    ts: number
  }

export type RelayToClientFrame
  = | {
    _tag: 'RelayEvent'
    event: JobEvent
  }
  | {
    _tag: 'RelayReplayDone'
    jobId: string
    lastSeq: number
    state: JobState
  }
  | {
    _tag: 'RelayPong'
    ts: number
  }
  | {
    _tag: 'RelayError'
    message: string
    jobId?: string
  }

function isNonEmptyString(value: unknown, maxLen = 1024): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen
}

function isPositiveInt(value: unknown, max = 1_000_000_000): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max
}

function isNonNegativeInt(value: unknown, max = 1_000_000_000): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max
}

const OWNER_PATTERN = /^[a-z0-9][a-z0-9-]{0,38}$/i
const REPO_NAME_PATTERN = /^[\w.-]{1,100}$/
const SHA_PATTERN = /^[0-9a-f]{7,40}$/i
const JOB_ID_PATTERN = /^[\w-]{4,128}$/

export function clampAllowedOutputsForTrustTier(
  outputs: readonly SafeOutputType[],
  trustTier: TrustTier,
): SafeOutputType[] {
  const unique = [...new Set(outputs)]
  if (trustTier === 'trusted')
    return unique
  return unique.filter(output => UNTRUSTED_ALLOWED_OUTPUTS.includes(output))
}

export function parseDriverStatuses(raw: unknown): Result<DaemonDriverStatus[], TaskFailure> {
  if (!Array.isArray(raw) || raw.length > 32)
    return err({ _tag: 'Configuration', message: 'drivers must be an array of at most 32 driver statuses.' })
  const out: DaemonDriverStatus[] = []
  for (const item of raw) {
    if (!isPlainObject(item))
      return err({ _tag: 'Configuration', message: 'Each driver status must be an object.' })
    if (typeof item.kind !== 'string' || !VALID_CONCRETE_BACKENDS.has(item.kind as ConcreteAgentBackend))
      return err({ _tag: 'Configuration', message: 'Driver kind must be claude, codex, agy, or opencode.' })
    if (!isNonEmptyString(item.id, 128) || typeof item.ready !== 'boolean')
      return err({ _tag: 'Configuration', message: 'Driver status requires non-empty id and boolean ready.' })
    if (item.detail !== undefined && (typeof item.detail !== 'string' || item.detail.length > 512))
      return err({ _tag: 'Configuration', message: 'Driver detail must be a string up to 512 chars.' })
    out.push({
      kind: item.kind as ConcreteAgentBackend,
      id: item.id.trim(),
      ready: item.ready,
      ...(item.detail !== undefined ? { detail: item.detail } : {}),
    })
  }
  return ok(out)
}

export function parseSafeOutputProposal(raw: unknown): Result<SafeOutputProposal, TaskFailure> {
  if (!isPlainObject(raw) || typeof raw.type !== 'string')
    return err({ _tag: 'Configuration', message: 'Proposal must be an object with a string type.' })

  switch (raw.type) {
    case 'comment': {
      if ((raw.target !== 'issue' && raw.target !== 'pr') || !isPositiveInt(raw.number) || !isNonEmptyString(raw.body, 65_536))
        return err({ _tag: 'Configuration', message: 'Invalid comment proposal.' })
      return ok({ type: 'comment', target: raw.target, number: raw.number, body: raw.body })
    }
    case 'post_review': {
      if (!isPositiveInt(raw.prNumber))
        return err({ _tag: 'Configuration', message: 'post_review requires a positive prNumber.' })
      if (raw.event !== 'COMMENT' && raw.event !== 'APPROVE' && raw.event !== 'REQUEST_CHANGES')
        return err({ _tag: 'Configuration', message: 'post_review event must be COMMENT, APPROVE, or REQUEST_CHANGES.' })

      const hasFindings = raw.findings !== undefined
      const rawBody = raw.body === undefined && hasFindings ? '' : raw.body
      if (typeof rawBody !== 'string' || rawBody.length > 65_536)
        return err({ _tag: 'Configuration', message: 'post_review body must be a string up to 65536 chars.' })

      const rawComments = raw.comments === undefined && hasFindings ? [] : raw.comments
      if (!Array.isArray(rawComments) || rawComments.length > 100)
        return err({ _tag: 'Configuration', message: 'post_review comments must be an array of at most 100 items.' })
      const comments: ReviewCommentItem[] = []
      for (const c of rawComments) {
        if (!isPlainObject(c) || !isNonEmptyString(c.path, 512) || !isPositiveInt(c.line) || !isNonEmptyString(c.body, 16_384))
          return err({ _tag: 'Configuration', message: 'Invalid review comment item.' })
        if (c.side !== undefined && c.side !== 'LEFT' && c.side !== 'RIGHT')
          return err({ _tag: 'Configuration', message: 'Review comment side must be LEFT or RIGHT.' })
        comments.push({
          path: c.path,
          line: c.line,
          ...(c.side !== undefined ? { side: c.side } : {}),
          body: c.body,
        })
      }

      let worth: ReviewWorthTier | undefined
      if (raw.worth !== undefined) {
        if (typeof raw.worth !== 'number' || !Number.isSafeInteger(raw.worth) || raw.worth < 0 || raw.worth > 5)
          return err({ _tag: 'Configuration', message: 'post_review worth must be an integer between 0 and 5.' })
        worth = raw.worth as ReviewWorthTier
      }

      let visionFit: ReviewVisionFit | undefined
      if (raw.visionFit !== undefined) {
        if (typeof raw.visionFit !== 'string' || !VALID_VISION_FITS.has(raw.visionFit as ReviewVisionFit))
          return err({ _tag: 'Configuration', message: 'post_review visionFit must be Aligned, Reconsider, or Misaligned.' })
        visionFit = raw.visionFit as ReviewVisionFit
      }

      let scopeFit: ReviewScopeFit | undefined
      if (raw.scopeFit !== undefined) {
        if (typeof raw.scopeFit !== 'string' || !VALID_SCOPE_FITS.has(raw.scopeFit as ReviewScopeFit))
          return err({ _tag: 'Configuration', message: 'post_review scopeFit must be Focused, BatchedFollowUp, ScopeCreep, or WrongPremise.' })
        scopeFit = raw.scopeFit as ReviewScopeFit
      }

      let findings: ReviewFindingProposal[] | undefined
      if (hasFindings) {
        if (!Array.isArray(raw.findings) || raw.findings.length > 100)
          return err({ _tag: 'Configuration', message: 'post_review findings must be an array of at most 100 items.' })
        findings = []
        for (const f of raw.findings) {
          if (!isPlainObject(f))
            return err({ _tag: 'Configuration', message: 'Each review finding must be an object.' })
          if (!isNonEmptyString(f.summary, 200))
            return err({ _tag: 'Configuration', message: 'Review finding summary must be a non-empty string up to 200 chars.' })
          if (!isNonEmptyString(f.proof, 2_000))
            return err({ _tag: 'Configuration', message: 'Review finding proof must be a non-empty string up to 2000 chars.' })
          if (f.fix !== undefined && !isNonEmptyString(f.fix, 1_000))
            return err({ _tag: 'Configuration', message: 'Review finding fix must be a non-empty string up to 1000 chars.' })
          if (typeof f.severity !== 'string' || !VALID_FINDING_SEVERITIES.has(f.severity as ReviewFindingSeverity))
            return err({ _tag: 'Configuration', message: 'Review finding severity must be critical, high, medium, or low.' })
          if (typeof f.confidence !== 'number' || !Number.isSafeInteger(f.confidence) || f.confidence < 0 || f.confidence > 100)
            return err({ _tag: 'Configuration', message: 'Review finding confidence must be an integer between 0 and 100.' })
          let cleanPath: string | undefined
          if (f.path !== undefined) {
            if (!isNonEmptyString(f.path, 512))
              return err({ _tag: 'Configuration', message: 'Review finding path must be a non-empty string up to 512 chars.' })
            const trimmedPath = f.path.trim()
            // eslint-disable-next-line no-control-regex
            const hasControl = /[\u0000-\u001F\u007F]/.test(trimmedPath)
            const segments = trimmedPath.split('/')
            if (hasControl || trimmedPath.startsWith('/') || trimmedPath.includes('\\') || segments.some(s => s === '' || s === '.' || s === '..'))
              return err({ _tag: 'Configuration', message: 'Review finding path must be a safe repo-relative path.' })
            cleanPath = trimmedPath
          }
          if (f.line !== undefined && !isPositiveInt(f.line))
            return err({ _tag: 'Configuration', message: 'Review finding line must be a positive integer.' })
          if (f.side !== undefined && f.side !== 'LEFT' && f.side !== 'RIGHT')
            return err({ _tag: 'Configuration', message: 'Review finding side must be LEFT or RIGHT.' })
          if (f.scope !== undefined && f.scope !== 'change' && f.scope !== 'existing' && f.scope !== 'unknown')
            return err({ _tag: 'Configuration', message: 'Review finding scope must be change, existing, or unknown.' })
          if (f.suggestion !== undefined && (typeof f.suggestion !== 'string' || f.suggestion.length > 4_000 || f.suggestion.includes('```')))
            return err({ _tag: 'Configuration', message: 'Review finding suggestion must be a string up to 4000 chars without triple backticks.' })
          findings.push({
            summary: f.summary.trim(),
            proof: f.proof.trim(),
            ...(f.fix !== undefined ? { fix: f.fix.trim() } : {}),
            severity: f.severity as ReviewFindingSeverity,
            confidence: f.confidence,
            ...(cleanPath !== undefined ? { path: cleanPath } : {}),
            ...(f.line !== undefined ? { line: f.line } : {}),
            ...(f.side !== undefined ? { side: f.side } : {}),
            ...(f.scope !== undefined ? { scope: f.scope } : {}),
            ...(f.suggestion !== undefined ? { suggestion: f.suggestion } : {}),
          })
        }
      }

      return ok({
        type: 'post_review',
        prNumber: raw.prNumber,
        event: raw.event,
        body: rawBody,
        comments,
        ...(findings !== undefined ? { findings } : {}),
        ...(worth !== undefined ? { worth } : {}),
        ...(visionFit !== undefined ? { visionFit } : {}),
        ...(scopeFit !== undefined ? { scopeFit } : {}),
      })
    }
    case 'set_labels': {
      if (!isPositiveInt(raw.number))
        return err({ _tag: 'Configuration', message: 'set_labels requires a positive number.' })
      const parseLabels = (v: unknown): string[] | null => {
        if (v === undefined)
          return []
        if (!Array.isArray(v) || v.length > 50 || v.some(x => !isNonEmptyString(x, 64)))
          return null
        return v.map(x => (x as string).trim())
      }
      const add = parseLabels(raw.add)
      const remove = parseLabels(raw.remove)
      if (!add || !remove || (add.length === 0 && remove.length === 0))
        return err({ _tag: 'Configuration', message: 'set_labels requires non-empty add or remove labels.' })
      return ok({
        type: 'set_labels',
        number: raw.number,
        ...(add.length > 0 ? { add } : {}),
        ...(remove.length > 0 ? { remove } : {}),
      })
    }
    case 'propose_patch': {
      if (!isNonEmptyString(raw.title, 256) || typeof raw.body !== 'string' || raw.body.length > 65_536)
        return err({ _tag: 'Configuration', message: 'propose_patch requires title and body.' })
      if (!isNonEmptyString(raw.diff, 2 * 1024 * 1024))
        return err({ _tag: 'Configuration', message: 'propose_patch requires a non-empty unified diff up to 2MB.' })
      if (raw.branchName !== undefined && !isNonEmptyString(raw.branchName, 128))
        return err({ _tag: 'Configuration', message: 'propose_patch branchName must be a valid string.' })
      if (raw.draft !== undefined && typeof raw.draft !== 'boolean')
        return err({ _tag: 'Configuration', message: 'propose_patch draft must be boolean.' })
      if (raw.targetPrNumber !== undefined && !isPositiveInt(raw.targetPrNumber))
        return err({ _tag: 'Configuration', message: 'propose_patch targetPrNumber must be a positive integer.' })
      return ok({
        type: 'propose_patch',
        title: raw.title.trim(),
        body: raw.body,
        diff: raw.diff,
        ...(raw.branchName !== undefined ? { branchName: raw.branchName.trim() } : {}),
        ...(raw.draft !== undefined ? { draft: raw.draft } : {}),
        ...(raw.targetPrNumber !== undefined ? { targetPrNumber: raw.targetPrNumber } : {}),
      })
    }
    case 'create_issue': {
      if (!isNonEmptyString(raw.title, 256) || typeof raw.body !== 'string' || raw.body.length > 65_536)
        return err({ _tag: 'Configuration', message: 'create_issue requires title and body.' })
      let labels: string[] | undefined
      if (raw.labels !== undefined) {
        if (!Array.isArray(raw.labels) || raw.labels.length > 20 || raw.labels.some(x => !isNonEmptyString(x, 64)))
          return err({ _tag: 'Configuration', message: 'create_issue labels must be an array of strings.' })
        labels = raw.labels.map(x => (x as string).trim())
      }
      return ok({
        type: 'create_issue',
        title: raw.title.trim(),
        body: raw.body,
        ...(labels !== undefined ? { labels } : {}),
      })
    }
    case 'upsert_issue': {
      if (typeof raw.stateKey !== 'string')
        return err({ _tag: 'Configuration', message: 'upsert_issue requires a valid stateKey.' })
      const stateKey = normalizeStateKey(raw.stateKey)
      if (!isValidStateKey(stateKey))
        return err({ _tag: 'Configuration', message: 'upsert_issue requires a valid stateKey.' })
      if (!isNonEmptyString(raw.title, 256) || typeof raw.body !== 'string' || raw.body.length > 65_536)
        return err({ _tag: 'Configuration', message: 'upsert_issue requires title and body.' })
      if (raw.state !== undefined && raw.state !== 'open' && raw.state !== 'closed')
        return err({ _tag: 'Configuration', message: 'upsert_issue state must be open or closed.' })
      let labels: string[] | undefined
      if (raw.labels !== undefined) {
        if (!Array.isArray(raw.labels) || raw.labels.length > 20 || raw.labels.some(x => !isNonEmptyString(x, 64)))
          return err({ _tag: 'Configuration', message: 'upsert_issue labels must be an array of strings.' })
        labels = raw.labels.map(x => (x as string).trim())
      }
      return ok({
        type: 'upsert_issue',
        stateKey,
        title: raw.title.trim(),
        body: raw.body,
        ...(raw.state !== undefined ? { state: raw.state } : {}),
        ...(labels !== undefined ? { labels } : {}),
      })
    }
    case 'reply_review_comment': {
      if (!isPositiveInt(raw.prNumber))
        return err({ _tag: 'Configuration', message: 'reply_review_comment requires a positive prNumber.' })
      if (!isPositiveInt(raw.commentId, Number.MAX_SAFE_INTEGER))
        return err({ _tag: 'Configuration', message: 'reply_review_comment requires a positive commentId.' })
      if (!isNonEmptyString(raw.body, 65_536))
        return err({ _tag: 'Configuration', message: 'reply_review_comment requires a non-empty body up to 65536 chars.' })
      return ok({
        type: 'reply_review_comment',
        prNumber: raw.prNumber,
        commentId: raw.commentId,
        body: raw.body,
      })
    }
    case 'enable_auto_merge': {
      if (!isPositiveInt(raw.prNumber))
        return err({ _tag: 'Configuration', message: 'enable_auto_merge requires a positive prNumber.' })
      if (raw.mergeMethod !== undefined && raw.mergeMethod !== 'SQUASH' && raw.mergeMethod !== 'MERGE' && raw.mergeMethod !== 'REBASE')
        return err({ _tag: 'Configuration', message: 'enable_auto_merge mergeMethod must be SQUASH, MERGE, or REBASE.' })
      return ok({
        type: 'enable_auto_merge',
        prNumber: raw.prNumber,
        ...(raw.mergeMethod !== undefined ? { mergeMethod: raw.mergeMethod } : {}),
      })
    }
    case 'triage_issue': {
      if (!isPositiveInt(raw.issueNumber))
        return err({ _tag: 'Configuration', message: 'triage_issue requires a positive issueNumber.' })
      if (raw.outcome !== 'ready' && raw.outcome !== 'needs_info' && raw.outcome !== 'needs_spec' && raw.outcome !== 'duplicate')
        return err({ _tag: 'Configuration', message: 'triage_issue outcome must be ready, needs_info, needs_spec, or duplicate.' })
      if (raw.duplicateOf !== undefined && !isPositiveInt(raw.duplicateOf))
        return err({ _tag: 'Configuration', message: 'triage_issue duplicateOf must be a positive integer.' })
      let worth: ReviewWorthTier | undefined
      if (raw.worth !== undefined) {
        if (typeof raw.worth !== 'number' || !Number.isSafeInteger(raw.worth) || raw.worth < 0 || raw.worth > 5)
          return err({ _tag: 'Configuration', message: 'triage_issue worth must be an integer between 0 and 5.' })
        worth = raw.worth as ReviewWorthTier
      }
      let ease: ReviewWorthTier | undefined
      if (raw.ease !== undefined) {
        if (typeof raw.ease !== 'number' || !Number.isSafeInteger(raw.ease) || raw.ease < 0 || raw.ease > 5)
          return err({ _tag: 'Configuration', message: 'triage_issue ease must be an integer between 0 and 5.' })
        ease = raw.ease as ReviewWorthTier
      }
      let summary: string | undefined
      if (raw.summary !== undefined) {
        if (typeof raw.summary !== 'string' || raw.summary.length > 500)
          return err({ _tag: 'Configuration', message: 'triage_issue summary must be a string up to 500 chars.' })
        const trimmed = raw.summary.trim()
        if (trimmed.length > 0)
          summary = trimmed
      }
      let questions: string[] | undefined
      if (raw.questions !== undefined) {
        if (!Array.isArray(raw.questions) || raw.questions.length > 10 || raw.questions.some(x => !isNonEmptyString(x, 300)))
          return err({ _tag: 'Configuration', message: 'triage_issue questions must be an array of at most 10 non-empty strings up to 300 chars.' })
        questions = raw.questions.map(x => (x as string).trim())
      }
      let plan: string | undefined
      if (raw.plan !== undefined) {
        if (typeof raw.plan !== 'string' || raw.plan.length > 8_000)
          return err({ _tag: 'Configuration', message: 'triage_issue plan must be a string up to 8000 chars.' })
        const trimmed = raw.plan.trim()
        if (trimmed.length > 0)
          plan = trimmed
      }
      let labels: string[] | undefined
      if (raw.labels !== undefined) {
        if (!Array.isArray(raw.labels) || raw.labels.length > 20 || raw.labels.some(x => !isNonEmptyString(x, 64)))
          return err({ _tag: 'Configuration', message: 'triage_issue labels must be an array of at most 20 non-empty strings up to 64 chars.' })
        labels = raw.labels.map(x => (x as string).trim())
      }
      if (raw.showImplementCheckbox !== undefined && typeof raw.showImplementCheckbox !== 'boolean')
        return err({ _tag: 'Configuration', message: 'triage_issue showImplementCheckbox must be boolean.' })
      return ok({
        type: 'triage_issue',
        issueNumber: raw.issueNumber,
        outcome: raw.outcome,
        ...(raw.duplicateOf !== undefined ? { duplicateOf: raw.duplicateOf } : {}),
        ...(worth !== undefined ? { worth } : {}),
        ...(ease !== undefined ? { ease } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(questions !== undefined ? { questions } : {}),
        ...(plan !== undefined ? { plan } : {}),
        ...(labels !== undefined ? { labels } : {}),
        ...(raw.showImplementCheckbox !== undefined ? { showImplementCheckbox: raw.showImplementCheckbox } : {}),
      })
    }
    case 'update_pr': {
      if (!isPositiveInt(raw.prNumber))
        return err({ _tag: 'Configuration', message: 'update_pr requires a positive prNumber.' })
      let title: string | undefined
      if (raw.title !== undefined) {
        if (!isNonEmptyString(raw.title, 256) || /[\r\n\0]/.test(raw.title))
          return err({ _tag: 'Configuration', message: 'update_pr title must be a single-line non-empty string up to 256 chars.' })
        title = raw.title.trim()
      }
      let body: string | undefined
      if (raw.body !== undefined) {
        if (!isNonEmptyString(raw.body, 65_536))
          return err({ _tag: 'Configuration', message: 'update_pr body must be a non-empty string up to 65536 chars.' })
        body = raw.body
      }
      if (title === undefined && body === undefined)
        return err({ _tag: 'Configuration', message: 'update_pr requires at least one of title or body.' })
      return ok({
        type: 'update_pr',
        prNumber: raw.prNumber,
        ...(title !== undefined ? { title } : {}),
        ...(body !== undefined ? { body } : {}),
      })
    }
    default:
      return err({ _tag: 'Configuration', message: `Unsupported proposal type: ${raw.type}.` })
  }
}

export function parseJobSpec(raw: unknown): Result<JobSpec, TaskFailure> {
  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: 'Job spec must be a JSON object.' })

  if (typeof raw.id !== 'string' || !JOB_ID_PATTERN.test(raw.id))
    return err({ _tag: 'Configuration', message: 'Job id must be 4 to 128 alphanumeric, underscore, or hyphen characters.' })

  if (!isPlainObject(raw.repo))
    return err({ _tag: 'Configuration', message: 'Job spec requires a repo object.' })
  if (typeof raw.repo.owner !== 'string' || !OWNER_PATTERN.test(raw.repo.owner))
    return err({ _tag: 'Configuration', message: 'Invalid repo.owner.' })
  if (typeof raw.repo.name !== 'string' || !REPO_NAME_PATTERN.test(raw.repo.name) || ['.', '..'].includes(raw.repo.name))
    return err({ _tag: 'Configuration', message: 'Invalid repo.name.' })
  if (typeof raw.repo.headSha !== 'string' || !SHA_PATTERN.test(raw.repo.headSha))
    return err({ _tag: 'Configuration', message: 'Invalid repo.headSha.' })
  if (raw.repo.baseRef !== undefined && !isNonEmptyString(raw.repo.baseRef, 256))
    return err({ _tag: 'Configuration', message: 'Invalid repo.baseRef.' })
  if (raw.repo.prNumber !== undefined && !isPositiveInt(raw.repo.prNumber))
    return err({ _tag: 'Configuration', message: 'Invalid repo.prNumber.' })
  if (raw.repo.issueNumber !== undefined && !isPositiveInt(raw.repo.issueNumber))
    return err({ _tag: 'Configuration', message: 'Invalid repo.issueNumber.' })

  if (typeof raw.trigger !== 'string' || !VALID_TRIGGERS.has(raw.trigger as JobTrigger))
    return err({ _tag: 'Configuration', message: 'Invalid job trigger.' })
  if (typeof raw.trustTier !== 'string' || !VALID_TRUST_TIERS.has(raw.trustTier as TrustTier))
    return err({ _tag: 'Configuration', message: 'trustTier must be untrusted or trusted.' })
  if (!isNonEmptyString(raw.prompt, MAX_PROMPT_CHARS))
    return err({ _tag: 'Configuration', message: 'Job prompt must be a non-empty string.' })
  if (raw.snapshotUrl !== undefined && !isNonEmptyString(raw.snapshotUrl, 2048))
    return err({ _tag: 'Configuration', message: 'Invalid snapshotUrl.' })

  const backend = raw.backend ?? 'auto'
  if (typeof backend !== 'string' || !VALID_BACKENDS.has(backend as AgentBackend))
    return err({ _tag: 'Configuration', message: 'Invalid agent backend.' })
  if (raw.model !== undefined && !isNonEmptyString(raw.model, 128))
    return err({ _tag: 'Configuration', message: 'Invalid model.' })
  let modelTier: ModelTier | undefined
  if (raw.modelTier !== undefined) {
    if (typeof raw.modelTier !== 'string' || !VALID_MODEL_TIERS.has(raw.modelTier as ModelTier))
      return err({ _tag: 'Configuration', message: `Invalid modelTier. Expected one of: ${MODEL_TIERS.join(', ')}.` })
    modelTier = raw.modelTier as ModelTier
  }

  if (!Array.isArray(raw.allowedOutputs) || raw.allowedOutputs.length === 0 || raw.allowedOutputs.length > 10)
    return err({ _tag: 'Configuration', message: 'allowedOutputs must be a non-empty array of SafeOutputType.' })
  const allowedOutputs: SafeOutputType[] = []
  for (const item of raw.allowedOutputs) {
    if (typeof item !== 'string' || !VALID_SAFE_OUTPUTS.has(item as SafeOutputType))
      return err({ _tag: 'Configuration', message: `Unsupported allowedOutput: ${String(item)}.` })
    if (!allowedOutputs.includes(item as SafeOutputType))
      allowedOutputs.push(item as SafeOutputType)
  }

  if (!isPlainObject(raw.limits) || !isPositiveInt(raw.limits.timeoutSec, 7200))
    return err({ _tag: 'Configuration', message: 'limits.timeoutSec must be between 1 and 7200.' })
  if (raw.limits.maxTurns !== undefined && !isPositiveInt(raw.limits.maxTurns, 100))
    return err({ _tag: 'Configuration', message: 'limits.maxTurns must be between 1 and 100.' })
  if (raw.limits.maxVerifyRounds !== undefined && !isNonNegativeInt(raw.limits.maxVerifyRounds, 5))
    return err({ _tag: 'Configuration', message: 'limits.maxVerifyRounds must be between 0 and 5.' })

  if (raw.priority !== undefined && (typeof raw.priority !== 'number' || !Number.isSafeInteger(raw.priority) || raw.priority < -1000 || raw.priority > 1000))
    return err({ _tag: 'Configuration', message: 'priority must be an integer between -1000 and 1000.' })
  if (raw.idempotencyKey !== undefined && !isNonEmptyString(raw.idempotencyKey, 256))
    return err({ _tag: 'Configuration', message: 'Invalid idempotencyKey.' })
  if (raw.metadata !== undefined && (!isPlainObject(raw.metadata) || !isJsonValue(raw.metadata)))
    return err({ _tag: 'Configuration', message: 'metadata must be a JSON object.' })

  return ok({
    id: raw.id,
    repo: {
      owner: raw.repo.owner,
      name: raw.repo.name,
      headSha: raw.repo.headSha,
      ...(raw.repo.baseRef !== undefined ? { baseRef: raw.repo.baseRef } : {}),
      ...(raw.repo.prNumber !== undefined ? { prNumber: raw.repo.prNumber } : {}),
      ...(raw.repo.issueNumber !== undefined ? { issueNumber: raw.repo.issueNumber } : {}),
    },
    trigger: raw.trigger as JobTrigger,
    trustTier: raw.trustTier as TrustTier,
    prompt: raw.prompt,
    ...(raw.snapshotUrl !== undefined ? { snapshotUrl: raw.snapshotUrl } : {}),
    backend: backend as AgentBackend,
    ...(raw.model !== undefined ? { model: raw.model.trim() } : {}),
    ...(modelTier !== undefined ? { modelTier } : {}),
    allowedOutputs,
    limits: {
      timeoutSec: raw.limits.timeoutSec,
      ...(raw.limits.maxTurns !== undefined ? { maxTurns: raw.limits.maxTurns } : {}),
      ...(raw.limits.maxVerifyRounds !== undefined ? { maxVerifyRounds: raw.limits.maxVerifyRounds } : {}),
    },
    ...(raw.priority !== undefined ? { priority: raw.priority } : {}),
    ...(raw.idempotencyKey !== undefined ? { idempotencyKey: raw.idempotencyKey } : {}),
    ...(raw.metadata !== undefined ? { metadata: raw.metadata as JsonObject } : {}),
  })
}

export function parseJobEventPayload(raw: unknown): Result<JobEventPayload, TaskFailure> {
  if (!isPlainObject(raw) || typeof raw.type !== 'string')
    return err({ _tag: 'Configuration', message: 'Job event must be an object with string type.' })

  switch (raw.type) {
    case 'job.queued': {
      if (!isNonEmptyString(raw.repo, 256) || typeof raw.trigger !== 'string' || !VALID_TRIGGERS.has(raw.trigger as JobTrigger) || typeof raw.trustTier !== 'string' || !VALID_TRUST_TIERS.has(raw.trustTier as TrustTier))
        return err({ _tag: 'Configuration', message: 'Invalid job.queued event.' })
      return ok({ type: 'job.queued', repo: raw.repo, trigger: raw.trigger as JobTrigger, trustTier: raw.trustTier as TrustTier })
    }
    case 'job.claimed': {
      if (!isNonEmptyString(raw.daemonId, 128) || typeof raw.backend !== 'string' || !VALID_CONCRETE_BACKENDS.has(raw.backend as ConcreteAgentBackend))
        return err({ _tag: 'Configuration', message: 'Invalid job.claimed event.' })
      if (raw.model !== undefined && !isNonEmptyString(raw.model, 128))
        return err({ _tag: 'Configuration', message: 'Invalid job.claimed model.' })
      return ok({
        type: 'job.claimed',
        daemonId: raw.daemonId,
        backend: raw.backend as ConcreteAgentBackend,
        ...(raw.model !== undefined ? { model: raw.model } : {}),
      })
    }
    case 'agent.log': {
      if ((raw.stream !== 'thought' && raw.stream !== 'tool' && raw.stream !== 'text' && raw.stream !== 'system') || typeof raw.summary !== 'string' || raw.summary.length > 8192)
        return err({ _tag: 'Configuration', message: 'Invalid agent.log event.' })
      return ok({ type: 'agent.log', stream: raw.stream, summary: raw.summary })
    }
    case 'job.proposal': {
      if (!isPositiveInt(raw.round, 20))
        return err({ _tag: 'Configuration', message: 'job.proposal requires positive round.' })
      const proposal = parseSafeOutputProposal(raw.proposal)
      if (proposal._tag === 'Err')
        return proposal
      return ok({ type: 'job.proposal', round: raw.round, proposal: proposal.value })
    }
    case 'job.verify_result': {
      if (!isPositiveInt(raw.round, 20) || typeof raw.passed !== 'boolean' || typeof raw.outputTail !== 'string' || raw.outputTail.length > MAX_VERIFY_OUTPUT_CHARS)
        return err({ _tag: 'Configuration', message: 'Invalid job.verify_result event.' })
      return ok({ type: 'job.verify_result', round: raw.round, passed: raw.passed, outputTail: raw.outputTail })
    }
    case 'job.completed': {
      if (raw.status !== 'succeeded' && raw.status !== 'failed' && raw.status !== 'cancelled')
        return err({ _tag: 'Configuration', message: 'Invalid job.completed status.' })
      if (raw.message !== undefined && (typeof raw.message !== 'string' || raw.message.length > 4096))
        return err({ _tag: 'Configuration', message: 'Invalid job.completed message.' })
      let usage: Usage | undefined
      if (raw.usage !== undefined) {
        if (!isPlainObject(raw.usage) || !isNonNegativeInt(raw.usage.inputTokens) || !isNonNegativeInt(raw.usage.outputTokens))
          return err({ _tag: 'Configuration', message: 'Invalid usage object.' })
        if (raw.usage.cachedInputTokens !== undefined && !isNonNegativeInt(raw.usage.cachedInputTokens))
          return err({ _tag: 'Configuration', message: 'Invalid cachedInputTokens.' })
        if (raw.usage.costUsd !== null && raw.usage.costUsd !== undefined && (typeof raw.usage.costUsd !== 'number' || !Number.isFinite(raw.usage.costUsd)))
          return err({ _tag: 'Configuration', message: 'Invalid costUsd.' })
        usage = {
          inputTokens: raw.usage.inputTokens,
          outputTokens: raw.usage.outputTokens,
          ...(raw.usage.cachedInputTokens !== undefined ? { cachedInputTokens: raw.usage.cachedInputTokens } : {}),
          costUsd: typeof raw.usage.costUsd === 'number' ? raw.usage.costUsd : null,
        }
      }
      return ok({
        type: 'job.completed',
        status: raw.status,
        ...(raw.message !== undefined ? { message: raw.message } : {}),
        ...(usage !== undefined ? { usage } : {}),
      })
    }
    default:
      return err({ _tag: 'Configuration', message: `Unknown job event type: ${raw.type}.` })
  }
}

export function parseDaemonFrame(raw: unknown): Result<DaemonToRelayFrame, TaskFailure> {
  if (!isPlainObject(raw) || typeof raw._tag !== 'string')
    return err({ _tag: 'Configuration', message: 'Daemon frame must be an object with _tag.' })

  switch (raw._tag) {
    case 'DaemonHello': {
      if (raw.version !== 1 || !isNonEmptyString(raw.token, 4096) || !isNonEmptyString(raw.daemonId, 128) || !isPositiveInt(raw.maxConcurrency, 64))
        return err({ _tag: 'Configuration', message: 'Invalid DaemonHello frame.' })
      if (raw.hostname !== undefined && !isNonEmptyString(raw.hostname, 256))
        return err({ _tag: 'Configuration', message: 'Invalid DaemonHello hostname.' })
      const drivers = parseDriverStatuses(raw.drivers)
      if (drivers._tag === 'Err')
        return drivers
      return ok({
        _tag: 'DaemonHello',
        version: 1,
        token: raw.token,
        daemonId: raw.daemonId.trim(),
        ...(raw.hostname !== undefined ? { hostname: raw.hostname.trim() } : {}),
        maxConcurrency: raw.maxConcurrency,
        drivers: drivers.value,
      })
    }
    case 'DaemonEvent': {
      if (typeof raw.jobId !== 'string' || !JOB_ID_PATTERN.test(raw.jobId))
        return err({ _tag: 'Configuration', message: 'Invalid DaemonEvent jobId.' })
      const event = parseJobEventPayload(raw.event)
      if (event._tag === 'Err')
        return event
      return ok({ _tag: 'DaemonEvent', jobId: raw.jobId, event: event.value })
    }
    case 'DaemonPong': {
      if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts))
        return err({ _tag: 'Configuration', message: 'Invalid DaemonPong ts.' })
      return ok({ _tag: 'DaemonPong', ts: raw.ts })
    }
    default:
      return err({ _tag: 'Configuration', message: `Unsupported daemon frame: ${raw._tag}.` })
  }
}

export function parseClientFrame(raw: unknown): Result<ClientToRelayFrame, TaskFailure> {
  if (!isPlainObject(raw) || typeof raw._tag !== 'string')
    return err({ _tag: 'Configuration', message: 'Client frame must be an object with _tag.' })

  switch (raw._tag) {
    case 'ClientSubscribe': {
      if (typeof raw.jobId !== 'string' || !JOB_ID_PATTERN.test(raw.jobId) || !isNonNegativeInt(raw.afterSeq))
        return err({ _tag: 'Configuration', message: 'Invalid ClientSubscribe frame.' })
      if (raw.cancelOnDisconnect !== undefined && typeof raw.cancelOnDisconnect !== 'boolean')
        return err({ _tag: 'Configuration', message: 'ClientSubscribe cancelOnDisconnect must be boolean.' })
      return ok({
        _tag: 'ClientSubscribe',
        jobId: raw.jobId,
        afterSeq: raw.afterSeq,
        ...(raw.cancelOnDisconnect !== undefined ? { cancelOnDisconnect: raw.cancelOnDisconnect } : {}),
      })
    }
    case 'ClientVerifyResult': {
      if (typeof raw.jobId !== 'string' || !JOB_ID_PATTERN.test(raw.jobId) || !isPositiveInt(raw.round, 20) || typeof raw.passed !== 'boolean' || typeof raw.outputTail !== 'string' || raw.outputTail.length > MAX_VERIFY_OUTPUT_CHARS)
        return err({ _tag: 'Configuration', message: 'Invalid ClientVerifyResult frame.' })
      return ok({
        _tag: 'ClientVerifyResult',
        jobId: raw.jobId,
        round: raw.round,
        passed: raw.passed,
        outputTail: raw.outputTail,
      })
    }
    case 'ClientCancel': {
      if (typeof raw.jobId !== 'string' || !JOB_ID_PATTERN.test(raw.jobId) || !isNonEmptyString(raw.reason, 512))
        return err({ _tag: 'Configuration', message: 'Invalid ClientCancel frame.' })
      return ok({ _tag: 'ClientCancel', jobId: raw.jobId, reason: raw.reason })
    }
    case 'ClientPing': {
      if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts))
        return err({ _tag: 'Configuration', message: 'Invalid ClientPing ts.' })
      return ok({ _tag: 'ClientPing', ts: raw.ts })
    }
    default:
      return err({ _tag: 'Configuration', message: `Unsupported client frame: ${raw._tag}.` })
  }
}

export function isJsonSafe(value: unknown): value is JsonValue {
  return isJsonValue(value)
}
