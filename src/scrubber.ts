import type { SafeOutputProposal } from './protocol.ts'

export interface ScrubberOptions {
  /** Extra host-specific paths, usernames, or internal hostnames to redact. */
  privateDetails?: readonly string[]
}

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/(x-access-token:)[^@\s]+(@)/gi, '$1***$2'],
  [/\b(gh[pousr]_)[A-Za-z0-9]{16,}\b/g, '$1***'],
  [/\b(github_pat_)\w{16,}\b/g, '$1***'],
  [/\b(sk-ant-[\w-]{8,})\b/g, 'sk-ant-***'],
  [/\b(sk-proj-[\w-]{8,})\b/g, 'sk-proj-***'],
  [/\b(sk-)[\w-]{16,}\b/g, '$1***'],
  [/\b(Bearer\s+)[\w.-]{16,}\b/gi, '$1***'],
  [/\b(eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,})\b/g, '[REDACTED_JWT]'],
  [/("?(?:access_token|refresh_token|oauth_token|api_key|private_key|client_secret)"?\s*[:=]\s*"?)([^"\s,}]{12,})("?)/gi, '$1***$3'],
]

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Redacts credentials, tokens, PEM keys, JWTs, and optional host-private paths/hostnames
 * before any text leaves the daemon or reaches GitHub.
 */
export function redactSecrets(input: string, options: ScrubberOptions = {}): string {
  let out = input
  for (const [pattern, replacement] of SECRET_PATTERNS)
    out = out.replace(pattern, replacement)

  if (options.privateDetails && options.privateDetails.length > 0) {
    for (const detail of options.privateDetails) {
      const trimmed = detail.trim()
      if (trimmed.length < 4)
        continue
      out = out.replace(new RegExp(escapeRegex(trimmed), 'gi'), '[REDACTED_PRIVATE]')
    }
  }
  return out
}

const PULLD_MARKER_PATTERN = /<!--\s*pulld:(?:state|overview|finding|reviewed-sha|idempotency|action|dismissed|triage):[^>]*-->/gi

function stripStateMarkers(input: string): string {
  let out = input
  let next = out.replace(PULLD_MARKER_PATTERN, '')
  while (next !== out) {
    out = next
    next = out.replace(PULLD_MARKER_PATTERN, '')
  }
  return out
}

export function scrubProposal(proposal: SafeOutputProposal, options: ScrubberOptions = {}): SafeOutputProposal {
  const clean = (s: string) => redactSecrets(s, options)
  const cleanBody = (s: string) => stripStateMarkers(clean(s))
  switch (proposal.type) {
    case 'comment':
      return { ...proposal, body: cleanBody(proposal.body) }
    case 'post_review':
      return {
        ...proposal,
        body: cleanBody(proposal.body),
        comments: proposal.comments.map(c => ({ ...c, body: cleanBody(c.body) })),
        ...(proposal.findings !== undefined
          ? {
              findings: proposal.findings.map(f => ({
                ...f,
                summary: cleanBody(f.summary),
                proof: cleanBody(f.proof),
                ...(f.fix !== undefined ? { fix: cleanBody(f.fix) } : {}),
                ...(f.suggestion !== undefined ? { suggestion: cleanBody(f.suggestion) } : {}),
              })),
            }
          : {}),
      }
    case 'set_labels':
      return proposal
    case 'propose_patch':
      return {
        ...proposal,
        title: clean(proposal.title),
        body: cleanBody(proposal.body),
        diff: clean(proposal.diff),
      }
    case 'create_issue':
      return {
        ...proposal,
        title: clean(proposal.title),
        body: cleanBody(proposal.body),
      }
    case 'upsert_issue':
      return {
        ...proposal,
        title: clean(proposal.title),
        body: cleanBody(proposal.body),
      }
    case 'reply_review_comment':
      return {
        ...proposal,
        body: cleanBody(proposal.body),
      }
    case 'enable_auto_merge':
      return proposal
    case 'triage_issue':
      return {
        ...proposal,
        ...(proposal.summary !== undefined ? { summary: cleanBody(proposal.summary) } : {}),
        ...(proposal.questions !== undefined ? { questions: proposal.questions.map(cleanBody) } : {}),
        ...(proposal.plan !== undefined ? { plan: cleanBody(proposal.plan) } : {}),
      }
    case 'update_pr':
      return {
        ...proposal,
        ...(proposal.title !== undefined ? { title: clean(proposal.title) } : {}),
        ...(proposal.body !== undefined ? { body: cleanBody(proposal.body) } : {}),
      }
  }
}

export function truncateOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars)
    return text
  const suffix = '\n...[truncated]'
  return `${text.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`
}
