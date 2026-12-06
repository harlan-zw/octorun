#!/usr/bin/env node
import type { ActionWebSocket } from './action.ts'
import type { DaemonDriverStatus, DaemonStatus, JobEvent, JobSpec, JobSummary, RelayToClientFrame } from './protocol.ts'
import type { JsonValue, Result, TaskFailure } from './types.ts'
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runActionFromEnv } from './action.ts'
import { CLI_HELP_TEXT, parseCliArguments } from './cli-arguments.ts'
import { startPulldDaemon } from './daemon.ts'
import { createDefaultDrivers, probeAllDrivers } from './drivers/index.ts'
import { parseRepositoryName } from './github-auth.ts'
import { loadDaemonProfile } from './profile.ts'
import { clampAllowedOutputsForTrustTier } from './protocol.ts'
import { err, isPlainObject, ok } from './types.ts'

export interface CliDeps {
  env?: NodeJS.ProcessEnv
  cwd?: string
  stdout?: (chunk: string) => void
  stderr?: (chunk: string) => void
  fetch?: typeof globalThis.fetch
  createWebSocket?: (url: string) => ActionWebSocket
}

const DEFAULT_PROFILE_RELATIVE = join('.config', 'pulld', 'profile.yaml')

function resolveDefaultProfilePath(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME?.trim()
  if (xdg)
    return join(xdg, 'pulld', 'profile.yaml')
  const home = env.HOME?.trim() || homedir()
  return join(home, DEFAULT_PROFILE_RELATIVE)
}

function resolveRelayUrl(explicit: string | undefined, env: NodeJS.ProcessEnv): Result<string, TaskFailure> {
  const url = (explicit ?? env.PULLD_RELAY_URL ?? '').trim().replace(/\/+$/, '')
  if (!url)
    return err({ _tag: 'Configuration', message: 'Relay URL is required (--relay or PULLD_RELAY_URL).' })
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol))
      return err({ _tag: 'Configuration', message: `Unsupported relay protocol: ${parsed.protocol}.` })
  }
  catch {
    return err({ _tag: 'Configuration', message: `Invalid relay URL: ${url}.` })
  }
  return ok(url)
}

function toWsBase(relayUrl: string): string {
  return relayUrl
    .replace(/^https:\/\//i, 'wss://')
    .replace(/^http:\/\//i, 'ws://')
    .replace(/\/+$/, '')
}

async function readPackageVersion(): Promise<string> {
  const candidates = [
    resolve(dirname(fileURLToPath(import.meta.url)), '../package.json'),
    resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json'),
  ]
  for (const candidate of candidates) {
    const raw = await readFile(candidate, 'utf8').catch(() => '')
    if (!raw)
      continue
    try {
      const parsed = JSON.parse(raw) as unknown
      if (isPlainObject(parsed) && typeof parsed.version === 'string')
        return parsed.version
    }
    catch {
      // Try next candidate package.json.
    }
  }
  return '0.0.0'
}

function formatDriversTable(statuses: readonly DaemonDriverStatus[]): string {
  const lines = [
    'AGENT      STATUS   DETAIL',
    '---------  -------  --------------------------------',
  ]
  for (const driver of statuses) {
    const status = driver.ready ? 'ready' : 'missing'
    const detail = driver.detail ?? ''
    lines.push(`${driver.kind.padEnd(9)}  ${status.padEnd(7)}  ${detail}`)
  }
  return lines.join('\n')
}

function buildProfileTemplate(statuses: readonly DaemonDriverStatus[]): string {
  const readyOrder = statuses.filter(d => d.ready).map(d => d.kind)
  const driverOrder = readyOrder.length > 0 ? readyOrder : ['claude', 'codex', 'agy', 'opencode']
  const orderYaml = driverOrder.map(d => `  - ${d}`).join('\n')
  return `# Pulld Daemon Profile (~/.config/pulld/profile.yaml)
# Host-curated rules, skills, and trusted repo MCP allowlists.
defaultAgent: auto
concurrency: 2
driverOrder:
${orderYaml}

globalRules: []
skills: []
protectedPaths: []
privateDetails: []

# Opt-in MCP servers (only projected for trusted jobs, never untrusted fork PRs)
mcps: {}
repoMcps: {}
`
}

function buildWorkflowTemplate(): string {
  return `# Zero-touch Pulld workflow.
# Set PULLD_RELAY_URL once as an organization or repository variable.
# Customize review behavior in .pulld.yaml without editing this file.

name: Pulld

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  issue_comment:
    types: [created, edited]
  pull_request_review_comment:
    types: [created]
  issues:
    types: [opened, labeled]

concurrency:
  group: pulld-\${{ github.event_name }}-\${{ github.event_name == 'pull_request' && (github.event.pull_request.number || github.ref) || github.run_id }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}

permissions:
  id-token: write
  contents: write
  pull-requests: write
  issues: write

jobs:
  pulld:
    if: \${{ github.event_name != 'pull_request' || (github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft) }}
    uses: harlan-zw/pulld/.github/workflows/pulld.yml@v0
`
}

function decodeWsData(data: unknown): string | null {
  if (typeof data === 'string')
    return data
  if (Buffer.isBuffer(data))
    return data.toString('utf8')
  if (data instanceof ArrayBuffer)
    return Buffer.from(data).toString('utf8')
  if (ArrayBuffer.isView(data))
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  return null
}

function formatEventLine(event: JobEvent): string {
  switch (event.type) {
    case 'job.queued':
      return `[seq ${event.seq}] queued ${event.repo} (${event.trigger}, ${event.trustTier})`
    case 'job.claimed':
      return `[seq ${event.seq}] claimed by ${event.daemonId} (${event.backend}${event.model ? `/${event.model}` : ''})`
    case 'agent.log':
      return `[seq ${event.seq}] ${event.stream}: ${event.summary}`
    case 'job.proposal':
      return `[seq ${event.seq}] proposal round=${event.round} type=${event.proposal.type}`
    case 'job.verify_result':
      return `[seq ${event.seq}] verify round=${event.round} passed=${event.passed}`
    case 'job.completed':
      return `[seq ${event.seq}] completed status=${event.status}${event.message ? ` (${event.message})` : ''}`
  }
}

export async function watchJobStream(options: {
  relayUrl: string
  jobId: string
  afterSeq: number
  token?: string
  json: boolean
  stdout: (chunk: string) => void
  createWebSocket?: (url: string) => ActionWebSocket
}): Promise<Result<{ status: string, lastSeq: number }, TaskFailure>> {
  const createWs = options.createWebSocket ?? ((url: string) => new WebSocket(url) as unknown as ActionWebSocket)
  const params = new URLSearchParams({
    jobId: options.jobId,
    afterSeq: String(options.afterSeq),
    cancelOnDisconnect: '0',
  })
  if (options.token)
    params.set('token', options.token)

  const wsUrl = `${toWsBase(options.relayUrl)}/ws/client?${params.toString()}`
  let lastSeq = options.afterSeq
  let finalStatus = 'unknown'

  return new Promise((resolveWatch) => {
    let settled = false
    const finish = (result: Result<{ status: string, lastSeq: number }, TaskFailure>) => {
      if (settled)
        return
      settled = true
      try {
        socket.close(1000, 'done')
      }
      catch {
        // Socket may already be closed.
      }
      resolveWatch(result)
    }

    const socket = createWs(wsUrl)

    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({
        _tag: 'ClientSubscribe',
        jobId: options.jobId,
        afterSeq: lastSeq,
        cancelOnDisconnect: false,
      }))
    })

    socket.addEventListener('message', (msgEvent) => {
      const rawData = isPlainObject(msgEvent) ? msgEvent.data : (msgEvent as { data?: unknown })?.data
      const text = decodeWsData(rawData)
      if (!text)
        return
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      }
      catch {
        return
      }
      if (!isPlainObject(parsed) || typeof parsed._tag !== 'string')
        return
      const frame = parsed as unknown as RelayToClientFrame
      if (frame._tag === 'RelayEvent') {
        if (frame.event.seq <= lastSeq)
          return
        lastSeq = frame.event.seq
        options.stdout(`${options.json ? JSON.stringify(frame.event) : formatEventLine(frame.event)}\n`)
        if (frame.event.type === 'job.completed') {
          finalStatus = frame.event.status
          finish(ok({ status: finalStatus, lastSeq }))
        }
      }
      else if (frame._tag === 'RelayReplayDone') {
        if (frame.lastSeq > lastSeq)
          lastSeq = frame.lastSeq
        if (frame.state === 'succeeded' || frame.state === 'failed' || frame.state === 'cancelled') {
          finalStatus = frame.state
          finish(ok({ status: finalStatus, lastSeq }))
        }
      }
      else if (frame._tag === 'RelayError') {
        finish(err({ _tag: 'Permanent', message: frame.message }))
      }
    })

    socket.addEventListener('error', () => {
      finish(err({ _tag: 'Transient', message: 'WebSocket connection to relay failed.' }))
    })

    socket.addEventListener('close', () => {
      if (!settled)
        finish(err({ _tag: 'Transient', message: 'Relay stream closed before job completed.' }))
    })
  })
}

export async function runCli(args: readonly string[], deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env
  const cwd = deps.cwd ?? process.cwd()
  const stdout = deps.stdout ?? ((chunk: string) => {
    process.stdout.write(chunk)
  })
  const stderr = deps.stderr ?? ((chunk: string) => {
    process.stderr.write(chunk)
  })
  const fetchFn = deps.fetch ?? globalThis.fetch

  const emitError = (failure: TaskFailure, json: boolean): number => {
    stderr(`${json ? JSON.stringify({ _tag: 'Err', error: failure }) : failure.message}\n`)
    return 1
  }

  const parsed = parseCliArguments(args)
  if (parsed._tag === 'Err')
    return emitError(parsed.error, args.includes('--json'))

  const command = parsed.value

  switch (command._tag) {
    case 'Help':
      stdout(CLI_HELP_TEXT)
      return 0

    case 'Version': {
      const version = await readPackageVersion()
      stdout(command.json ? `${JSON.stringify({ version })}\n` : `pulld ${version}\n`)
      return 0
    }

    case 'Auth': {
      const drivers = createDefaultDrivers({ env })
      const statuses = await probeAllDrivers(drivers)
      if (command.json)
        stdout(`${JSON.stringify({ drivers: statuses })}\n`)
      else
        stdout(`${formatDriversTable(statuses)}\n`)
      return statuses.some(d => d.ready) ? 0 : 1
    }

    case 'Init': {
      const drivers = createDefaultDrivers({ env })
      const statuses = await probeAllDrivers(drivers)
      const profilePath = resolve(cwd, command.profilePath ?? resolveDefaultProfilePath(env))
      const workflowPath = resolve(cwd, command.workflowPath ?? join('.github', 'workflows', 'pulld.yml'))

      const written: string[] = []
      const skipped: string[] = []

      if (command.force || !existsSync(profilePath)) {
        await mkdir(dirname(profilePath), { recursive: true })
        await writeFile(profilePath, buildProfileTemplate(statuses), 'utf8')
        written.push(profilePath)
      }
      else {
        skipped.push(profilePath)
      }

      if (command.force || !existsSync(workflowPath)) {
        await mkdir(dirname(workflowPath), { recursive: true })
        await writeFile(workflowPath, buildWorkflowTemplate(), 'utf8')
        written.push(workflowPath)
      }
      else {
        skipped.push(workflowPath)
      }

      if (command.json) {
        stdout(`${JSON.stringify({ drivers: statuses, written, skipped })}\n`)
      }
      else {
        stdout(`${formatDriversTable(statuses)}\n\n`)
        for (const p of written)
          stdout(`Created ${p}\n`)
        for (const p of skipped)
          stdout(`Exists (use --force to overwrite): ${p}\n`)
      }
      return 0
    }

    case 'Start': {
      const relayRes = resolveRelayUrl(command.relayUrl, env)
      if (relayRes._tag === 'Err')
        return emitError(relayRes.error, command.json)

      const token = (command.token ?? env.PULLD_DAEMON_TOKEN ?? env.PULLD_BRIDGE_SECRET ?? '').trim()
      if (!token)
        return emitError({ _tag: 'Configuration', message: 'Daemon token is required (--token or PULLD_DAEMON_TOKEN).' }, command.json)

      const profilePath = command.profilePath ?? env.PULLD_PROFILE ?? resolveDefaultProfilePath(env)
      const profileRes = await loadDaemonProfile(profilePath)
      if (profileRes._tag === 'Err')
        return emitError(profileRes.error, command.json)

      const profile = command.concurrency !== undefined
        ? { ...profileRes.value, concurrency: command.concurrency }
        : profileRes.value

      const drivers = createDefaultDrivers({ env })
      const daemonId = command.daemonId ?? env.PULLD_DAEMON_ID
      const pool = command.pool ?? env.PULLD_POOL
      let bwrapAvailable = false
      try {
        execFileSync('bwrap', ['--unshare-pid', '--ro-bind', '/', '/', 'true'], { stdio: 'ignore', timeout: 2000 })
        bwrapAvailable = true
      }
      catch {
        // Already inside an outer bwrap sandbox or bubblewrap is unavailable.
      }

      stdout(`[pulld] Per-job bwrap isolation: ${bwrapAvailable ? 'enabled' : 'delegated (outer sandbox or unavailable)'}\n`)

      const daemon = startPulldDaemon({
        relayUrl: relayRes.value,
        token,
        ...(daemonId ? { daemonId } : {}),
        ...(pool ? { pool } : {}),
        profile,
        drivers,
        bwrapAvailable,
        fetch: fetchFn,
        onLog: (line) => {
          stdout(`${line}\n`)
        },
      })

      await new Promise<void>((resolveStop) => {
        let stopping = false
        const shutdown = (sig: string) => {
          if (stopping)
            return
          stopping = true
          stdout(`[pulld] Received ${sig}; draining ${daemon.activeJobIds().length} active job(s)...\n`)
          void daemon.stop(`Received ${sig}`).finally(() => {
            process.off('SIGINT', onSigInt)
            process.off('SIGTERM', onSigTerm)
            resolveStop()
          })
        }
        const onSigInt = () => shutdown('SIGINT')
        const onSigTerm = () => shutdown('SIGTERM')
        process.on('SIGINT', onSigInt)
        process.on('SIGTERM', onSigTerm)
      })
      return 0
    }

    case 'Ps': {
      const relayRes = resolveRelayUrl(command.relayUrl, env)
      if (relayRes._tag === 'Err')
        return emitError(relayRes.error, command.json)

      const token = (command.token ?? env.PULLD_CLIENT_TOKEN ?? env.PULLD_DAEMON_TOKEN ?? env.PULLD_BRIDGE_SECRET ?? '').trim()
      const response = await Promise.resolve().then(() => fetchFn(`${relayRes.value}/v1/ps`, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      })).then(ok, () => err<TaskFailure>({ _tag: 'Transient', message: 'Failed to reach relay /v1/ps.' }))
      if (response._tag === 'Err')
        return emitError(response.error, command.json)
      if (!response.value.ok)
        return emitError({ _tag: 'Permanent', message: `Relay /v1/ps returned HTTP ${response.value.status}.` }, command.json)

      const data = await response.value.json().then(ok, () => err<TaskFailure>({ _tag: 'Permanent', message: 'Relay /v1/ps returned invalid JSON.' }))
      if (data._tag === 'Err')
        return emitError(data.error, command.json)

      if (command.json) {
        stdout(`${JSON.stringify(data.value)}\n`)
        return 0
      }

      const body = isPlainObject(data.value) ? data.value : {}
      const daemons = Array.isArray(body.daemons) ? body.daemons as DaemonStatus[] : []
      const jobs = Array.isArray(body.jobs) ? body.jobs as JobSummary[] : []

      stdout(`DAEMONS (${daemons.length})\n`)
      if (daemons.length === 0) {
        stdout('  (none connected)\n')
      }
      else {
        for (const d of daemons) {
          const readyDrivers = (d.drivers ?? []).filter(dr => dr.ready).map(dr => dr.kind).join(',') || 'none'
          stdout(`  ${d.daemonId}  host=${d.hostname ?? '-'}  active=${d.activeJobs}/${d.maxConcurrency}  drivers=${readyDrivers}\n`)
        }
      }

      stdout(`\nJOBS (${jobs.length})\n`)
      if (jobs.length === 0) {
        stdout('  (none)\n')
      }
      else {
        for (const j of jobs) {
          stdout(`  ${j.id}  ${j.state.padEnd(9)}  ${j.repo}  ${j.trigger}  ${j.backend}  seq=${j.lastSeq}\n`)
        }
      }
      return 0
    }

    case 'Action': {
      const actionEnv: NodeJS.ProcessEnv = {
        ...env,
        ...(command.promptFile ? { INPUT_PROMPT_FILE: command.promptFile } : {}),
      }
      const outcome = await runActionFromEnv(actionEnv, {
        ...(command.relayUrl ? { relayUrl: command.relayUrl } : {}),
        ...(command.token ? { relayToken: command.token } : {}),
        ...(command.prompt ? { prompt: command.prompt } : {}),
        ...(command.agent ? { agent: command.agent } : {}),
        ...(command.model ? { model: command.model } : {}),
        ...(command.allowedOutputs ? { allowedOutputs: command.allowedOutputs } : {}),
        ...(command.verifyCommand ? { verifyCommand: command.verifyCommand } : {}),
        ...(command.maxVerifyRounds !== undefined ? { maxVerifyRounds: command.maxVerifyRounds } : {}),
        ...(command.trustTier ? { trustTier: command.trustTier } : {}),
        ...(command.waitForDaemonSec !== undefined ? { waitForDaemonSec: command.waitForDaemonSec } : {}),
        ...(command.skipSnapshot ? { skipSnapshot: true } : {}),
        ...(command.dryRun ? { dryRun: true } : {}),
        fetch: fetchFn,
        ...(deps.createWebSocket ? { createWebSocket: deps.createWebSocket } : {}),
        onLog: (line) => {
          if (!command.json)
            stdout(`${line}\n`)
        },
      })
      if (outcome._tag === 'Err')
        return emitError(outcome.error, command.json)
      if (command.json)
        stdout(`${JSON.stringify(outcome.value as unknown as JsonValue)}\n`)
      return outcome.value.shouldFail ? 1 : 0
    }

    case 'Submit': {
      const relayRes = resolveRelayUrl(command.relayUrl, env)
      if (relayRes._tag === 'Err')
        return emitError(relayRes.error, command.json)

      const parsedRepo = parseRepositoryName(command.repo)
      if (parsedRepo._tag === 'Err')
        return emitError(parsedRepo.error, command.json)

      let prompt = command.prompt ?? ''
      if (!prompt && command.promptFile) {
        const readRes = await readFile(resolve(cwd, command.promptFile), 'utf8').then(ok, () => err<TaskFailure>({
          _tag: 'Configuration',
          message: `Cannot read prompt file: ${command.promptFile}.`,
        }))
        if (readRes._tag === 'Err')
          return emitError(readRes.error, command.json)
        prompt = readRes.value
      }

      const allowedOutputs = clampAllowedOutputsForTrustTier(command.allowedOutputs, command.trustTier)
      if (allowedOutputs.length === 0)
        return emitError({ _tag: 'Configuration', message: 'No permitted outputs remain for this trust tier.' }, command.json)

      const jobId = `job-${randomUUID().replace(/-/g, '').slice(0, 16)}`
      const spec: JobSpec = {
        id: jobId,
        repo: {
          owner: parsedRepo.value.owner,
          name: parsedRepo.value.name,
          headSha: command.headSha ?? '0000000000000000000000000000000000000000',
          ...(command.baseRef ? { baseRef: command.baseRef } : {}),
          ...(command.prNumber !== undefined ? { prNumber: command.prNumber } : {}),
          ...(command.issueNumber !== undefined ? { issueNumber: command.issueNumber } : {}),
        },
        trigger: command.trigger,
        trustTier: command.trustTier,
        prompt,
        backend: command.agent,
        ...(command.model ? { model: command.model } : {}),
        allowedOutputs,
        limits: {
          timeoutSec: command.timeoutSec ?? 900,
        },
      }

      const token = (command.token ?? env.PULLD_CLIENT_TOKEN ?? env.PULLD_DAEMON_TOKEN ?? env.PULLD_BRIDGE_SECRET ?? '').trim()
      const response = await Promise.resolve().then(() => fetchFn(`${relayRes.value}/v1/jobs`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'accept': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(spec),
      })).then(ok, () => err<TaskFailure>({ _tag: 'Transient', message: 'Failed to submit job to relay.' }))
      if (response._tag === 'Err')
        return emitError(response.error, command.json)
      if (!response.value.ok)
        return emitError({ _tag: 'Permanent', message: `Relay POST /v1/jobs returned HTTP ${response.value.status}.` }, command.json)

      const responseData = await response.value.json().catch(() => null)
      const registeredId = isPlainObject(responseData) && typeof responseData.id === 'string'
        ? responseData.id
        : jobId

      if (!command.watch) {
        stdout(command.json ? `${JSON.stringify({ id: registeredId, job: spec })}\n` : `${registeredId}\n`)
        return 0
      }

      if (!command.json)
        stdout(`Submitted ${registeredId}; watching stream...\n`)

      const watched = await watchJobStream({
        relayUrl: relayRes.value,
        jobId: registeredId,
        afterSeq: 0,
        ...(token ? { token } : {}),
        json: command.json,
        stdout,
        ...(deps.createWebSocket ? { createWebSocket: deps.createWebSocket } : {}),
      })
      if (watched._tag === 'Err')
        return emitError(watched.error, command.json)
      return watched.value.status === 'failed' ? 1 : 0
    }

    case 'Watch': {
      const relayRes = resolveRelayUrl(command.relayUrl, env)
      if (relayRes._tag === 'Err')
        return emitError(relayRes.error, command.json)

      const token = (command.token ?? env.PULLD_DAEMON_TOKEN ?? env.PULLD_BRIDGE_SECRET ?? env.PULLD_CLIENT_TOKEN ?? '').trim()
      const watched = await watchJobStream({
        relayUrl: relayRes.value,
        jobId: command.jobId,
        afterSeq: command.afterSeq,
        ...(token ? { token } : {}),
        json: command.json,
        stdout,
        ...(deps.createWebSocket ? { createWebSocket: deps.createWebSocket } : {}),
      })
      if (watched._tag === 'Err')
        return emitError(watched.error, command.json)
      return watched.value.status === 'failed' ? 1 : 0
    }

    case 'Cancel': {
      const relayRes = resolveRelayUrl(command.relayUrl, env)
      if (relayRes._tag === 'Err')
        return emitError(relayRes.error, command.json)

      const token = (command.token ?? env.PULLD_CLIENT_TOKEN ?? env.PULLD_DAEMON_TOKEN ?? env.PULLD_BRIDGE_SECRET ?? '').trim()
      const response = await Promise.resolve().then(() => fetchFn(
        `${relayRes.value}/v1/jobs/${encodeURIComponent(command.jobId)}/cancel`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'accept': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ reason: command.reason }),
        },
      )).then(ok, () => err<TaskFailure>({ _tag: 'Transient', message: 'Failed to cancel job on relay.' }))
      if (response._tag === 'Err')
        return emitError(response.error, command.json)
      if (!response.value.ok)
        return emitError({ _tag: 'Permanent', message: `Relay cancel returned HTTP ${response.value.status}.` }, command.json)

      stdout(command.json ? `${JSON.stringify({ id: command.jobId, cancelled: true, reason: command.reason })}\n` : `Cancelled ${command.jobId}\n`)
      return 0
    }
  }
}

function safeRealpath(filePath: string): string {
  try {
    return realpathSync(filePath)
  }
  catch {
    return resolve(filePath)
  }
}

const isMainModule = process.argv[1] !== undefined
  && safeRealpath(process.argv[1]) === safeRealpath(fileURLToPath(import.meta.url))

if (isMainModule) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`${message}\n`)
    process.exitCode = 1
  })
}
