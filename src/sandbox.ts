import type { DriverSandboxPaths } from './drivers/types.ts'
import type { DaemonProfile } from './profile.ts'
import type { JobSpec, TrustTier } from './protocol.ts'
import type { Result, TaskFailure } from './types.ts'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { resolveRepoMcps } from './profile.ts'
import { MAX_SNAPSHOT_BYTES } from './protocol.ts'
import { err, ok } from './types.ts'

const execFileAsync = promisify(execFile)

export const MAX_SNAPSHOT_ENTRIES = 10_000
export const MAX_SNAPSHOT_UNCOMPRESSED_BYTES = 100 * 1024 * 1024

export interface TarSafetyLimits {
  maxEntries?: number
  maxUncompressedBytes?: number
}

const DISALLOWED_TAR_ENTRY_TYPES: Readonly<Record<string, string>> = {
  l: 'symlink',
  h: 'hardlink',
  c: 'character device',
  b: 'block device',
  p: 'FIFO',
}

// GNU tar: "-rw-r--r-- user/group      123 2026-01-01 00:00 ./path"
const GNU_TAR_LINE_PATTERN = /^([a-zA-Z-][rwxstST-]{9}[+@.]?)\s+\S+\s+(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})? (.+)$/
// BSD tar: "-rw-r--r--  0 user group     123 Jan  1 00:00 ./path"
const BSD_TAR_LINE_PATTERN = /^([a-zA-Z-][rwxstST-]{9}[+@.]?)\s+\d+\s+\S+\s+\S+\s+(\d+)\s+[A-Z][a-z]{2}\s+\d{1,2}\s+(?:\d{2}:\d{2}|\d{4}) (.+)$/

function parseTarListingLine(line: string): { typeChar: string, size: number, entryPath: string } | null {
  const match = GNU_TAR_LINE_PATTERN.exec(line) ?? BSD_TAR_LINE_PATTERN.exec(line)
  if (!match)
    return null
  const mode = match[1]!
  const size = Number(match[2]!)
  const entryPath = match[3]!
  if (!Number.isSafeInteger(size) || size < 0)
    return null
  return {
    typeChar: mode[0]!,
    size,
    entryPath,
  }
}

export async function inspectTarArchiveSafety(
  tarPath: string,
  limits?: TarSafetyLimits,
): Promise<Result<{ entryCount: number, totalBytes: number }, TaskFailure>> {
  const maxEntries = limits?.maxEntries ?? MAX_SNAPSHOT_ENTRIES
  const maxUncompressedBytes = limits?.maxUncompressedBytes ?? MAX_SNAPSHOT_UNCOMPRESSED_BYTES

  const listed = await execFileAsync('tar', ['-tvzf', tarPath], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  }).then(
    result => ok(result.stdout),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      return err<TaskFailure>({
        _tag: 'Permanent',
        message: `Failed to inspect snapshot archive: ${message}`,
      })
    },
  )
  if (listed._tag === 'Err')
    return listed

  let entryCount = 0
  let totalBytes = 0

  for (const rawLine of listed.value.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (line.length === 0)
      continue

    const typeChar = line[0]!
    const disallowedLabel = DISALLOWED_TAR_ENTRY_TYPES[typeChar]
    if (disallowedLabel) {
      return err({
        _tag: 'Authorization',
        message: `Snapshot archive contains disallowed ${disallowedLabel} entry: ${line.slice(0, 200)}`,
      })
    }

    if (typeChar !== '-' && typeChar !== 'd') {
      return err({
        _tag: 'Authorization',
        message: `Snapshot archive contains unsupported entry type "${typeChar}": ${line.slice(0, 200)}`,
      })
    }

    const parsed = parseTarListingLine(line)
    if (!parsed) {
      return err({
        _tag: 'Permanent',
        message: `Snapshot archive contains unrecognized tar listing entry: ${line.slice(0, 200)}`,
      })
    }

    const { entryPath, size } = parsed
    if (entryPath.includes('\0') || entryPath.startsWith('/') || entryPath.startsWith('\\')) {
      return err({
        _tag: 'Authorization',
        message: `Snapshot archive contains absolute or invalid path entry: ${entryPath}`,
      })
    }

    const segments = entryPath.split(/[\\/]/)
    if (segments.includes('..')) {
      return err({
        _tag: 'Authorization',
        message: `Snapshot archive contains path traversal entry: ${entryPath}`,
      })
    }

    entryCount++
    if (entryCount > maxEntries) {
      return err({
        _tag: 'Capacity',
        message: `Snapshot archive exceeds maximum entry count (${maxEntries}).`,
      })
    }

    totalBytes += size
    if (totalBytes > maxUncompressedBytes) {
      return err({
        _tag: 'Capacity',
        message: `Snapshot archive exceeds maximum uncompressed size (${maxUncompressedBytes} bytes).`,
      })
    }
  }

  return ok({ entryCount, totalBytes })
}

export const FORBIDDEN_HOST_SUFFIXES: readonly string[] = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.config/gh',
  '.git-credentials',
  '.gitconfig',
  '.netrc',
  '.claude/.credentials.json',
  '.codex/auth.json',
  '.local/share/opencode/auth.json',
  '.gemini/antigravity-cli/antigravity-oauth-token',
  '.config/antigravity/plugin-secrets.json',
]

const FORBIDDEN_EXACT_DIRS = new Set<string>([
  '/',
  '/home',
  '/root',
  '/tmp',
  '/run',
  '/proc',
  '/sys',
  '/etc',
  '/var',
])

const FORBIDDEN_SYSTEM_PREFIXES: readonly string[] = [
  '/proc',
  '/sys',
  '/etc',
  '/root',
  '/run',
]

const BWRAP_SYSTEM_RO_BINDS: readonly string[] = [
  '/usr',
  '/lib',
  '/lib64',
  '/bin',
  '/sbin',
  '/etc/resolv.conf',
  '/etc/hosts',
  '/etc/nsswitch.conf',
  '/etc/ssl/certs',
  '/etc/ca-certificates',
  '/etc/ld.so.cache',
]

const STRIPPED_WORKSPACE_ENTRIES = new Set<string>([
  '.claude',
  '.codex',
  '.opencode',
  '.gemini',
  '.mcp.json',
  'opencode.json',
  'opencode.jsonc',
  '.gitmodules',
  '.env',
])

function normalizePosix(value: string): string {
  const replaced = value.replace(/\\/g, '/')
  if (replaced === '/')
    return '/'
  return replaced.replace(/\/+$/, '')
}

function getEffectiveHome(): string {
  return process.env.HOME && process.env.HOME.trim().length > 0
    ? process.env.HOME
    : homedir()
}

const HOME_BRACE_VAR = `${'$'}{HOME}`

function expandHomePrefix(rawPath: string): string | null {
  if (rawPath === '~')
    return getEffectiveHome()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\'))
    return join(getEffectiveHome(), rawPath.slice(2))
  if (rawPath.startsWith('~'))
    return null
  if (rawPath === '$HOME' || rawPath === HOME_BRACE_VAR)
    return getEffectiveHome()
  if (rawPath.startsWith('$HOME/') || rawPath.startsWith('$HOME\\'))
    return join(getEffectiveHome(), rawPath.slice(6))
  if (rawPath.startsWith(`${HOME_BRACE_VAR}/`) || rawPath.startsWith(`${HOME_BRACE_VAR}\\`))
    return join(getEffectiveHome(), rawPath.slice(8))
  return rawPath
}

function matchesForbiddenSuffix(normalizedPath: string, suffix: string): boolean {
  const cleanSuffix = normalizePosix(suffix.trim()).replace(/^\.\//, '')
  if (cleanSuffix.length === 0)
    return false
  if (cleanSuffix.startsWith('/'))
    return normalizedPath === cleanSuffix || normalizedPath.startsWith(`${cleanSuffix}/`)
  return (
    normalizedPath === cleanSuffix
    || normalizedPath.endsWith(`/${cleanSuffix}`)
    || normalizedPath.includes(`/${cleanSuffix}/`)
    || normalizedPath.startsWith(`${cleanSuffix}/`)
  )
}

export function isPermittedHostPath(candidatePath: string, extraForbidden?: readonly string[]): boolean {
  if (typeof candidatePath !== 'string')
    return false
  const trimmed = candidatePath.trim()
  if (trimmed.length === 0 || trimmed.includes('\0'))
    return false

  const rawSegments = trimmed.split(/[\\/]/)
  if (rawSegments.includes('..'))
    return false

  const expanded = expandHomePrefix(trimmed)
  if (expanded === null)
    return false

  const resolved = resolve(expanded)
  const normalizedResolved = normalizePosix(resolved)
  const normalizedRaw = normalizePosix(trimmed)
  const normalizedHome = normalizePosix(resolve(getEffectiveHome()))

  if (FORBIDDEN_EXACT_DIRS.has(normalizedResolved) || normalizedResolved === normalizedHome)
    return false

  for (const prefix of FORBIDDEN_SYSTEM_PREFIXES) {
    if (normalizedResolved === prefix || normalizedResolved.startsWith(`${prefix}/`))
      return false
  }

  const allForbidden = extraForbidden
    ? [...FORBIDDEN_HOST_SUFFIXES, ...extraForbidden]
    : FORBIDDEN_HOST_SUFFIXES

  for (const suffix of allForbidden) {
    if (matchesForbiddenSuffix(normalizedResolved, suffix) || matchesForbiddenSuffix(normalizedRaw, suffix))
      return false
  }

  return true
}

export function validateGuardPath(workspaceDir: string, requestedPath: string): boolean {
  if (typeof workspaceDir !== 'string' || typeof requestedPath !== 'string')
    return false
  const trimmedWorkspace = workspaceDir.trim()
  const trimmedRequest = requestedPath.trim()
  if (
    trimmedWorkspace.length === 0
    || trimmedRequest.length === 0
    || trimmedWorkspace.includes('\0')
    || trimmedRequest.includes('\0')
  ) {
    return false
  }

  const expanded = expandHomePrefix(trimmedRequest)
  if (expanded === null)
    return false

  const base = resolve(trimmedWorkspace)
  const target = resolve(base, expanded)
  const rel = relative(base, target)

  if (rel === '')
    return true
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel))
    return false
  return true
}

export function createPathGuardHookScript(workspaceDir: string): string {
  const resolvedWorkspace = resolve(workspaceDir)
  return `#!/usr/bin/env node
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

const WORKSPACE_DIR = ${JSON.stringify(resolvedWorkspace)}
const INSPECTED_FIELDS = ['file_path', 'path', 'pattern']

function getEffectiveHome() {
  return process.env.HOME && process.env.HOME.trim().length > 0 ? process.env.HOME : homedir()
}

function expandHomePrefix(rawPath) {
  if (rawPath === '~') return getEffectiveHome()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\\\')) return join(getEffectiveHome(), rawPath.slice(2))
  if (rawPath.startsWith('~')) return null
  if (rawPath === '$HOME' || rawPath === '\${HOME}') return getEffectiveHome()
  if (rawPath.startsWith('$HOME/') || rawPath.startsWith('$HOME\\\\')) return join(getEffectiveHome(), rawPath.slice(6))
  if (rawPath.startsWith('\${HOME}/') || rawPath.startsWith('\${HOME}\\\\')) return join(getEffectiveHome(), rawPath.slice(8))
  return rawPath
}

function validateGuardPath(baseDir, requestedPath) {
  if (typeof requestedPath !== 'string') return false
  const trimmed = requestedPath.trim()
  if (trimmed.length === 0 || trimmed.includes('\\0')) return false
  const expanded = expandHomePrefix(trimmed)
  if (expanded === null) return false
  const base = resolve(baseDir)
  const target = resolve(base, expanded)
  const rel = relative(base, target)
  if (rel === '') return true
  if (rel === '..' || rel.startsWith(\`..\${sep}\`) || rel.startsWith('../') || isAbsolute(rel)) return false
  return true
}

const chunks = []
for await (const chunk of process.stdin) {
  chunks.push(chunk)
}
const raw = Buffer.concat(chunks).toString('utf8').trim()
if (raw.length === 0) {
  process.exit(0)
}

let payload
try {
  payload = JSON.parse(raw)
}
catch {
  process.stderr.write('Blocked path outside workspace: malformed hook input\\n')
  process.exit(2)
}

const toolInput = payload && typeof payload === 'object' ? payload.tool_input : null
if (toolInput && typeof toolInput === 'object') {
  for (const field of INSPECTED_FIELDS) {
    const candidate = toolInput[field]
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      if (!validateGuardPath(WORKSPACE_DIR, candidate)) {
        process.stderr.write(\`Blocked path outside workspace: \${candidate}\\n\`)
        process.exit(2)
      }
    }
  }
}

process.exit(0)
`
}

export interface BwrapOptions {
  workspaceDir: string
  agentConfigDir: string
  trustTier: TrustTier
  extraRoBinds?: ReadonlyArray<{ host: string, guest?: string }>
  writableAuthDirs?: ReadonlyArray<string>
  unshareNet?: boolean
}

export function buildBwrapCommand(
  options: BwrapOptions,
  command: string,
  args: string[],
  env: Record<string, string>,
): { command: string, args: string[], env: Record<string, string> } {
  const resolvedWorkspace = resolve(options.workspaceDir)
  const resolvedAgentConfig = resolve(options.agentConfigDir)
  const resolvedHome = resolve(getEffectiveHome())

  const bwrapArgs: string[] = [
    '--die-with-parent',
    '--new-session',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--cap-drop',
    'ALL',
  ]

  if (options.unshareNet === true)
    bwrapArgs.push('--unshare-net')

  bwrapArgs.push(
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/run',
  )

  for (const sysPath of BWRAP_SYSTEM_RO_BINDS) {
    if (existsSync(sysPath))
      bwrapArgs.push('--ro-bind', sysPath, sysPath)
  }

  bwrapArgs.push('--bind', resolvedWorkspace, resolvedWorkspace)
  bwrapArgs.push('--ro-bind', resolvedAgentConfig, resolvedAgentConfig)

  if (options.extraRoBinds) {
    for (const bind of options.extraRoBinds) {
      const hostPath = resolve(bind.host)
      if (hostPath === '/' || hostPath === resolvedHome)
        continue
      const guestPath = bind.guest ? resolve(bind.guest) : hostPath
      bwrapArgs.push('--ro-bind', hostPath, guestPath)
    }
  }

  if (options.writableAuthDirs) {
    for (const authDir of options.writableAuthDirs) {
      const resolvedAuth = resolve(authDir)
      if (resolvedAuth === '/' || resolvedAuth === resolvedHome)
        continue
      bwrapArgs.push('--bind', resolvedAuth, resolvedAuth)
    }
  }

  bwrapArgs.push('--chdir', resolvedWorkspace, '--', command, ...args)

  return {
    command: 'bwrap',
    args: bwrapArgs,
    env: { ...env },
  }
}

export interface PrepareSandboxOptions {
  job: JobSpec
  profile: DaemonProfile
  snapshotArchive?: Buffer
  bwrapAvailable?: boolean
  baseTempDir?: string
}

export interface PreparedSandbox {
  paths: DriverSandboxPaths
  workspaceDir: string
  cleanup: () => Promise<void>
}

async function verifyNoEscapingSymlinks(
  workspaceDir: string,
  realWorkspaceDir: string,
  currentDir: string,
): Promise<Result<void, TaskFailure>> {
  const entries = await readdir(currentDir)
  for (const entryName of entries) {
    const entryPath = join(currentDir, entryName)
    const info = await lstat(entryPath)
    if (info.isSymbolicLink()) {
      const linkTarget = await readlink(entryPath)
      const resolvedTarget = isAbsolute(linkTarget)
        ? resolve(linkTarget)
        : resolve(dirname(entryPath), linkTarget)
      if (!validateGuardPath(workspaceDir, resolvedTarget)) {
        return err({
          _tag: 'Authorization',
          message: `Snapshot contains symlink escaping workspace: ${relative(workspaceDir, entryPath)}`,
        })
      }
      const realTarget = await realpath(entryPath).catch(() => {
        // Dangling symlink target does not exist on disk; fall back to lexical resolvedTarget.
        return resolvedTarget
      })
      if (!validateGuardPath(realWorkspaceDir, realTarget)) {
        return err({
          _tag: 'Authorization',
          message: `Snapshot contains symlink escaping workspace: ${relative(workspaceDir, entryPath)}`,
        })
      }
      continue
    }
    if (info.isDirectory()) {
      const nested = await verifyNoEscapingSymlinks(workspaceDir, realWorkspaceDir, entryPath)
      if (nested._tag === 'Err')
        return nested
    }
    else if (!info.isFile()) {
      await rm(entryPath, { recursive: true, force: true })
    }
  }
  return ok(undefined)
}

async function stripUntrustedWorkspaceArtifacts(currentDir: string): Promise<void> {
  const entries = await readdir(currentDir)
  for (const entryName of entries) {
    const entryPath = join(currentDir, entryName)
    if (STRIPPED_WORKSPACE_ENTRIES.has(entryName)) {
      await rm(entryPath, { recursive: true, force: true })
      continue
    }
    const info = await lstat(entryPath)
    if (!info.isDirectory())
      continue
    if (entryName === '.git') {
      await rm(join(entryPath, 'hooks'), { recursive: true, force: true })
      continue
    }
    await stripUntrustedWorkspaceArtifacts(entryPath)
  }
}

async function copyPermittedTree(sourcePath: string, destPath: string): Promise<void> {
  const info = await lstat(sourcePath)
  if (info.isSymbolicLink())
    return
  if (info.isFile()) {
    await mkdir(dirname(destPath), { recursive: true })
    await copyFile(sourcePath, destPath)
    await chmod(destPath, 0o444)
    return
  }
  if (info.isDirectory()) {
    await mkdir(destPath, { recursive: true })
    const entries = await readdir(sourcePath)
    for (const entryName of entries) {
      const childSource = join(sourcePath, entryName)
      if (!isPermittedHostPath(childSource))
        continue
      await copyPermittedTree(childSource, join(destPath, entryName))
    }
  }
}

async function projectHostPaths(
  paths: readonly string[],
  destRoot: string,
): Promise<void> {
  if (paths.length === 0)
    return
  await mkdir(destRoot, { recursive: true })
  const usedNames = new Set<string>()
  for (let i = 0; i < paths.length; i++) {
    const rawPath = paths[i]
    if (!rawPath || !isPermittedHostPath(rawPath))
      continue
    const expanded = expandHomePrefix(rawPath.trim())
    if (expanded === null)
      continue
    const resolvedSource = resolve(expanded)
    const exists = await stat(resolvedSource).then(() => true, () => false)
    if (!exists)
      continue
    const base = basename(resolvedSource)
    const uniqueName = usedNames.has(base) ? `${i}-${base}` : base
    usedNames.add(uniqueName)
    await copyPermittedTree(resolvedSource, join(destRoot, uniqueName))
  }
}

export async function prepareJobSandbox(
  options: PrepareSandboxOptions,
): Promise<Result<PreparedSandbox, TaskFailure>> {
  const baseTemp = options.baseTempDir ? resolve(options.baseTempDir) : tmpdir()
  await mkdir(baseTemp, { recursive: true })
  const rootDir = await mkdtemp(join(baseTemp, 'pulld-job-'))
  const workspaceDir = join(rootDir, 'workspace')
  const agentConfigDir = join(rootDir, 'agent-config')

  const cleanup = async (): Promise<void> => {
    await rm(rootDir, { recursive: true, force: true })
  }

  const setup = async (): Promise<Result<PreparedSandbox, TaskFailure>> => {
    await mkdir(workspaceDir, { recursive: true, mode: 0o700 })
    await mkdir(agentConfigDir, { recursive: true, mode: 0o700 })

    if (options.snapshotArchive && options.snapshotArchive.length > 0) {
      if (options.snapshotArchive.length > MAX_SNAPSHOT_BYTES) {
        return err({
          _tag: 'Permanent',
          message: `Snapshot archive exceeds ${MAX_SNAPSHOT_BYTES} byte limit.`,
        })
      }
      const archivePath = join(rootDir, 'snapshot.tar.gz')
      await writeFile(archivePath, options.snapshotArchive)
      const safetyCheck = await inspectTarArchiveSafety(archivePath)
      if (safetyCheck._tag === 'Err') {
        await rm(archivePath, { force: true })
        return safetyCheck
      }
      const extractResult = await execFileAsync('tar', [
        '-xzf',
        archivePath,
        '-C',
        workspaceDir,
        '--no-same-owner',
        '--no-same-permissions',
      ]).then(
        () => ok(undefined),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          return err<TaskFailure>({
            _tag: 'Permanent',
            message: `Failed to extract snapshot archive: ${message}`,
          })
        },
      )
      await rm(archivePath, { force: true })
      if (extractResult._tag === 'Err')
        return extractResult

      const realWorkspaceDir = await realpath(workspaceDir)
      const symlinkCheck = await verifyNoEscapingSymlinks(workspaceDir, realWorkspaceDir, workspaceDir)
      if (symlinkCheck._tag === 'Err')
        return symlinkCheck

      await stripUntrustedWorkspaceArtifacts(workspaceDir)
    }

    await projectHostPaths(options.profile.globalRules, join(agentConfigDir, 'rules'))
    await projectHostPaths(options.profile.skills, join(agentConfigDir, 'skills'))

    const guardScriptPath = join(agentConfigDir, 'path-guard.mjs')
    await writeFile(guardScriptPath, createPathGuardHookScript(workspaceDir), { mode: 0o755 })
    await chmod(guardScriptPath, 0o755)

    const repoFullName = `${options.job.repo.owner}/${options.job.repo.name}`
    const mcps = resolveRepoMcps(options.profile, repoFullName, options.job.trustTier)
    const mcpConfigPath = join(agentConfigDir, 'mcp.json')
    await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: mcps }, null, 2), { mode: 0o644 })

    const wrapCommand = options.bwrapAvailable === true
      ? (command: string, args: string[], env: Record<string, string>) =>
          buildBwrapCommand({
            workspaceDir,
            agentConfigDir,
            trustTier: options.job.trustTier,
          }, command, args, env)
      : undefined

    const paths: DriverSandboxPaths = {
      workspaceDir,
      agentConfigDir,
      guardScriptPath,
      mcpConfigPath,
      mcps,
      ...(wrapCommand ? { wrapCommand } : {}),
    }

    return ok({
      paths,
      workspaceDir,
      cleanup,
    })
  }

  const result = await setup().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    return err<TaskFailure>({
      _tag: 'Transient',
      message: `Failed to prepare job sandbox: ${message}`,
    })
  })

  if (result._tag === 'Err')
    await cleanup()

  return result
}
