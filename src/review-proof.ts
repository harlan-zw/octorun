import type { ProofMode } from './config.ts'
import type { Result } from './types.ts'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, constants, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { err, ok } from './types.ts'

export const REVIEW_PROOF_MAX_SOURCE_BYTES = 20_000
export const REVIEW_PROOF_MAX_OUTPUT_CHARS = 12_000
export const REVIEW_PROOF_TIMEOUT_MS = 30_000

export type ReviewProofOutcome
  = | { _tag: 'Passed', exitCode: 0, output: string }
    | { _tag: 'Failed', exitCode: number | null, output: string }
    | { _tag: 'TimedOut', output: string }
    | { _tag: 'LaunchFailed', reason: string }

export interface ReviewProofReceipt {
  sourceSha256: string
  sandboxMode: Exclude<ProofMode, 'off'>
  startedAt: string
  outcome: ReviewProofOutcome
}

export interface ReviewProofRunnerOptions {
  workspace: string
  mode: ProofMode
  timeoutMs?: number
  bwrapPath?: string
  now?: () => Date
}

export interface ReviewProofRunner {
  run: (source: string) => Promise<Result<ReviewProofReceipt>>
  receipt: () => ReviewProofReceipt | null
}

const secretPatterns = [
  /gh[pousr]_\w{20,}/g,
  /github_pat_\w{20,}/g,
  /sk-[\w-]{20,}/g,
  /Bearer\s+[\w.~+/-]+=*/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
]

export function redactProofOutput(text: string): string {
  let clean = text
  for (const pattern of secretPatterns)
    clean = clean.replace(pattern, '[REDACTED]')
  return clean.slice(-REVIEW_PROOF_MAX_OUTPUT_CHARS)
}

/** Detects whether Linux Bubblewrap (`bwrap`) is installed and executable. */
export async function detectBubblewrap(bwrapPath = '/usr/bin/bwrap'): Promise<boolean> {
  if (process.platform !== 'linux')
    return false
  return access(bwrapPath, constants.X_OK).then(() => true, () => false)
}

function buildNodeProofArguments(workspace: string, proofScriptPath: string): string[] {
  return [
    '--disable-sigusr1',
    '--experimental-strip-types',
    '--permission',
    `--allow-fs-read=${workspace}`,
    `--allow-fs-read=${proofScriptPath}`,
    proofScriptPath,
  ]
}

async function buildBwrapLaunch(workspace: string, sourcePath: string, bwrapPath: string): Promise<{ binary: string, args: string[] }> {
  const nodePath = await realpath(process.execPath)
  const args = [
    '--die-with-parent',
    '--unshare-user',
    '--unshare-pid',
    '--as-pid-1',
    '--unshare-ipc',
    '--unshare-uts',
    '--unshare-cgroup',
    '--unshare-net',
    '--cap-drop',
    'ALL',
  ]
  for (const systemPath of ['/usr', '/lib', '/lib64', '/bin', '/sbin']) {
    const exists = await stat(systemPath).then(() => true, () => false)
    if (exists)
      args.push('--ro-bind', systemPath, systemPath)
  }
  args.push(
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/run',
    '--dir',
    '/tmp/home',
    '--dir',
    '/run/proof',
    '--ro-bind',
    nodePath,
    '/run/proof/node',
    '--ro-bind',
    sourcePath,
    '/run/proof/proof.ts',
    '--ro-bind',
    workspace,
    workspace,
    '--clearenv',
    '--setenv',
    'HOME',
    '/tmp/home',
    '--setenv',
    'LANG',
    'C.UTF-8',
    '--chdir',
    workspace,
    '--',
    '/run/proof/node',
    ...buildNodeProofArguments(workspace, '/run/proof/proof.ts'),
  )
  return { binary: bwrapPath, args }
}

async function executeProofProcess(binary: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<ReviewProofOutcome> {
  return new Promise<ReviewProofOutcome>((resolve) => {
    const child = spawn(binary, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    let collected = 0
    let timedOut = false
    let settled = false
    const finish = (outcome: ReviewProofOutcome) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      resolve(outcome)
    }
    const push = (chunk: Buffer) => {
      if (collected >= REVIEW_PROOF_MAX_OUTPUT_CHARS * 4)
        return
      collected += chunk.byteLength
      chunks.push(chunk)
    }
    child.stdout?.on('data', (chunk: Buffer) => push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    child.stderr?.on('data', (chunk: Buffer) => push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    const timer = setTimeout(() => {
      timedOut = true
      try {
        if (child.pid !== undefined)
          process.kill(-child.pid, 'SIGKILL')
        else
          child.kill('SIGKILL')
      }
      catch {
        // Process already exited.
      }
    }, timeoutMs)
    timer.unref()
    child.on('error', (error: Error) => {
      finish({ _tag: 'LaunchFailed', reason: redactProofOutput(error.message).slice(0, 500) })
    })
    child.on('exit', (code) => {
      const output = redactProofOutput(Buffer.concat(chunks).toString('utf8'))
      if (timedOut)
        finish({ _tag: 'TimedOut', output })
      else if (code === 0)
        finish({ _tag: 'Passed', exitCode: 0, output })
      else
        finish({ _tag: 'Failed', exitCode: code, output })
    })
  })
}

/**
 * Creates a single-shot sandboxed proof runner for one review run.
 *
 * Executes at most one bounded Node TypeScript proof script with zero credentials,
 * read-only workspace access, and optional Linux Bubblewrap isolation.
 */
export function createReviewProofRunner(options: ReviewProofRunnerOptions): ReviewProofRunner {
  const timeoutMs = options.timeoutMs ?? REVIEW_PROOF_TIMEOUT_MS
  const bwrapPath = options.bwrapPath ?? '/usr/bin/bwrap'
  const now = options.now ?? (() => new Date())
  let used = false
  let saved: ReviewProofReceipt | null = null

  return {
    async run(source: string): Promise<Result<ReviewProofReceipt>> {
      if (options.mode === 'off')
        return err({ _tag: 'Authorization', message: 'Proof execution is disabled by repository policy.' })
      if (used)
        return err({ _tag: 'Capacity', message: 'Only one controller proof invocation is allowed per review run.' })
      if (typeof source !== 'string' || !source.trim() || Buffer.byteLength(source, 'utf8') > REVIEW_PROOF_MAX_SOURCE_BYTES)
        return err({ _tag: 'Configuration', message: `Proof source must be non-empty TypeScript up to ${REVIEW_PROOF_MAX_SOURCE_BYTES} bytes.` })

      const canonicalWorkspace = await realpath(options.workspace).catch(() => null)
      if (!canonicalWorkspace)
        return err({ _tag: 'Configuration', message: 'The review workspace does not exist for proof execution.' })

      if (options.mode === 'bwrap') {
        const available = await detectBubblewrap(bwrapPath)
        if (!available)
          return err({ _tag: 'Configuration', message: 'Bubblewrap (bwrap) is required for bwrap proof mode but is not installed.' })
      }

      used = true
      const startedAt = now().toISOString()
      const sourceSha256 = createHash('sha256').update(source).digest('hex')
      const dir = await mkdtemp(join(tmpdir(), 'octorun-proof-'))
      const proofPath = join(dir, 'proof.ts')
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await writeFile(proofPath, source, { flag: 'wx', mode: 0o400 })
        const launch = options.mode === 'bwrap'
          ? await buildBwrapLaunch(canonicalWorkspace, proofPath, bwrapPath)
          : { binary: process.execPath, args: buildNodeProofArguments(canonicalWorkspace, proofPath) }
        const cleanEnv: NodeJS.ProcessEnv = { HOME: dir, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' }
        const outcome = await executeProofProcess(launch.binary, launch.args, canonicalWorkspace, cleanEnv, timeoutMs)
        const receipt: ReviewProofReceipt = { sourceSha256, sandboxMode: options.mode, startedAt, outcome }
        saved = receipt
        return ok(receipt)
      }
      finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {
          // Best-effort cleanup of temporary proof directory.
        })
      }
    },
    receipt() {
      return saved
    },
  }
}
