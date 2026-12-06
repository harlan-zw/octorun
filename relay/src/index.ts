import type {
  AgentBackend,
  ClientToRelayFrame,
  DaemonDriverStatus,
  DaemonStatus,
  DaemonToRelayFrame,
  JobEvent,
  JobEventPayload,
  JobSpec,
  JobState,
  JobSummary,
  JobTrigger,
  RelayToClientFrame,
  RelayToDaemonFrame,
  TrustTier,
} from '../../src/protocol.ts'
import type { JsonObject, JsonValue, Result } from '../../src/types.ts'
import type { OidcPolicy, VerifiedOidcIdentity } from './oidc.ts'
import { DurableObject } from 'cloudflare:workers'
import {
  clampAllowedOutputsForTrustTier,
  MAX_SNAPSHOT_BYTES,
  parseClientFrame,
  parseDaemonFrame,
  parseDriverStatuses,
  parseJobEventPayload,
  parseJobSpec,
  PROTOCOL_VERSION,
  SNAPSHOT_TTL_MS,
} from '../../src/protocol.ts'
import { err, isPlainObject, ok } from '../../src/types.ts'
import { buildOidcPolicy, deriveMaxTrustTier, looksLikeJwt, verifyGitHubOidcJwt } from './oidc.ts'

export type {
  AgentBackend,
  ClientToRelayFrame,
  DaemonDriverStatus,
  DaemonStatus,
  DaemonToRelayFrame,
  JobEvent,
  JobEventPayload,
  JobSpec,
  JobState,
  JobSummary,
  RelayToClientFrame,
  RelayToDaemonFrame,
  TrustTier,
} from '../../src/protocol.ts'
export type { JsonObject, JsonValue, Result } from '../../src/types.ts'

export interface Env {
  BRIDGE_RELAY: DurableObjectNamespace<BridgeRelay>
  SNAPSHOTS?: R2Bucket
  PULLD_DAEMON_TOKEN?: string
  PULLD_BRIDGE_SECRET?: string
  PULLD_OIDC_ALLOWED_OWNERS?: string
  PULLD_OIDC_ALLOWED_REPOS?: string
  PULLD_OIDC_ALLOWED_WORKFLOW_REFS?: string
  PULLD_OIDC_ALLOWED_TRUSTED_ACTORS?: string
  PULLD_OIDC_AUDIENCE?: string
  PULLD_OIDC_ISSUER?: string
  PULLD_OIDC_JWKS_URL?: string
}

type DaemonSocketAttachment
  = | {
    role: 'daemon'
    authenticated: false
    pool: string
  }
  | {
    role: 'daemon'
    authenticated: true
    pool: string
    daemonId: string
    hostname?: string
    maxConcurrency: number
    drivers: DaemonDriverStatus[]
    connectedAt: number
  }

type AuthenticatedDaemonAttachment = Extract<DaemonSocketAttachment, { authenticated: true }>

interface ClientSocketAttachment {
  role: 'client'
  authenticated: true
  authKind: 'secret' | 'oidc'
  repo?: string
  jobId?: string
  cancelOnDisconnect: boolean
}

type SocketAttachment = DaemonSocketAttachment | ClientSocketAttachment

type CallerIdentity
  = | { _tag: 'BridgeSecret' }
    | { _tag: 'Oidc', identity: VerifiedOidcIdentity, policy: OidcPolicy }

type ReadBodyError
  = | { _tag: 'PayloadTooLarge' }
    | { _tag: 'InvalidJson', message: string }
    | { _tag: 'ReadFailed', message: string }

interface DaemonCandidate {
  readonly socket: WebSocket
  readonly attachment: AuthenticatedDaemonAttachment
}

interface JobRow extends Record<string, SqlStorageValue> {
  id: string
  repo: string
  trigger: string
  trust_tier: string
  backend: string
  state: string
  daemon_id: string | null
  spec_json: string
  created_at: number
  updated_at: number
  last_seq: number
}

interface EventRow extends Record<string, SqlStorageValue> {
  job_id: string
  seq: number
  ts: number
  payload_json: string
}

interface SnapshotChunkRow extends Record<string, SqlStorageValue> {
  chunk_index: number
  data: ArrayBuffer
  content_type: string
  repo: string | null
  expires_at: number
}

interface CountRow extends Record<string, SqlStorageValue> {
  count: number
}

interface DaemonActiveRow extends Record<string, SqlStorageValue> {
  daemon_id: string
  count: number
}

interface MinTsRow extends Record<string, SqlStorageValue> {
  min_ts: number | null
}

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024
const SNAPSHOT_CHUNK_BYTES = 512 * 1024
const COMPLETED_JOB_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_POOL_NAME = 'default'
const POOL_NAME_PATTERN = /^[\w.-]{1,64}$/
const ID_PATTERN = /^[\w-]{4,128}$/
const SNAPSHOT_ROUTE_PATTERN = /^\/v1\/snapshots\/([^/]+)$/
const JOB_CANCEL_ROUTE_PATTERN = /^\/v1\/jobs\/([^/]+)\/cancel$/
const UNAUTHORIZED_CLOSE_CODE = 4001
const MAX_PS_JOBS = 200

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function isTerminalState(state: string): state is 'succeeded' | 'failed' | 'cancelled' {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled'
}

function isKnownRoute(pathname: string): boolean {
  if (
    pathname === '/health'
    || pathname === '/v1/ps'
    || pathname === '/v1/jobs'
    || pathname === '/ws/daemon'
    || pathname === '/ws/client'
  ) {
    return true
  }
  return SNAPSHOT_ROUTE_PATTERN.test(pathname) || JOB_CANCEL_ROUTE_PATTERN.test(pathname)
}

function parsePoolName(raw: string | null): Result<string, string> {
  if (raw === null)
    return ok(DEFAULT_POOL_NAME)
  const trimmed = raw.trim()
  if (trimmed.length === 0)
    return ok(DEFAULT_POOL_NAME)
  if (!POOL_NAME_PATTERN.test(trimmed))
    return err('Invalid pool name. Use 1 to 64 letters, digits, dots, underscores, or hyphens.')
  return ok(trimmed)
}

function parseBearerToken(header: string | null): string | null {
  if (!header)
    return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1] ?? null
}

function daemonSecret(env: Env): string {
  return env.PULLD_DAEMON_TOKEN?.trim() || env.PULLD_BRIDGE_SECRET?.trim() || ''
}

async function timingSafeTokenEqual(provided: string, expected: string): Promise<boolean> {
  if (expected.length === 0)
    return false
  const [aBuf, bBuf] = await Promise.all([
    crypto.subtle.digest('SHA-256', textEncoder.encode(provided)),
    crypto.subtle.digest('SHA-256', textEncoder.encode(expected)),
  ])
  const a = new Uint8Array(aBuf)
  const b = new Uint8Array(bBuf)
  let diff = a.length ^ b.length
  for (let i = 0; i < a.length; i++)
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  return diff === 0
}

function toUint8Array(blob: unknown): Uint8Array {
  if (blob instanceof Uint8Array)
    return blob
  if (blob instanceof ArrayBuffer)
    return new Uint8Array(blob)
  if (ArrayBuffer.isView(blob))
    return new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength)
  return new Uint8Array(0)
}

function aggregateDrivers(lists: Iterable<readonly DaemonDriverStatus[]>): DaemonDriverStatus[] {
  const byKey = new Map<string, DaemonDriverStatus>()
  for (const list of lists) {
    for (const driver of list) {
      const key = `${driver.kind}:${driver.id}`
      const existing = byKey.get(key)
      if (!existing || (!existing.ready && driver.ready))
        byKey.set(key, driver)
    }
  }
  return [...byKey.values()]
}

function driverStatusToJson(driver: DaemonDriverStatus): JsonObject {
  return {
    kind: driver.kind,
    id: driver.id,
    ready: driver.ready,
    ...(driver.detail !== undefined ? { detail: driver.detail } : {}),
  }
}

function jobRowToSummary(row: JobRow): JobSummary {
  return {
    id: row.id,
    repo: row.repo,
    trigger: row.trigger as JobTrigger,
    trustTier: row.trust_tier as TrustTier,
    backend: row.backend as AgentBackend,
    state: row.state as JobState,
    ...(row.daemon_id !== null ? { daemonId: row.daemon_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastSeq: row.last_seq,
  }
}

function parseSocketAttachment(raw: unknown): SocketAttachment | null {
  if (!isPlainObject(raw))
    return null
  if (raw.role === 'daemon') {
    const pool = isNonEmptyString(raw.pool) ? raw.pool : DEFAULT_POOL_NAME
    if (raw.authenticated !== true)
      return { role: 'daemon', authenticated: false, pool }
    if (
      !isNonEmptyString(raw.daemonId)
      || !isPositiveInt(raw.maxConcurrency)
      || typeof raw.connectedAt !== 'number'
      || !Number.isFinite(raw.connectedAt)
    ) {
      return { role: 'daemon', authenticated: false, pool }
    }
    const parsedDrivers = raw.drivers !== undefined ? parseDriverStatuses(raw.drivers) : null
    const drivers: DaemonDriverStatus[] = parsedDrivers && parsedDrivers._tag === 'Ok' ? parsedDrivers.value : []
    return {
      role: 'daemon',
      authenticated: true,
      pool,
      daemonId: raw.daemonId,
      ...(isNonEmptyString(raw.hostname) ? { hostname: raw.hostname } : {}),
      maxConcurrency: raw.maxConcurrency,
      drivers,
      connectedAt: raw.connectedAt,
    }
  }
  if (raw.role === 'client' && raw.authenticated === true) {
    const authKind = raw.authKind === 'oidc' ? 'oidc' : 'secret'
    return {
      role: 'client',
      authenticated: true,
      authKind,
      ...(isNonEmptyString(raw.repo) ? { repo: raw.repo } : {}),
      ...(isNonEmptyString(raw.jobId) ? { jobId: raw.jobId } : {}),
      cancelOnDisconnect: raw.cancelOnDisconnect === true,
    }
  }
  return null
}

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Result<Uint8Array<ArrayBuffer>, ReadBodyError>> {
  const contentLengthHeader = request.headers.get('content-length')
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes)
      return err({ _tag: 'PayloadTooLarge' })
  }

  if (!request.body)
    return ok(new Uint8Array(new ArrayBuffer(0)))

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        // Cancel remaining body stream when payload exceeds limit; cancel errors are ignorable.
        await reader.cancel().catch(() => {})
        return err({ _tag: 'PayloadTooLarge' })
      }
      chunks.push(value)
    }
  }
  catch (cause) {
    return err({
      _tag: 'ReadFailed',
      message: cause instanceof Error ? cause.message : 'Failed to read request body.',
    })
  }
  finally {
    reader.releaseLock()
  }

  const combined = new Uint8Array(new ArrayBuffer(totalBytes))
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return ok(combined)
}

async function readBoundedJsonObject(request: Request, maxBytes: number): Promise<Result<JsonObject, ReadBodyError>> {
  if (!request.body)
    return err({ _tag: 'InvalidJson', message: 'Request body is required.' })

  const bytesResult = await readBoundedBytes(request, maxBytes)
  if (bytesResult._tag === 'Err')
    return bytesResult

  let parsed: unknown
  try {
    parsed = JSON.parse(textDecoder.decode(bytesResult.value))
  }
  catch {
    return err({ _tag: 'InvalidJson', message: 'Request body must be valid JSON.' })
  }

  if (!isPlainObject(parsed))
    return err({ _tag: 'InvalidJson', message: 'Request body must be a JSON object.' })

  return ok(parsed as JsonObject)
}

function jsonResponse(body: JsonValue, status: number, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers(extraHeaders)
  headers.set('content-type', 'application/json; charset=utf-8')
  return new Response(JSON.stringify(body), { status, headers })
}

function errorResponse(status: number, code: string, message: string, extraHeaders?: Record<string, string>): Response {
  return jsonResponse({ ok: false, error: { code, message } }, status, extraHeaders)
}

function normalizeCloseCode(code: number): number {
  if (code === 1000 || (code >= 3000 && code <= 4999))
    return code
  return 1000
}

function safeClose(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(normalizeCloseCode(code), reason.slice(0, 120))
  }
  catch {
    // Socket is already closing or closed; close cleanup error is ignorable.
  }
}

function sendDaemonFrame(ws: WebSocket, frame: RelayToDaemonFrame): boolean {
  try {
    ws.send(JSON.stringify(frame))
    return true
  }
  catch {
    return false
  }
}

function sendClientFrame(ws: WebSocket, frame: RelayToClientFrame): boolean {
  try {
    ws.send(JSON.stringify(frame))
    return true
  }
  catch {
    return false
  }
}

function daemonMatchesBackend(drivers: readonly DaemonDriverStatus[], backend: AgentBackend): boolean {
  if (backend === 'auto')
    return drivers.some(driver => driver.ready)
  return drivers.some(driver => driver.kind === backend && driver.ready)
}

function selectBestDaemon(
  candidates: readonly DaemonCandidate[],
  activeCounts: ReadonlyMap<string, number>,
  backend: AgentBackend,
): DaemonCandidate | null {
  let selected: DaemonCandidate | null = null
  let selectedLoad = Number.POSITIVE_INFINITY
  let selectedConnectedAt = Number.POSITIVE_INFINITY

  for (const candidate of candidates) {
    const { daemonId, maxConcurrency, drivers, connectedAt } = candidate.attachment
    if (!daemonMatchesBackend(drivers, backend))
      continue
    const active = activeCounts.get(daemonId) ?? 0
    if (active >= maxConcurrency)
      continue
    const load = active / maxConcurrency
    if (load < selectedLoad || (load === selectedLoad && connectedAt < selectedConnectedAt)) {
      selected = candidate
      selectedLoad = load
      selectedConnectedAt = connectedAt
    }
  }

  return selected
}

export class BridgeRelay extends DurableObject<Env> {
  private schemaReady = false

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
  }

  private ensureSchema(): void {
    if (this.schemaReady)
      return
    const sql = this.ctx.storage.sql
    sql.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        trigger TEXT NOT NULL,
        trust_tier TEXT NOT NULL,
        backend TEXT NOT NULL,
        state TEXT NOT NULL,
        daemon_id TEXT,
        spec_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0
      )
    `)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS events (
        job_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (job_id, seq)
      )
    `)
    sql.exec(`
      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        data BLOB NOT NULL,
        content_type TEXT NOT NULL,
        repo TEXT,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (id, chunk_index)
      )
    `)
    sql.exec('CREATE INDEX IF NOT EXISTS idx_jobs_state_created ON jobs (state, created_at)')
    sql.exec('CREATE INDEX IF NOT EXISTS idx_snapshots_expires ON snapshots (expires_at)')
    this.schemaReady = true
  }

  override async fetch(request: Request): Promise<Response> {
    this.ensureSchema()
    const url = new URL(request.url)

    if (url.pathname === '/health') {
      if (request.method !== 'GET')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' })
      return this.handleHealth()
    }

    if (url.pathname === '/v1/ps') {
      if (request.method !== 'GET')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' })
      return this.handlePs(request)
    }

    if (url.pathname === '/v1/jobs') {
      if (request.method !== 'POST')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' })
      return this.handleCreateJob(request)
    }

    const cancelMatch = JOB_CANCEL_ROUTE_PATTERN.exec(url.pathname)
    if (cancelMatch) {
      if (request.method !== 'POST')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' })
      const jobId = decodeURIComponent(cancelMatch[1] ?? '')
      return this.handleCancelJob(request, jobId)
    }

    const snapshotMatch = SNAPSHOT_ROUTE_PATTERN.exec(url.pathname)
    if (snapshotMatch) {
      const snapshotId = decodeURIComponent(snapshotMatch[1] ?? '')
      if (request.method === 'PUT')
        return this.handlePutSnapshot(request, snapshotId)
      if (request.method === 'GET')
        return this.handleGetSnapshot(request, snapshotId)
      return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET, PUT' })
    }

    if (url.pathname === '/ws/daemon') {
      if (request.method !== 'GET')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' })
      return this.handleDaemonConnect(request)
    }

    if (url.pathname === '/ws/client') {
      if (request.method !== 'GET')
        return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' })
      return this.handleClientConnect(request)
    }

    return errorResponse(404, 'not_found', 'Not found.')
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.ensureSchema()
    const rawText = typeof message === 'string' ? message : textDecoder.decode(message)
    const attachment = parseSocketAttachment(ws.deserializeAttachment())
    if (!attachment) {
      safeClose(ws, UNAUTHORIZED_CLOSE_CODE, 'Unknown socket attachment.')
      return
    }

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(rawText)
    }
    catch {
      if (attachment.role === 'daemon') {
        sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Frame must be valid JSON.' })
        if (!attachment.authenticated)
          safeClose(ws, UNAUTHORIZED_CLOSE_CODE, 'Frame must be valid JSON.')
      }
      else {
        sendClientFrame(ws, { _tag: 'RelayError', message: 'Frame must be valid JSON.' })
      }
      return
    }

    if (attachment.role === 'daemon') {
      await this.handleDaemonMessage(ws, attachment, parsedJson)
      return
    }

    await this.handleClientMessage(ws, attachment, parsedJson)
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.ensureSchema()
    const attachment = parseSocketAttachment(ws.deserializeAttachment())
    if (attachment?.role === 'daemon' && attachment.authenticated) {
      await this.failJobsForDaemon(attachment.daemonId, 'Daemon disconnected.')
    }
    else if (attachment?.role === 'client' && attachment.cancelOnDisconnect && attachment.jobId) {
      await this.cancelJob(attachment.jobId, 'Client disconnected.')
    }
    safeClose(ws, code, reason)
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.ensureSchema()
    const attachment = parseSocketAttachment(ws.deserializeAttachment())
    if (attachment?.role === 'daemon' && attachment.authenticated) {
      await this.failJobsForDaemon(attachment.daemonId, 'Daemon disconnected.')
    }
    else if (attachment?.role === 'client' && attachment.cancelOnDisconnect && attachment.jobId) {
      await this.cancelJob(attachment.jobId, 'Client disconnected.')
    }
    safeClose(ws, 1011, 'WebSocket error.')
  }

  override async alarm(): Promise<void> {
    this.ensureSchema()
    const now = Date.now()

    // 1. Purge expired SQLite snapshots.
    this.ctx.storage.sql.exec('DELETE FROM snapshots WHERE expires_at <= ?', now)

    // 2. Purge expired R2 snapshots if an R2 bucket is bound.
    if (this.env.SNAPSHOTS)
      await this.purgeExpiredR2Snapshots(this.env.SNAPSHOTS, now)

    // 3. Purge terminal jobs older than 24h and their orphaned events.
    const jobCutoff = now - COMPLETED_JOB_TTL_MS
    this.ctx.storage.sql.exec(
      'DELETE FROM jobs WHERE state IN (\'succeeded\', \'failed\', \'cancelled\') AND updated_at <= ?',
      jobCutoff,
    )
    this.ctx.storage.sql.exec('DELETE FROM events WHERE job_id NOT IN (SELECT id FROM jobs)')

    // 4. Reschedule next cleanup alarm if snapshots or completed jobs remain.
    const nextSnapshot = this.ctx.storage.sql
      .exec<MinTsRow>('SELECT MIN(expires_at) AS min_ts FROM snapshots')
      .toArray()[0]
      ?.min_ts ?? null
    const nextCompletedJobUpdated = this.ctx.storage.sql
      .exec<MinTsRow>(
        'SELECT MIN(updated_at) AS min_ts FROM jobs WHERE state IN (\'succeeded\', \'failed\', \'cancelled\')',
      )
      .toArray()[0]
      ?.min_ts ?? null

    const candidates: number[] = []
    if (nextSnapshot !== null)
      candidates.push(nextSnapshot)
    if (nextCompletedJobUpdated !== null)
      candidates.push(nextCompletedJobUpdated + COMPLETED_JOB_TTL_MS)

    if (candidates.length > 0) {
      const nextAlarm = Math.max(now + 1_000, Math.min(...candidates))
      await this.ctx.storage.setAlarm(nextAlarm)
    }
  }

  private async purgeExpiredR2Snapshots(bucket: R2Bucket, now: number): Promise<void> {
    let cursor: string | undefined
    while (true) {
      const listed = await bucket.list(cursor !== undefined ? { cursor } : undefined)
      const expiredKeys: string[] = []
      for (const obj of listed.objects) {
        const rawExp = obj.customMetadata?.expiresAt
        const parsedExp = rawExp ? Number(rawExp) : Number.NaN
        const expiresAt = Number.isFinite(parsedExp) ? parsedExp : obj.uploaded.getTime() + SNAPSHOT_TTL_MS
        if (expiresAt <= now)
          expiredKeys.push(obj.key)
      }
      if (expiredKeys.length > 0)
        await bucket.delete(expiredKeys)
      if (!listed.truncated)
        break
      cursor = listed.cursor
    }
  }

  private async scheduleCleanupAlarm(targetMs: number): Promise<void> {
    const existing = await this.ctx.storage.getAlarm()
    if (existing === null || existing > targetMs)
      await this.ctx.storage.setAlarm(targetMs)
  }

  private buildOidcPolicyForOrigin(requestOrigin: string): OidcPolicy | null {
    return buildOidcPolicy({
      ...(this.env.PULLD_OIDC_ALLOWED_OWNERS ? { allowedOwners: this.env.PULLD_OIDC_ALLOWED_OWNERS } : {}),
      ...(this.env.PULLD_OIDC_ALLOWED_REPOS ? { allowedRepos: this.env.PULLD_OIDC_ALLOWED_REPOS } : {}),
      ...(this.env.PULLD_OIDC_ALLOWED_WORKFLOW_REFS ? { allowedWorkflowRefs: this.env.PULLD_OIDC_ALLOWED_WORKFLOW_REFS } : {}),
      ...(this.env.PULLD_OIDC_ALLOWED_TRUSTED_ACTORS ? { allowedTrustedActors: this.env.PULLD_OIDC_ALLOWED_TRUSTED_ACTORS } : {}),
      ...(this.env.PULLD_OIDC_AUDIENCE ? { audience: this.env.PULLD_OIDC_AUDIENCE } : {}),
      ...(this.env.PULLD_OIDC_ISSUER ? { issuer: this.env.PULLD_OIDC_ISSUER } : {}),
      ...(this.env.PULLD_OIDC_JWKS_URL ? { jwksUrl: this.env.PULLD_OIDC_JWKS_URL } : {}),
      requestOrigin,
    })
  }

  private async authenticateRequest(
    request: Request,
    options?: { allowQueryToken?: boolean },
  ): Promise<Result<CallerIdentity, Response>> {
    const url = new URL(request.url)
    let token = parseBearerToken(request.headers.get('authorization'))
    if (!token && options?.allowQueryToken) {
      const queryToken = url.searchParams.get('token')?.trim()
      if (queryToken)
        token = queryToken
    }

    if (!token)
      return err(errorResponse(401, 'authentication_error', 'Invalid or missing bearer token.'))

    const secret = daemonSecret(this.env)
    if (secret && await timingSafeTokenEqual(token, secret))
      return ok({ _tag: 'BridgeSecret' })

    const oidcPolicy = this.buildOidcPolicyForOrigin(url.origin)
    if (oidcPolicy && looksLikeJwt(token)) {
      const verified = await verifyGitHubOidcJwt({
        token,
        policy: oidcPolicy,
      })
      if (verified._tag === 'Ok')
        return ok({ _tag: 'Oidc', identity: verified.value, policy: oidcPolicy })
      if (verified.error._tag === 'Forbidden')
        return err(errorResponse(403, 'authorization_error', verified.error.message))
      if (verified.error._tag === 'JwksUnavailable')
        return err(errorResponse(503, 'service_unavailable', verified.error.message))
      return err(errorResponse(401, 'authentication_error', verified.error.message))
    }

    return err(errorResponse(401, 'authentication_error', 'Invalid or missing bearer token.'))
  }

  private handleHealth(): Response {
    const daemons = this.listAuthenticatedDaemons()
    const activeJobs = this.ctx.storage.sql
      .exec<CountRow>('SELECT COUNT(*) AS count FROM jobs WHERE state = \'running\'')
      .toArray()[0]
      ?.count ?? 0
    const providers = aggregateDrivers(daemons.map(d => d.attachment.drivers)).map(driverStatusToJson)
    return jsonResponse({
      ok: true,
      connectedWorkers: daemons.length,
      activeJobs,
      providers,
    }, 200)
  }

  private async handlePs(request: Request): Promise<Response> {
    const auth = await this.authenticateRequest(request)
    if (auth._tag === 'Err')
      return auth.error

    const activeCounts = this.getActiveJobCountsByDaemon()
    const daemons: DaemonStatus[] = this.listAuthenticatedDaemons().map(({ attachment }) => ({
      daemonId: attachment.daemonId,
      ...(attachment.hostname !== undefined ? { hostname: attachment.hostname } : {}),
      maxConcurrency: attachment.maxConcurrency,
      activeJobs: activeCounts.get(attachment.daemonId) ?? 0,
      drivers: attachment.drivers,
      connectedAt: attachment.connectedAt,
    }))

    const jobRows = auth.value._tag === 'Oidc'
      ? this.ctx.storage.sql
          .exec<JobRow>(
            'SELECT * FROM jobs WHERE LOWER(repo) = ? ORDER BY created_at DESC LIMIT ?',
            auth.value.identity.repository.toLowerCase(),
            MAX_PS_JOBS,
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<JobRow>('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?', MAX_PS_JOBS)
          .toArray()

    const jobs: JobSummary[] = jobRows.map(jobRowToSummary)
    return jsonResponse({
      ok: true,
      daemons: daemons as unknown as JsonValue,
      jobs: jobs as unknown as JsonValue,
    }, 200)
  }

  private async handlePutSnapshot(request: Request, snapshotId: string): Promise<Response> {
    const auth = await this.authenticateRequest(request)
    if (auth._tag === 'Err')
      return auth.error

    if (!ID_PATTERN.test(snapshotId))
      return errorResponse(400, 'invalid_request_error', 'Snapshot id must be 4 to 128 alphanumeric, underscore, or hyphen characters.')

    const bodyResult = await readBoundedBytes(request, MAX_SNAPSHOT_BYTES)
    if (bodyResult._tag === 'Err') {
      if (bodyResult.error._tag === 'PayloadTooLarge')
        return errorResponse(413, 'payload_too_large', `Snapshot exceeds ${MAX_SNAPSHOT_BYTES} byte limit.`)
      return errorResponse(400, 'invalid_request_error', bodyResult.error.message)
    }

    const bytes = bodyResult.value
    const contentType = request.headers.get('content-type')?.trim() || 'application/octet-stream'
    const now = Date.now()
    const expiresAt = now + SNAPSHOT_TTL_MS
    const ownerRepo = auth.value._tag === 'Oidc' ? auth.value.identity.repository.toLowerCase() : null

    if (ownerRepo !== null) {
      let existingRepo: string | null = null
      let existingExpiresAt = 0
      if (this.env.SNAPSHOTS) {
        const existingHead = await this.env.SNAPSHOTS.head(snapshotId)
        if (existingHead) {
          existingRepo = existingHead.customMetadata?.repo?.toLowerCase() ?? null
          existingExpiresAt = Number(existingHead.customMetadata?.expiresAt ?? '0')
        }
      }
      else {
        const existingRow = this.ctx.storage.sql
          .exec<{ repo: string | null, expires_at: number }>('SELECT repo, expires_at FROM snapshots WHERE id = ? LIMIT 1', snapshotId)
          .toArray()[0]
        if (existingRow) {
          existingRepo = existingRow.repo?.toLowerCase() ?? null
          existingExpiresAt = existingRow.expires_at
        }
      }
      if (existingExpiresAt > now && existingRepo !== null && existingRepo !== ownerRepo) {
        return errorResponse(403, 'authorization_error', 'Snapshot id already belongs to another repository.')
      }
    }

    if (this.env.SNAPSHOTS) {
      await this.env.SNAPSHOTS.put(snapshotId, bytes, {
        httpMetadata: { contentType },
        customMetadata: {
          expiresAt: String(expiresAt),
          ...(ownerRepo !== null ? { repo: ownerRepo } : {}),
        },
      })
    }
    else {
      this.ctx.storage.sql.exec('DELETE FROM snapshots WHERE id = ?', snapshotId)
      if (bytes.byteLength === 0) {
        this.ctx.storage.sql.exec(
          'INSERT INTO snapshots (id, chunk_index, data, content_type, repo, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
          snapshotId,
          0,
          new Uint8Array(0),
          contentType,
          ownerRepo,
          expiresAt,
        )
      }
      else {
        let chunkIndex = 0
        for (let offset = 0; offset < bytes.byteLength; offset += SNAPSHOT_CHUNK_BYTES) {
          const chunk = bytes.subarray(offset, Math.min(offset + SNAPSHOT_CHUNK_BYTES, bytes.byteLength))
          this.ctx.storage.sql.exec(
            'INSERT INTO snapshots (id, chunk_index, data, content_type, repo, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
            snapshotId,
            chunkIndex,
            chunk,
            contentType,
            ownerRepo,
            expiresAt,
          )
          chunkIndex++
        }
      }
    }

    await this.scheduleCleanupAlarm(expiresAt)

    return jsonResponse({
      ok: true,
      id: snapshotId,
      bytes: bytes.byteLength,
      expiresAt,
    }, 201)
  }

  private async handleGetSnapshot(request: Request, snapshotId: string): Promise<Response> {
    const auth = await this.authenticateRequest(request)
    if (auth._tag === 'Err')
      return auth.error

    if (!ID_PATTERN.test(snapshotId))
      return errorResponse(400, 'invalid_request_error', 'Invalid snapshot id.')

    const now = Date.now()

    if (this.env.SNAPSHOTS) {
      const obj = await this.env.SNAPSHOTS.get(snapshotId)
      if (!obj)
        return errorResponse(404, 'not_found', 'Snapshot not found.')

      const expiresAt = Number(obj.customMetadata?.expiresAt ?? '0')
      if (!Number.isFinite(expiresAt) || expiresAt <= now) {
        await this.env.SNAPSHOTS.delete(snapshotId)
        return errorResponse(404, 'not_found', 'Snapshot has expired.')
      }

      const storedRepo = obj.customMetadata?.repo?.toLowerCase() ?? null
      if (auth.value._tag === 'Oidc' && !this.oidcCanAccessSnapshot(auth.value.identity.repository, snapshotId, storedRepo))
        return errorResponse(403, 'authorization_error', 'OIDC token is not authorized to read this snapshot.')

      const data = await obj.arrayBuffer()
      return new Response(data, {
        status: 200,
        headers: {
          'content-type': obj.httpMetadata?.contentType || 'application/octet-stream',
          'cache-control': 'no-store',
        },
      })
    }

    const rows = this.ctx.storage.sql
      .exec<SnapshotChunkRow>(
        'SELECT chunk_index, data, content_type, repo, expires_at FROM snapshots WHERE id = ? ORDER BY chunk_index ASC',
        snapshotId,
      )
      .toArray()

    const first = rows[0]
    if (!first)
      return errorResponse(404, 'not_found', 'Snapshot not found.')

    if (first.expires_at <= now) {
      this.ctx.storage.sql.exec('DELETE FROM snapshots WHERE id = ?', snapshotId)
      return errorResponse(404, 'not_found', 'Snapshot has expired.')
    }

    if (auth.value._tag === 'Oidc' && !this.oidcCanAccessSnapshot(auth.value.identity.repository, snapshotId, first.repo))
      return errorResponse(403, 'authorization_error', 'OIDC token is not authorized to read this snapshot.')

    const chunks = rows.map(row => toUint8Array(row.data))
    let totalBytes = 0
    for (const chunk of chunks)
      totalBytes += chunk.byteLength

    const combined = new Uint8Array(new ArrayBuffer(totalBytes))
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }

    return new Response(combined, {
      status: 200,
      headers: {
        'content-type': first.content_type || 'application/octet-stream',
        'cache-control': 'no-store',
      },
    })
  }

  private oidcCanAccessSnapshot(oidcRepo: string, snapshotId: string, storedRepo: string | null): boolean {
    const repoLower = oidcRepo.toLowerCase()
    if (storedRepo !== null)
      return storedRepo.toLowerCase() === repoLower

    // Fallback: permit OIDC caller if a job for that repo explicitly references this snapshot id.
    const rows = this.ctx.storage.sql
      .exec<Pick<JobRow, 'spec_json'>>('SELECT spec_json FROM jobs WHERE LOWER(repo) = ?', repoLower)
      .toArray()
    const suffix = `/v1/snapshots/${snapshotId}`
    return rows.some(row => row.spec_json.includes(suffix))
  }

  private async handleCreateJob(request: Request): Promise<Response> {
    const auth = await this.authenticateRequest(request)
    if (auth._tag === 'Err')
      return auth.error

    const bodyResult = await readBoundedJsonObject(request, MAX_JSON_BODY_BYTES)
    if (bodyResult._tag === 'Err') {
      if (bodyResult.error._tag === 'PayloadTooLarge')
        return errorResponse(413, 'payload_too_large', 'Request body exceeds 2 MiB limit.')
      return errorResponse(400, 'invalid_request_error', bodyResult.error.message)
    }

    const parsedSpec = parseJobSpec(bodyResult.value)
    if (parsedSpec._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', parsedSpec.error.message)

    let spec: JobSpec = parsedSpec.value
    const repoFull = `${spec.repo.owner}/${spec.repo.name}`

    if (auth.value._tag === 'Oidc') {
      if (auth.value.identity.repository.toLowerCase() !== repoFull.toLowerCase()) {
        return errorResponse(
          403,
          'authorization_error',
          `OIDC token repository ${auth.value.identity.repository} does not match job repository ${repoFull}.`,
        )
      }

      const maxTier = deriveMaxTrustTier(auth.value.identity, auth.value.policy)
      if (spec.trustTier === 'trusted' && maxTier === 'untrusted') {
        spec = {
          ...spec,
          trustTier: 'untrusted',
          allowedOutputs: clampAllowedOutputsForTrustTier(spec.allowedOutputs, 'untrusted'),
        }
      }
    }

    spec = {
      ...spec,
      allowedOutputs: clampAllowedOutputsForTrustTier(spec.allowedOutputs, spec.trustTier),
    }

    if (spec.snapshotUrl !== undefined) {
      let parsedSnapUrl: URL
      let requestOrigin: string
      try {
        parsedSnapUrl = new URL(spec.snapshotUrl)
        requestOrigin = new URL(request.url).origin
      }
      catch {
        return errorResponse(400, 'invalid_request_error', 'snapshotUrl must be a valid URL.')
      }
      const snapMatch = /^\/v1\/snapshots\/([\w-]{4,128})$/.exec(parsedSnapUrl.pathname)
      if (parsedSnapUrl.origin !== requestOrigin || !snapMatch) {
        return errorResponse(400, 'invalid_request_error', 'snapshotUrl must point to /v1/snapshots/<id> on this relay.')
      }
      const snapshotId = snapMatch[1]!
      if (auth.value._tag === 'Oidc') {
        let storedRepo: string | null = null
        if (this.env.SNAPSHOTS) {
          const head = await this.env.SNAPSHOTS.head(snapshotId)
          if (!head)
            return errorResponse(404, 'not_found', 'Referenced snapshot was not found.')
          storedRepo = head.customMetadata?.repo ?? null
        }
        else {
          const row = this.ctx.storage.sql
            .exec<{ repo: string | null }>('SELECT repo FROM snapshots WHERE id = ? LIMIT 1', snapshotId)
            .toArray()[0]
          if (!row)
            return errorResponse(404, 'not_found', 'Referenced snapshot was not found.')
          storedRepo = row.repo
        }
        if (storedRepo === null || storedRepo.toLowerCase() !== repoFull.toLowerCase()) {
          return errorResponse(403, 'authorization_error', 'Referenced snapshot does not belong to this repository.')
        }
      }
    }

    const existing = this.getJob(spec.id)
    if (existing)
      return errorResponse(409, 'conflict', `Job ${spec.id} already exists.`)

    const now = Date.now()
    const queuedEvent: JobEventPayload = {
      type: 'job.queued',
      repo: repoFull,
      trigger: spec.trigger,
      trustTier: spec.trustTier,
    }

    this.ctx.storage.sql.exec(
      `INSERT INTO jobs (id, repo, trigger, trust_tier, backend, state, daemon_id, spec_json, created_at, updated_at, last_seq)
       VALUES (?, ?, ?, ?, ?, 'queued', NULL, ?, ?, ?, 1)`,
      spec.id,
      repoFull,
      spec.trigger,
      spec.trustTier,
      spec.backend,
      JSON.stringify(spec),
      now,
      now,
    )
    this.ctx.storage.sql.exec(
      'INSERT INTO events (job_id, seq, ts, payload_json) VALUES (?, 1, ?, ?)',
      spec.id,
      now,
      JSON.stringify(queuedEvent),
    )

    this.dispatchQueuedJobs()

    const current = this.getJob(spec.id)
    const state = (current?.state ?? 'queued') as JobState

    return jsonResponse({
      ok: true,
      jobId: spec.id,
      state,
      trustTier: spec.trustTier,
      allowedOutputs: spec.allowedOutputs,
      wsPath: `/ws/client?jobId=${encodeURIComponent(spec.id)}`,
    }, 201)
  }

  private async handleCancelJob(request: Request, jobId: string): Promise<Response> {
    const auth = await this.authenticateRequest(request)
    if (auth._tag === 'Err')
      return auth.error

    if (!ID_PATTERN.test(jobId))
      return errorResponse(400, 'invalid_request_error', 'Invalid job id.')

    const job = this.getJob(jobId)
    if (!job)
      return errorResponse(404, 'not_found', 'Job not found.')

    if (auth.value._tag === 'Oidc' && job.repo.toLowerCase() !== auth.value.identity.repository.toLowerCase())
      return errorResponse(403, 'authorization_error', 'OIDC token is not authorized to cancel this job.')

    let reason = 'Cancelled by client.'
    if (request.body) {
      const bodyResult = await readBoundedBytes(request, 16_384)
      if (bodyResult._tag === 'Ok' && bodyResult.value.byteLength > 0) {
        try {
          const parsed: unknown = JSON.parse(textDecoder.decode(bodyResult.value))
          if (isPlainObject(parsed) && isNonEmptyString(parsed.reason))
            reason = parsed.reason.trim().slice(0, 512)
        }
        catch {
          // Non-JSON cancel body is ignorable; default cancel reason applies.
        }
      }
    }

    const finalState = await this.cancelJob(jobId, reason)
    return jsonResponse({
      ok: true,
      jobId,
      state: finalState ?? (job.state as JobState),
    }, 200)
  }

  private handleDaemonConnect(request: Request): Response {
    const upgrade = request.headers.get('upgrade')
    if (upgrade?.toLowerCase() !== 'websocket')
      return errorResponse(426, 'upgrade_required', 'Expected WebSocket upgrade.')

    const url = new URL(request.url)
    const poolResult = parsePoolName(request.headers.get('x-pulld-pool') ?? url.searchParams.get('pool'))
    if (poolResult._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', poolResult.error)

    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]

    this.ctx.acceptWebSocket(server, ['daemon'])
    server.serializeAttachment({
      role: 'daemon',
      authenticated: false,
      pool: poolResult.value,
    } satisfies DaemonSocketAttachment)

    return new Response(null, { status: 101, webSocket: client })
  }

  private async handleClientConnect(request: Request): Promise<Response> {
    const upgrade = request.headers.get('upgrade')
    if (upgrade?.toLowerCase() !== 'websocket')
      return errorResponse(426, 'upgrade_required', 'Expected WebSocket upgrade.')

    const auth = await this.authenticateRequest(request, { allowQueryToken: true })
    if (auth._tag === 'Err')
      return auth.error

    const url = new URL(request.url)
    const rawJobId = url.searchParams.get('jobId')?.trim()
    const jobId = rawJobId || undefined
    const rawAfterSeq = url.searchParams.get('afterSeq')
    let afterSeq = 0

    if (rawAfterSeq !== null && rawAfterSeq.trim() !== '') {
      const parsedSeq = Number(rawAfterSeq)
      if (!Number.isSafeInteger(parsedSeq) || parsedSeq < 0)
        return errorResponse(400, 'invalid_request_error', 'afterSeq must be a non-negative integer.')
      afterSeq = parsedSeq
    }

    const cancelOnDisconnect = url.searchParams.get('cancelOnDisconnect') === 'true'
      || url.searchParams.get('cancelOnDisconnect') === '1'

    let initialJob: JobRow | null = null
    if (jobId !== undefined) {
      if (!ID_PATTERN.test(jobId))
        return errorResponse(400, 'invalid_request_error', 'Invalid jobId.')
      initialJob = this.getJob(jobId)
      if (!initialJob)
        return errorResponse(404, 'not_found', 'Job not found.')
      if (auth.value._tag === 'Oidc' && initialJob.repo.toLowerCase() !== auth.value.identity.repository.toLowerCase())
        return errorResponse(403, 'authorization_error', 'OIDC token is not authorized to subscribe to this job.')
    }

    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]

    this.ctx.acceptWebSocket(server, ['client'])
    const attachment: ClientSocketAttachment = {
      role: 'client',
      authenticated: true,
      authKind: auth.value._tag === 'Oidc' ? 'oidc' : 'secret',
      ...(auth.value._tag === 'Oidc' ? { repo: auth.value.identity.repository.toLowerCase() } : {}),
      ...(jobId !== undefined ? { jobId } : {}),
      cancelOnDisconnect,
    }
    server.serializeAttachment(attachment)

    if (initialJob)
      this.replayJobEventsToClient(server, initialJob, afterSeq)

    return new Response(null, { status: 101, webSocket: client })
  }

  private async handleDaemonMessage(
    ws: WebSocket,
    attachment: DaemonSocketAttachment,
    parsedJson: unknown,
  ): Promise<void> {
    const frameResult = parseDaemonFrame(parsedJson)

    if (!attachment.authenticated) {
      if (frameResult._tag === 'Err' || frameResult.value._tag !== 'DaemonHello') {
        const reason = frameResult._tag === 'Err' ? frameResult.error.message : 'Expected DaemonHello handshake.'
        sendDaemonFrame(ws, { _tag: 'RelayError', message: reason })
        safeClose(ws, UNAUTHORIZED_CLOSE_CODE, reason)
        return
      }

      const hello = frameResult.value
      const secret = daemonSecret(this.env)
      const valid = await timingSafeTokenEqual(hello.token, secret)
      if (!valid) {
        sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Invalid bridge secret.' })
        safeClose(ws, UNAUTHORIZED_CLOSE_CODE, 'Invalid bridge secret.')
        return
      }

      const nextAttachment: AuthenticatedDaemonAttachment = {
        role: 'daemon',
        authenticated: true,
        pool: attachment.pool,
        daemonId: hello.daemonId,
        ...(hello.hostname !== undefined ? { hostname: hello.hostname } : {}),
        maxConcurrency: hello.maxConcurrency,
        drivers: hello.drivers,
        connectedAt: Date.now(),
      }
      ws.serializeAttachment(nextAttachment)

      if (!sendDaemonFrame(ws, {
        _tag: 'RelayWelcome',
        version: PROTOCOL_VERSION,
        daemonId: hello.daemonId,
        pool: attachment.pool,
      })) {
        safeClose(ws, 1011, 'Failed to send RelayWelcome.')
        return
      }

      this.dispatchQueuedJobs()
      return
    }

    if (frameResult._tag === 'Err') {
      sendDaemonFrame(ws, { _tag: 'RelayError', message: frameResult.error.message })
      return
    }

    const frame: DaemonToRelayFrame = frameResult.value
    switch (frame._tag) {
      case 'DaemonPong':
        return
      case 'DaemonHello': {
        const secret = daemonSecret(this.env)
        if (!(await timingSafeTokenEqual(frame.token, secret))) {
          sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Invalid bridge secret.' })
          return
        }
        ws.serializeAttachment({
          role: 'daemon',
          authenticated: true,
          pool: attachment.pool,
          daemonId: frame.daemonId,
          ...(frame.hostname !== undefined ? { hostname: frame.hostname } : {}),
          maxConcurrency: frame.maxConcurrency,
          drivers: frame.drivers,
          connectedAt: attachment.connectedAt,
        } satisfies AuthenticatedDaemonAttachment)
        this.dispatchQueuedJobs()
        return
      }
      case 'DaemonEvent': {
        await this.handleDaemonEvent(ws, attachment, frame.jobId, frame.event)
      }
    }
  }

  private async handleDaemonEvent(
    ws: WebSocket,
    attachment: AuthenticatedDaemonAttachment,
    jobId: string,
    payload: JobEventPayload,
  ): Promise<void> {
    const job = this.getJob(jobId)
    if (!job) {
      sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Unknown job.', jobId })
      return
    }

    if (job.daemon_id !== null && job.daemon_id !== attachment.daemonId) {
      sendDaemonFrame(ws, { _tag: 'RelayError', message: 'Job is owned by another daemon.', jobId })
      return
    }

    if (isTerminalState(job.state))
      return

    let nextState = job.state as JobState
    let nextDaemonId = job.daemon_id ?? attachment.daemonId
    if (payload.type === 'job.claimed') {
      nextState = 'running'
      nextDaemonId = attachment.daemonId
    }
    else if (payload.type === 'job.completed') {
      nextState = payload.status
    }

    const event = this.appendJobEvent(job, payload, nextState, nextDaemonId)
    this.broadcastToClients(jobId, { _tag: 'RelayEvent', event })

    if (payload.type === 'job.completed') {
      await this.scheduleCleanupAlarm(event.ts + COMPLETED_JOB_TTL_MS)
      this.dispatchQueuedJobs()
    }
  }

  private async handleClientMessage(
    ws: WebSocket,
    attachment: ClientSocketAttachment,
    parsedJson: unknown,
  ): Promise<void> {
    const frameResult = parseClientFrame(parsedJson)
    if (frameResult._tag === 'Err') {
      sendClientFrame(ws, { _tag: 'RelayError', message: frameResult.error.message })
      return
    }

    const frame: ClientToRelayFrame = frameResult.value
    switch (frame._tag) {
      case 'ClientPing':
        sendClientFrame(ws, { _tag: 'RelayPong', ts: frame.ts })
        return
      case 'ClientSubscribe': {
        const job = this.getJob(frame.jobId)
        if (!job) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Job not found.', jobId: frame.jobId })
          return
        }
        if (attachment.authKind === 'oidc' && attachment.repo !== job.repo.toLowerCase()) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Not authorized for this job.', jobId: frame.jobId })
          return
        }

        const nextAttachment: ClientSocketAttachment = {
          ...attachment,
          jobId: frame.jobId,
          cancelOnDisconnect: frame.cancelOnDisconnect ?? attachment.cancelOnDisconnect,
        }
        ws.serializeAttachment(nextAttachment)
        this.replayJobEventsToClient(ws, job, frame.afterSeq)
        return
      }
      case 'ClientVerifyResult': {
        const job = this.getJob(frame.jobId)
        if (!job) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Job not found.', jobId: frame.jobId })
          return
        }
        if (attachment.authKind === 'oidc' && attachment.repo !== job.repo.toLowerCase()) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Not authorized for this job.', jobId: frame.jobId })
          return
        }
        if (isTerminalState(job.state)) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Job is already completed.', jobId: frame.jobId })
          return
        }

        const payload: JobEventPayload = {
          type: 'job.verify_result',
          round: frame.round,
          passed: frame.passed,
          outputTail: frame.outputTail,
        }
        const event = this.appendJobEvent(job, payload, job.state as JobState, job.daemon_id)
        this.broadcastToClients(frame.jobId, { _tag: 'RelayEvent', event })

        if (job.daemon_id !== null) {
          const daemon = this.findDaemonSocket(job.daemon_id)
          if (daemon) {
            sendDaemonFrame(daemon.socket, {
              _tag: 'JobVerifyFeedback',
              jobId: frame.jobId,
              round: frame.round,
              passed: frame.passed,
              outputTail: frame.outputTail,
            })
          }
        }
        return
      }
      case 'ClientCancel': {
        const job = this.getJob(frame.jobId)
        if (!job) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Job not found.', jobId: frame.jobId })
          return
        }
        if (attachment.authKind === 'oidc' && attachment.repo !== job.repo.toLowerCase()) {
          sendClientFrame(ws, { _tag: 'RelayError', message: 'Not authorized for this job.', jobId: frame.jobId })
          return
        }
        await this.cancelJob(frame.jobId, frame.reason)
      }
    }
  }

  private replayJobEventsToClient(ws: WebSocket, job: JobRow, afterSeq: number): void {
    const rows = this.ctx.storage.sql
      .exec<EventRow>(
        'SELECT job_id, seq, ts, payload_json FROM events WHERE job_id = ? AND seq > ? ORDER BY seq ASC',
        job.id,
        afterSeq,
      )
      .toArray()

    for (const row of rows) {
      let parsedRaw: unknown
      try {
        parsedRaw = JSON.parse(row.payload_json)
      }
      catch {
        continue
      }
      const parsedPayload = parseJobEventPayload(parsedRaw)
      if (parsedPayload._tag === 'Err')
        continue
      const event: JobEvent = {
        ...parsedPayload.value,
        seq: row.seq,
        ts: row.ts,
        jobId: row.job_id,
      }
      if (!sendClientFrame(ws, { _tag: 'RelayEvent', event }))
        return
    }

    sendClientFrame(ws, {
      _tag: 'RelayReplayDone',
      jobId: job.id,
      lastSeq: job.last_seq,
      state: job.state as JobState,
    })
  }

  private appendJobEvent(
    job: JobRow,
    payload: JobEventPayload,
    nextState: JobState,
    nextDaemonId: string | null,
  ): JobEvent {
    const seq = job.last_seq + 1
    const ts = Date.now()
    this.ctx.storage.sql.exec(
      'INSERT INTO events (job_id, seq, ts, payload_json) VALUES (?, ?, ?, ?)',
      job.id,
      seq,
      ts,
      JSON.stringify(payload),
    )
    this.ctx.storage.sql.exec(
      'UPDATE jobs SET state = ?, daemon_id = ?, last_seq = ?, updated_at = ? WHERE id = ?',
      nextState,
      nextDaemonId,
      seq,
      ts,
      job.id,
    )
    return {
      ...payload,
      seq,
      ts,
      jobId: job.id,
    }
  }

  private async cancelJob(jobId: string, reason: string): Promise<JobState | null> {
    const job = this.getJob(jobId)
    if (!job)
      return null
    if (isTerminalState(job.state))
      return job.state

    const event = this.appendJobEvent(
      job,
      { type: 'job.completed', status: 'cancelled', message: reason },
      'cancelled',
      job.daemon_id,
    )
    this.broadcastToClients(jobId, { _tag: 'RelayEvent', event })

    if (job.daemon_id !== null) {
      const daemon = this.findDaemonSocket(job.daemon_id)
      if (daemon)
        sendDaemonFrame(daemon.socket, { _tag: 'JobCancel', jobId, reason })
    }

    await this.scheduleCleanupAlarm(event.ts + COMPLETED_JOB_TTL_MS)
    this.dispatchQueuedJobs()
    return 'cancelled'
  }

  private async failJobsForDaemon(daemonId: string, message: string): Promise<void> {
    const runningJobs = this.ctx.storage.sql
      .exec<JobRow>('SELECT * FROM jobs WHERE daemon_id = ? AND state = \'running\'', daemonId)
      .toArray()

    if (runningJobs.length === 0)
      return

    let latestTs = Date.now()
    for (const job of runningJobs) {
      const event = this.appendJobEvent(
        job,
        { type: 'job.completed', status: 'failed', message },
        'failed',
        job.daemon_id,
      )
      latestTs = event.ts
      this.broadcastToClients(job.id, { _tag: 'RelayEvent', event })
    }

    await this.scheduleCleanupAlarm(latestTs + COMPLETED_JOB_TTL_MS)
  }

  private dispatchQueuedJobs(): void {
    const queuedJobs = this.ctx.storage.sql
      .exec<JobRow>('SELECT * FROM jobs WHERE state = \'queued\' ORDER BY created_at ASC')
      .toArray()
    if (queuedJobs.length === 0)
      return

    let candidates = this.listAuthenticatedDaemons()
    if (candidates.length === 0)
      return

    const activeCounts = this.getActiveJobCountsByDaemon()

    const parsedQueue: Array<{ row: JobRow, spec: JobSpec }> = []
    for (const row of queuedJobs) {
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(row.spec_json)
      }
      catch {
        continue
      }
      const specResult = parseJobSpec(parsedJson)
      if (specResult._tag === 'Err')
        continue
      parsedQueue.push({ row, spec: specResult.value })
    }
    parsedQueue.sort((a, b) => (b.spec.priority ?? 0) - (a.spec.priority ?? 0) || a.row.created_at - b.row.created_at)

    for (const { row, spec } of parsedQueue) {
      while (candidates.length > 0) {
        const chosen = selectBestDaemon(candidates, activeCounts, spec.backend)
        if (!chosen)
          break

        if (sendDaemonFrame(chosen.socket, { _tag: 'JobAssign', job: spec })) {
          const now = Date.now()
          this.ctx.storage.sql.exec(
            'UPDATE jobs SET state = \'running\', daemon_id = ?, updated_at = ? WHERE id = ?',
            chosen.attachment.daemonId,
            now,
            row.id,
          )
          activeCounts.set(chosen.attachment.daemonId, (activeCounts.get(chosen.attachment.daemonId) ?? 0) + 1)
          break
        }

        // Socket failed synchronously on send; close it and try another eligible daemon.
        safeClose(chosen.socket, 1011, 'Failed to send JobAssign.')
        candidates = candidates.filter(c => c.socket !== chosen.socket)
      }
    }
  }

  private getJob(jobId: string): JobRow | null {
    return this.ctx.storage.sql
      .exec<JobRow>('SELECT * FROM jobs WHERE id = ?', jobId)
      .toArray()[0] ?? null
  }

  private getActiveJobCountsByDaemon(): Map<string, number> {
    const counts = new Map<string, number>()
    const rows = this.ctx.storage.sql
      .exec<DaemonActiveRow>('SELECT daemon_id, COUNT(*) AS count FROM jobs WHERE state = \'running\' AND daemon_id IS NOT NULL GROUP BY daemon_id')
      .toArray()
    for (const row of rows)
      counts.set(row.daemon_id, row.count)
    return counts
  }

  private listAuthenticatedDaemons(): DaemonCandidate[] {
    const daemons: DaemonCandidate[] = []
    for (const socket of this.ctx.getWebSockets('daemon')) {
      if (socket.readyState !== WebSocket.OPEN)
        continue
      const attachment = parseSocketAttachment(socket.deserializeAttachment())
      if (attachment?.role !== 'daemon' || !attachment.authenticated)
        continue
      daemons.push({ socket, attachment })
    }
    return daemons
  }

  private findDaemonSocket(daemonId: string): DaemonCandidate | null {
    for (const candidate of this.listAuthenticatedDaemons()) {
      if (candidate.attachment.daemonId === daemonId)
        return candidate
    }
    return null
  }

  private broadcastToClients(jobId: string, frame: RelayToClientFrame): void {
    for (const socket of this.ctx.getWebSockets('client')) {
      if (socket.readyState !== WebSocket.OPEN)
        continue
      const attachment = parseSocketAttachment(socket.deserializeAttachment())
      if (attachment?.role !== 'client' || attachment.jobId !== jobId)
        continue
      sendClientFrame(socket, frame)
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    if (!isKnownRoute(url.pathname))
      return errorResponse(404, 'not_found', 'Not found.')

    const pool = parsePoolName(request.headers.get('x-pulld-pool') ?? url.searchParams.get('pool'))
    if (pool._tag === 'Err')
      return errorResponse(400, 'invalid_request_error', pool.error)

    const stub = env.BRIDGE_RELAY.getByName(pool.value)
    return stub.fetch(request)
  },
} satisfies ExportedHandler<Env>
