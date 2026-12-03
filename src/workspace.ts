import type { AgentToolCall, AgentToolDefinition, AgentToolResult, Result } from './types.ts'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, readdir, readFile, readlink, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { err, ok } from './types.ts'

const execute = promisify(execFile)
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

export interface PreparedWorkspace {
  path: string
  headSha: string
  readOnly: boolean
  cleanup: () => Promise<void>
}

export interface ReadFileOptions {
  path: string
  startLine?: number
  maxLines?: number
  maxBytes?: number
}

export interface ReadFileOutput {
  path: string
  startLine: number
  endLine: number
  totalLines: number
  truncated: boolean
  content: string
}

export interface SearchCodeOptions {
  query: string
  directory?: string
  maxMatches?: number
  maxFiles?: number
}

export interface SearchCodeMatch {
  path: string
  line: number
  text: string
}

export interface SearchCodeOutput {
  query: string
  matches: SearchCodeMatch[]
  truncated: boolean
}

function insideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function isHiddenGitSegment(relPath: string): boolean {
  return relPath.split(/[\\/]/).includes('.git')
}

async function resolveContainedFile(workspaceRoot: string, userPath: string): Promise<Result<{ absolute: string, relativePath: string }>> {
  if (typeof userPath !== 'string' || !userPath.trim() || userPath.includes('\0') || isAbsolute(userPath))
    return err({ _tag: 'Configuration', message: 'File path must be a non-empty workspace-relative path.' })
  const normalized = userPath.replaceAll('\\', '/').replace(/^\.\//, '')
  if (normalized.split('/').some(segment => segment === '..' || segment === '.git'))
    return err({ _tag: 'Authorization', message: 'Path escapes workspace boundaries or references .git metadata.' })
  const canonicalRoot = await realpath(workspaceRoot).catch(() => null)
  if (!canonicalRoot)
    return err({ _tag: 'Configuration', message: 'Workspace root does not exist.' })
  const candidate = resolve(canonicalRoot, normalized)
  if (!insideRoot(canonicalRoot, candidate))
    return err({ _tag: 'Authorization', message: 'Path escapes the workspace root.' })
  const canonicalFile = await realpath(candidate).catch(() => null)
  if (!canonicalFile)
    return err({ _tag: 'Configuration', message: `File not found: ${normalized}.` })
  if (!insideRoot(canonicalRoot, canonicalFile) || isHiddenGitSegment(relative(canonicalRoot, canonicalFile)))
    return err({ _tag: 'Authorization', message: 'Resolved symlink leaves the workspace or enters .git.' })
  const info = await lstat(canonicalFile).catch(() => null)
  if (!info?.isFile())
    return err({ _tag: 'Configuration', message: `Target is not a regular file: ${normalized}.` })
  return ok({ absolute: canonicalFile, relativePath: relative(canonicalRoot, canonicalFile).replaceAll('\\', '/') })
}

/**
 * Bounded paginated file reader for read-only review inspection.
 * Refuses path traversal, symlinks outside the workspace, binary files, and `.git` reads.
 */
export async function reviewReadFile(workspaceRoot: string, options: ReadFileOptions): Promise<Result<ReadFileOutput>> {
  const target = await resolveContainedFile(workspaceRoot, options.path)
  if (target._tag === 'Err')
    return target
  const maxBytes = Math.min(262_144, Math.max(1024, options.maxBytes ?? 65_536))
  const startLine = Math.max(1, Math.floor(options.startLine ?? 1))
  const maxLines = Math.min(300, Math.max(1, Math.floor(options.maxLines ?? 200)))
  const raw = await readFile(target.value.absolute).catch(() => null)
  if (!raw)
    return err({ _tag: 'Transient', message: `Cannot read file: ${target.value.relativePath}.` })
  // Reject binary payloads containing NUL bytes in the leading slice.
  if (raw.subarray(0, Math.min(raw.byteLength, 4096)).includes(0))
    return err({ _tag: 'Configuration', message: `Binary file cannot be read as text: ${target.value.relativePath}.` })
  const text = raw.toString('utf8')
  const allLines = text.split('\n')
  const slice = allLines.slice(startLine - 1, startLine - 1 + maxLines)
  let content = ''
  let endLine = startLine - 1
  let truncated = startLine - 1 + slice.length < allLines.length
  for (let index = 0; index < slice.length; index++) {
    const formatted = `${startLine + index}: ${slice[index]!}`
    const next = content.length === 0 ? formatted : `${content}\n${formatted}`
    if (Buffer.byteLength(next, 'utf8') > maxBytes) {
      truncated = true
      break
    }
    content = next
    endLine = startLine + index
  }
  return ok({
    path: target.value.relativePath,
    startLine,
    endLine: Math.max(startLine, endLine),
    totalLines: allLines.length,
    truncated,
    content,
  })
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.nuxt', '.output', '.next', 'coverage', '.turbo', 'target', 'vendor'])

/**
 * Bounded literal text search across a workspace.
 * Never spawns external shells or reads outside the workspace boundary.
 */
export async function reviewSearchCode(workspaceRoot: string, options: SearchCodeOptions): Promise<Result<SearchCodeOutput>> {
  const query = options.query
  if (typeof query !== 'string' || query.length < 2 || query.length > 256)
    return err({ _tag: 'Configuration', message: 'Search query must be between 2 and 256 characters.' })
  const canonicalRoot = await realpath(workspaceRoot).catch(() => null)
  if (!canonicalRoot)
    return err({ _tag: 'Configuration', message: 'Workspace root does not exist.' })
  let startDir = canonicalRoot
  if (options.directory) {
    const clean = options.directory.replaceAll('\\', '/').replace(/^\.\//, '')
    if (isAbsolute(clean) || clean.split('/').some(segment => segment === '..' || segment === '.git'))
      return err({ _tag: 'Authorization', message: 'Search directory escapes the workspace root.' })
    const resolved = await realpath(resolve(canonicalRoot, clean)).catch(() => null)
    if (!resolved || !insideRoot(canonicalRoot, resolved))
      return err({ _tag: 'Authorization', message: 'Search directory does not exist inside the workspace.' })
    startDir = resolved
  }
  const maxMatches = Math.min(100, Math.max(1, Math.floor(options.maxMatches ?? 40)))
  const maxFiles = Math.min(2000, Math.max(1, Math.floor(options.maxFiles ?? 500)))
  const matches: SearchCodeMatch[] = []
  let filesScanned = 0
  let truncated = false
  const queue: string[] = [startDir]

  while (queue.length > 0 && !truncated) {
    const current = queue.shift()!
    const entries = await readdir(current, { withFileTypes: true }).catch(() => [])
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name) || entry.isSymbolicLink())
        continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        queue.push(full)
        continue
      }
      if (!entry.isFile())
        continue
      filesScanned++
      if (filesScanned > maxFiles) {
        truncated = true
        break
      }
      const info = await lstat(full).catch(() => null)
      if (!info || info.size > 512 * 1024)
        continue
      const buf = await readFile(full).catch(() => null)
      if (!buf || buf.subarray(0, Math.min(buf.byteLength, 2048)).includes(0))
        continue
      const rel = relative(canonicalRoot, full).replaceAll('\\', '/')
      const lines = buf.toString('utf8').split('\n')
      for (let idx = 0; idx < lines.length; idx++) {
        if (!lines[idx]!.includes(query))
          continue
        matches.push({ path: rel, line: idx + 1, text: lines[idx]!.slice(0, 240) })
        if (matches.length >= maxMatches) {
          truncated = true
          break
        }
      }
      if (truncated)
        break
    }
  }
  return ok({ query, matches, truncated })
}

/**
 * Prepares a detached Git worktree pinned to an exact commit SHA without touching the primary checkout.
 */
export async function prepareGitWorktree(options: {
  repositoryPath: string
  commitSha: string
  readOnly?: boolean
  prefix?: string
}): Promise<Result<PreparedWorkspace>> {
  if (!shaPattern.test(options.commitSha))
    return err({ _tag: 'Configuration', message: 'Preparing a workspace requires a full commit SHA.' })
  const repoRoot = await realpath(options.repositoryPath).catch(() => null)
  if (!repoRoot)
    return err({ _tag: 'Configuration', message: 'Configured repository checkout does not exist.' })
  const verify = await execute('git', ['-C', repoRoot, 'cat-file', '-e', `${options.commitSha}^{commit}`], { timeout: 15_000 })
    .then(() => ok(undefined))
    .catch(() => err({ _tag: 'Transient', message: `Commit ${options.commitSha.slice(0, 12)} is not present in the local checkout.` }))
  if (verify._tag === 'Err')
    return verify
  const tempRoot = await mkdtemp(join(tmpdir(), options.prefix ?? 'octorun-wt-'))
  const worktreePath = join(tempRoot, 'worktree')
  const added = await execute('git', ['-C', repoRoot, 'worktree', 'add', '--detach', worktreePath, options.commitSha], { timeout: 30_000 })
    .then(() => ok(undefined))
    .catch(async (error: unknown) => {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => {
        // Best-effort cleanup after failed worktree creation.
      })
      return err({ _tag: 'Transient', message: `Failed to create detached git worktree: ${error instanceof Error ? error.message : String(error)}` })
    })
  if (added._tag === 'Err')
    return added
  let cleaned = false
  return ok({
    path: worktreePath,
    headSha: options.commitSha,
    readOnly: options.readOnly !== false,
    async cleanup() {
      if (cleaned)
        return
      cleaned = true
      await execute('git', ['-C', repoRoot, 'worktree', 'remove', '--force', worktreePath], { timeout: 30_000 }).catch(() => {
        // Fallback cleanup removes the directory and prunes stale worktree metadata below.
      })
      await rm(tempRoot, { recursive: true, force: true }).catch(() => {
        // Best-effort cleanup of temp parent directory.
      })
      await execute('git', ['-C', repoRoot, 'worktree', 'prune'], { timeout: 15_000 }).catch(() => {
        // Prune is best-effort after worktree removal.
      })
    },
  })
}

async function hashWorkspaceEntry(workspacePath: string, relativePath: string): Promise<string> {
  const fullPath = resolve(workspacePath, relativePath)
  try {
    const info = await lstat(fullPath)
    if (info.isSymbolicLink()) {
      const target = await readlink(fullPath)
      return `link:${createHash('sha256').update(target).digest('hex')}`
    }
    if (info.isDirectory())
      return 'dir'
    const content = await readFile(fullPath)
    return `file:${info.size}:${createHash('sha256').update(content).digest('hex')}`
  }
  catch {
    return 'missing'
  }
}

/** Captures git status and content hashes for dirty/untracked entries so post-review checks detect any mutation. */
export async function captureWorkspaceStatus(workspacePath: string): Promise<Result<string>> {
  const status = await execute('git', ['-C', workspacePath, 'status', '--porcelain=v1', '--untracked-files=all', '-z'], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 })
    .then(result => ok(result.stdout))
    .catch(() => err({ _tag: 'Transient', message: 'Unable to verify git worktree cleanliness.' }))
  if (status._tag === 'Err')
    return status
  if (status.value.length === 0)
    return ok('')
  const tokens = status.value.split('\0')
  const entries: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token || token.length < 4)
      continue
    const code = token.slice(0, 2)
    const entryPath = token.slice(3)
    // Renamed/copied records in `-z` format emit an extra NUL-terminated original path.
    if (code.includes('R') || code.includes('C'))
      i++
    const fingerprint = await hashWorkspaceEntry(workspacePath, entryPath)
    entries.push(`${code}\t${entryPath}\t${fingerprint}`)
  }
  return ok(entries.join('\n'))
}

/** Checks that a read-only review worktree still matches its pre-review git status and content hashes (clean by default). */
export async function verifyWorkspaceClean(workspacePath: string, baseline = ''): Promise<Result<void>> {
  const status = await captureWorkspaceStatus(workspacePath)
  if (status._tag === 'Err')
    return status
  return status.value === baseline
    ? ok(undefined)
    : err({ _tag: 'Authorization', message: 'A read-only review modified files inside the workspace.' })
}

export interface ReviewToolBundle {
  tools: AgentToolDefinition[]
  onToolCall: (call: AgentToolCall) => Promise<AgentToolResult>
}

/**
 * Builds controller-owned read-only review tools (`review_read`, `review_search`, optional `review_proof`)
 * for tool-capable API providers.
 */
export function createWorkspaceReviewTools(options: {
  workspace: string
  runProof?: (source: string) => Promise<Result<{ outcome: string, output: string, sourceSha256: string, sandboxMode: string }>>
}): ReviewToolBundle {
  const tools: AgentToolDefinition[] = [
    {
      name: 'review_read',
      description: 'Read a bounded slice of lines from one file in the prepared repository worktree.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
          startLine: { type: 'integer', description: '1-based starting line number' },
          maxLines: { type: 'integer', description: 'Maximum lines to read (up to 300)' },
        },
        required: ['path'],
      },
    },
    {
      name: 'review_search',
      description: 'Run a bounded literal substring search inside the prepared repository worktree.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Literal text to search for' },
          directory: { type: 'string', description: 'Optional workspace-relative subdirectory' },
          maxMatches: { type: 'integer', description: 'Maximum matches to return (up to 100)' },
        },
        required: ['query'],
      },
    },
  ]
  if (options.runProof) {
    tools.push({
      name: 'review_proof',
      description: 'Execute one sandboxed read-only Node TypeScript proof script against exported modules in this worktree. Allowed once per review.',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: 'Self-contained TypeScript proof source (<= 20000 bytes)' },
        },
        required: ['source'],
      },
    })
  }
  return {
    tools,
    async onToolCall(call: AgentToolCall): Promise<AgentToolResult> {
      const args = isRecord(call.arguments) ? call.arguments : {}
      if (call.name === 'review_read') {
        const read = await reviewReadFile(options.workspace, {
          path: typeof args.path === 'string' ? args.path : '',
          ...(typeof args.startLine === 'number' ? { startLine: args.startLine } : {}),
          ...(typeof args.maxLines === 'number' ? { maxLines: args.maxLines } : {}),
        })
        return read._tag === 'Err'
          ? { callId: call.id, content: JSON.stringify({ error: read.error.message }), isError: true }
          : { callId: call.id, content: JSON.stringify(read.value) }
      }
      if (call.name === 'review_search') {
        const found = await reviewSearchCode(options.workspace, {
          query: typeof args.query === 'string' ? args.query : '',
          ...(typeof args.directory === 'string' ? { directory: args.directory } : {}),
          ...(typeof args.maxMatches === 'number' ? { maxMatches: args.maxMatches } : {}),
        })
        return found._tag === 'Err'
          ? { callId: call.id, content: JSON.stringify({ error: found.error.message }), isError: true }
          : { callId: call.id, content: JSON.stringify(found.value) }
      }
      if (call.name === 'review_proof' && options.runProof) {
        const source = typeof args.source === 'string' ? args.source : ''
        const proof = await options.runProof(source)
        return proof._tag === 'Err'
          ? { callId: call.id, content: JSON.stringify({ error: proof.error.message }), isError: true }
          : { callId: call.id, content: JSON.stringify(proof.value) }
      }
      return { callId: call.id, content: JSON.stringify({ error: `Unknown review tool: ${call.name}` }), isError: true }
    },
  }
}
