import type { TrustTier } from '../../src/protocol.ts'
import type { Result } from '../../src/types.ts'
import { err, ok } from '../../src/types.ts'

export const DEFAULT_GITHUB_OIDC_ISSUER = 'https://token.actions.githubusercontent.com'
export const DEFAULT_GITHUB_OIDC_JWKS_URL = 'https://token.actions.githubusercontent.com/.well-known/jwks'

const CLOCK_SKEW_SECONDS = 30
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000
const JWKS_MIN_REFRESH_INTERVAL_MS = 10_000
const MAX_JWT_BYTES = 16_384
const REPOSITORY_PATTERN = /^[^/\s]+\/[^/\s]+$/

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })

export interface OidcPolicy {
  allowedOwners: ReadonlySet<string>
  allowedRepos: ReadonlySet<string>
  allowedWorkflowRefs?: ReadonlySet<string>
  allowedTrustedActors: readonly string[]
  audience: string
  issuer: string
  jwksUrl: string
}

export interface VerifiedOidcIdentity {
  _tag: 'Oidc'
  repository: string
  owner: string
  subject: string
  repositoryId?: string
  headRepositoryId?: string
  headRepository?: string
  workflowRef?: string
  eventName?: string
  actor?: string
  ref?: string
  headRef?: string
  baseRef?: string
  runId?: string
}

export type OidcVerifyError
  = | { _tag: 'InvalidToken', message: string }
    | { _tag: 'Forbidden', message: string }
    | { _tag: 'JwksUnavailable', message: string }

interface JwksCacheEntry {
  keys: JsonWebKeyWithKid[]
  fetchedAtMs: number
}

interface JsonWebKeyWithKid extends JsonWebKey {
  kid: string
  kty: 'RSA'
}

export interface VerifyOidcJwtOptions {
  token: string
  policy: OidcPolicy
  fetch?: typeof globalThis.fetch
  nowMs?: () => number
  cache?: Map<string, JwksCacheEntry>
}

const defaultJwksCache = new Map<string, JwksCacheEntry>()

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function parseCsvSet(raw: string | undefined): Set<string> {
  const result = new Set<string>()
  if (!raw)
    return result
  for (const part of raw.split(',')) {
    const trimmed = part.trim().toLowerCase()
    if (trimmed)
      result.add(trimmed)
  }
  return result
}

function optionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string')
    return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function buildOidcPolicy(options: {
  allowedOwners?: string
  allowedRepos?: string
  allowedWorkflowRefs?: string
  allowedTrustedActors?: string
  audience?: string
  requestOrigin: string
  issuer?: string
  jwksUrl?: string
}): OidcPolicy | null {
  const allowedOwners = parseCsvSet(options.allowedOwners)
  const allowedRepos = parseCsvSet(options.allowedRepos)
  if (allowedOwners.size === 0 && allowedRepos.size === 0)
    return null
  const allowedWorkflowRefs = parseCsvSet(options.allowedWorkflowRefs)
  const allowedTrustedActors = [...parseCsvSet(options.allowedTrustedActors)]
  const audience = options.audience?.trim() || options.requestOrigin
  const issuer = options.issuer?.trim() || DEFAULT_GITHUB_OIDC_ISSUER
  const jwksUrl = options.jwksUrl?.trim() || DEFAULT_GITHUB_OIDC_JWKS_URL
  return {
    allowedOwners,
    allowedRepos,
    ...(allowedWorkflowRefs.size > 0 ? { allowedWorkflowRefs } : {}),
    allowedTrustedActors,
    audience,
    issuer,
    jwksUrl,
  }
}

function isAllowedTrustedActor(actor: string, policy: OidcPolicy): boolean {
  return policy.allowedTrustedActors.some(allowed => allowed.toLowerCase() === actor)
}

function isForkIdentity(identity: VerifiedOidcIdentity): boolean {
  // Guard against cross-repo fork head refs (for example "stranger:branch") when owner differs.
  if (identity.headRef && identity.headRef.includes(':')) {
    const headOwner = identity.headRef.split(':')[0]?.trim().toLowerCase()
    if (headOwner && headOwner !== identity.owner.toLowerCase())
      return true
  }
  if (identity.headRepository !== undefined && identity.headRepository.trim().toLowerCase() !== identity.repository.toLowerCase())
    return true
  if (identity.headRepositoryId !== undefined && (!identity.repositoryId || identity.headRepositoryId !== identity.repositoryId))
    return true
  return false
}

export function deriveMaxTrustTier(identity: VerifiedOidcIdentity, policy: OidcPolicy): TrustTier {
  const eventName = identity.eventName?.trim().toLowerCase()
  if (eventName === 'schedule')
    return 'trusted'

  // Fork-exposed pull_request_target and workflow_run must never escalate to trusted via OIDC claims alone
  // because GitHub's OIDC JWT does not carry a verified workflow_run.head_repository claim for fork provenance.
  if (eventName === 'pull_request_target' || eventName === 'workflow_run')
    return 'untrusted'

  const actor = identity.actor?.trim().toLowerCase()
  if (eventName === 'workflow_dispatch' || eventName === 'release') {
    if (policy.allowedTrustedActors.length === 0)
      return 'trusted'
    return actor !== undefined && isAllowedTrustedActor(actor, policy)
      ? 'trusted'
      : 'untrusted'
  }

  if (eventName === 'issues' || eventName === 'issue_comment' || eventName === 'pull_request_review_comment') {
    if (!actor || isForkIdentity(identity))
      return 'untrusted'
    if (policy.allowedTrustedActors.length > 0)
      return isAllowedTrustedActor(actor, policy) ? 'trusted' : 'untrusted'
    return actor === identity.owner.toLowerCase() ? 'trusted' : 'untrusted'
  }

  if (!eventName || !actor || policy.allowedTrustedActors.length === 0)
    return 'untrusted'

  if (!isAllowedTrustedActor(actor, policy))
    return 'untrusted'

  if (isForkIdentity(identity))
    return 'untrusted'

  return 'trusted'
}

const WORKFLOW_REF_SHA_PATTERN = /^[0-9a-f]{40}$/

function isAllowedPrefixWorkflowRefSuffix(suffix: string): boolean {
  if (suffix.startsWith('refs/pull/'))
    return false
  return (suffix.startsWith('refs/heads/') && suffix.length > 'refs/heads/'.length)
    || (suffix.startsWith('refs/tags/') && suffix.length > 'refs/tags/'.length)
    || WORKFLOW_REF_SHA_PATTERN.test(suffix)
}

function workflowRefMatches(workflowRef: string, allowedRefs: ReadonlySet<string>): boolean {
  const normalized = workflowRef.toLowerCase()
  for (const allowed of allowedRefs) {
    if (allowed.endsWith('@')) {
      if (normalized.startsWith(allowed) && isAllowedPrefixWorkflowRefSuffix(normalized.slice(allowed.length)))
        return true
      continue
    }
    if (normalized === allowed)
      return true
  }
  return false
}

export function looksLikeJwt(token: string): boolean {
  if (token.length === 0 || token.length > MAX_JWT_BYTES)
    return false
  const parts = token.split('.')
  return parts.length === 3 && parts.every(part => part.length > 0 && /^[\w-]+$/.test(part))
}

function decodeBase64Url(segment: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[\w-]+$/.test(segment))
    return null
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/')
  const padLength = (4 - (padded.length % 4)) % 4
  const base64 = `${padded}${'='.repeat(padLength)}`
  try {
    const binary = atob(base64)
    const bytes = new Uint8Array(new ArrayBuffer(binary.length))
    for (let i = 0; i < binary.length; i++)
      bytes[i] = binary.charCodeAt(i)
    return bytes
  }
  catch {
    return null
  }
}

function decodeJwtJson(segment: string): Record<string, unknown> | null {
  const bytes = decodeBase64Url(segment)
  if (!bytes)
    return null
  try {
    const parsed: unknown = JSON.parse(textDecoder.decode(bytes))
    return isPlainRecord(parsed) ? parsed : null
  }
  catch {
    return null
  }
}

function audienceMatches(claim: unknown, expected: string): boolean {
  if (typeof claim === 'string')
    return claim === expected
  if (Array.isArray(claim))
    return claim.some(item => typeof item === 'string' && item === expected)
  return false
}

function isAllowedJwksUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    const loopback = parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
    return (parsed.protocol === 'https:' || loopback) && !parsed.username && !parsed.password
  }
  catch {
    return false
  }
}

async function fetchJwksKeys(
  jwksUrl: string,
  fetchFn: typeof globalThis.fetch,
): Promise<Result<JsonWebKeyWithKid[], OidcVerifyError>> {
  if (!isAllowedJwksUrl(jwksUrl))
    return err({ _tag: 'JwksUnavailable', message: 'OIDC JWKS URL must use HTTPS or loopback HTTP.' })

  let response: Response
  try {
    response = await fetchFn(jwksUrl, {
      method: 'GET',
      headers: {
        'accept': 'application/json',
        'user-agent': 'pulld-relay',
      },
      // Cloudflare Workers fetch rejects redirect: 'error'; use 'manual' and reject 3xx responses explicitly.
      redirect: 'manual',
    })
  }
  catch (cause) {
    const detail = cause instanceof Error && cause.message ? ` (${cause.message})` : ''
    return err({ _tag: 'JwksUnavailable', message: `Failed to fetch OIDC signing keys${detail}.` })
  }

  if (response.status >= 300 && response.status < 400)
    return err({ _tag: 'JwksUnavailable', message: `OIDC JWKS endpoint redirected unexpectedly (HTTP ${response.status}).` })

  if (!response.ok)
    return err({ _tag: 'JwksUnavailable', message: `OIDC JWKS endpoint returned HTTP ${response.status}.` })

  let parsed: unknown
  try {
    parsed = await response.json()
  }
  catch {
    return err({ _tag: 'JwksUnavailable', message: 'OIDC JWKS endpoint returned invalid JSON.' })
  }

  if (!isPlainRecord(parsed) || !Array.isArray(parsed.keys))
    return err({ _tag: 'JwksUnavailable', message: 'OIDC JWKS payload is missing a keys array.' })

  const keys: JsonWebKeyWithKid[] = []
  for (const item of parsed.keys) {
    if (isPlainRecord(item) && typeof item.kid === 'string' && item.kty === 'RSA')
      keys.push({ ...item, kid: item.kid, kty: 'RSA' } as unknown as JsonWebKeyWithKid)
  }
  return ok(keys)
}

async function resolveSigningKey(
  jwksUrl: string,
  kid: string,
  fetchFn: typeof globalThis.fetch,
  nowMs: number,
  cache: Map<string, JwksCacheEntry>,
): Promise<Result<JsonWebKeyWithKid | null, OidcVerifyError>> {
  const existing = cache.get(jwksUrl)
  const fresh = existing && (nowMs - existing.fetchedAtMs) < JWKS_CACHE_TTL_MS
  if (fresh) {
    const match = existing.keys.find(key => key.kid === kid)
    if (match)
      return ok(match)
    if (nowMs - existing.fetchedAtMs < JWKS_MIN_REFRESH_INTERVAL_MS)
      return ok(null)
  }

  const fetched = await fetchJwksKeys(jwksUrl, fetchFn)
  if (fetched._tag === 'Err')
    return fetched

  cache.set(jwksUrl, { keys: fetched.value, fetchedAtMs: nowMs })
  return ok(fetched.value.find(key => key.kid === kid) ?? null)
}

export async function verifyGitHubOidcJwt(options: VerifyOidcJwtOptions): Promise<Result<VerifiedOidcIdentity, OidcVerifyError>> {
  if (!looksLikeJwt(options.token))
    return err({ _tag: 'InvalidToken', message: 'Bearer token is not a valid JWT.' })

  const [headerSeg, payloadSeg, signatureSeg] = options.token.split('.') as [string, string, string]
  const header = decodeJwtJson(headerSeg)
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid.trim())
    return err({ _tag: 'InvalidToken', message: 'OIDC JWT header must specify alg RS256 and a kid.' })

  const payload = decodeJwtJson(payloadSeg)
  if (!payload)
    return err({ _tag: 'InvalidToken', message: 'OIDC JWT payload must be a JSON object.' })

  const signature = decodeBase64Url(signatureSeg)
  if (!signature || signature.byteLength === 0)
    return err({ _tag: 'InvalidToken', message: 'OIDC JWT signature is invalid base64url.' })

  const nowMs = (options.nowMs ?? Date.now)()
  const nowSec = Math.floor(nowMs / 1000)

  if (payload.iss !== options.policy.issuer)
    return err({ _tag: 'InvalidToken', message: 'OIDC JWT issuer does not match expected issuer.' })

  if (!audienceMatches(payload.aud, options.policy.audience))
    return err({ _tag: 'InvalidToken', message: 'OIDC JWT audience does not match this relay.' })

  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp))
    return err({ _tag: 'InvalidToken', message: 'OIDC JWT is missing a valid exp claim.' })
  if (nowSec >= payload.exp + CLOCK_SKEW_SECONDS)
    return err({ _tag: 'InvalidToken', message: 'OIDC JWT has expired.' })

  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf))
      return err({ _tag: 'InvalidToken', message: 'OIDC JWT has an invalid nbf claim.' })
    if (nowSec + CLOCK_SKEW_SECONDS < payload.nbf)
      return err({ _tag: 'InvalidToken', message: 'OIDC JWT is not yet valid.' })
  }

  if (payload.iat !== undefined) {
    if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat))
      return err({ _tag: 'InvalidToken', message: 'OIDC JWT has an invalid iat claim.' })
    if (payload.iat > nowSec + CLOCK_SKEW_SECONDS)
      return err({ _tag: 'InvalidToken', message: 'OIDC JWT issued-at timestamp is in the future.' })
  }

  if (typeof payload.repository !== 'string' || !REPOSITORY_PATTERN.test(payload.repository))
    return err({ _tag: 'InvalidToken', message: 'OIDC JWT is missing a valid repository claim.' })

  const repository = payload.repository
  const [repoOwner] = repository.split('/') as [string, string]
  const claimedOwner = typeof payload.repository_owner === 'string' ? payload.repository_owner : ''
  if (!claimedOwner || claimedOwner.toLowerCase() !== repoOwner.toLowerCase())
    return err({ _tag: 'InvalidToken', message: 'OIDC JWT repository_owner does not match repository.' })

  const subject = typeof payload.sub === 'string' && payload.sub.trim() ? payload.sub : ''
  if (!subject)
    return err({ _tag: 'InvalidToken', message: 'OIDC JWT is missing a subject claim.' })

  const fetchFn = options.fetch ?? globalThis.fetch
  const cache = options.cache ?? defaultJwksCache
  const keyResult = await resolveSigningKey(options.policy.jwksUrl, header.kid, fetchFn, nowMs, cache)
  if (keyResult._tag === 'Err')
    return keyResult
  if (!keyResult.value)
    return err({ _tag: 'InvalidToken', message: 'OIDC JWT signing key was not found in JWKS.' })

  const jwk = keyResult.value
  if ((jwk.use !== undefined && jwk.use !== 'sig') || (jwk.alg !== undefined && jwk.alg !== 'RS256'))
    return err({ _tag: 'InvalidToken', message: 'OIDC JWK is not valid for RS256 signature verification.' })

  let cryptoKey: CryptoKey
  try {
    cryptoKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    )
  }
  catch {
    return err({ _tag: 'InvalidToken', message: 'Failed to import OIDC RSA public key.' })
  }

  const signingInput = textEncoder.encode(`${headerSeg}.${payloadSeg}`)
  const verified = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    signature,
    signingInput,
  )
  if (!verified)
    return err({ _tag: 'InvalidToken', message: 'OIDC JWT signature verification failed.' })

  const repoLower = repository.toLowerCase()
  const ownerLower = claimedOwner.toLowerCase()
  const allowed = options.policy.allowedRepos.has(repoLower) || options.policy.allowedOwners.has(ownerLower)
  if (!allowed)
    return err({ _tag: 'Forbidden', message: `Repository ${repository} is not authorized to use this relay.` })

  const workflowRef = optionalNonEmptyString(payload.job_workflow_ref)

  if (options.policy.allowedWorkflowRefs && options.policy.allowedWorkflowRefs.size > 0) {
    if (!workflowRef || !workflowRefMatches(workflowRef, options.policy.allowedWorkflowRefs))
      return err({ _tag: 'Forbidden', message: 'OIDC job_workflow_ref is not authorized to use this relay.' })
  }

  const repositoryId = typeof payload.repository_id === 'number' && Number.isSafeInteger(payload.repository_id)
    ? String(payload.repository_id)
    : optionalNonEmptyString(payload.repository_id)
  const headRepositoryId = typeof payload.head_repository_id === 'number' && Number.isSafeInteger(payload.head_repository_id)
    ? String(payload.head_repository_id)
    : optionalNonEmptyString(payload.head_repository_id)
  const headRepository = optionalNonEmptyString(payload.head_repository)
  const eventName = optionalNonEmptyString(payload.event_name)
  const actor = optionalNonEmptyString(payload.actor)
  const ref = optionalNonEmptyString(payload.ref)
  const headRef = optionalNonEmptyString(payload.head_ref)
  const baseRef = optionalNonEmptyString(payload.base_ref)
  const runId = typeof payload.run_id === 'number' && Number.isSafeInteger(payload.run_id)
    ? String(payload.run_id)
    : optionalNonEmptyString(payload.run_id)

  return ok({
    _tag: 'Oidc',
    repository,
    owner: claimedOwner,
    subject,
    ...(repositoryId !== undefined ? { repositoryId } : {}),
    ...(headRepositoryId !== undefined ? { headRepositoryId } : {}),
    ...(headRepository !== undefined ? { headRepository } : {}),
    ...(workflowRef !== undefined ? { workflowRef } : {}),
    ...(eventName !== undefined ? { eventName } : {}),
    ...(actor !== undefined ? { actor } : {}),
    ...(ref !== undefined ? { ref } : {}),
    ...(headRef !== undefined ? { headRef } : {}),
    ...(baseRef !== undefined ? { baseRef } : {}),
    ...(runId !== undefined ? { runId } : {}),
  })
}
