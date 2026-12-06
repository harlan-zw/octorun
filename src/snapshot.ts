import type { JsonObject, Result, TaskFailure } from './types.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { MAX_SNAPSHOT_BYTES } from './protocol.ts'
import { err, ok } from './types.ts'

const execFileAsync = promisify(execFile)

export const TRUSTED_REPO_RULE_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'GLOSSARY.md',
  'COPY.md',
  '.pulld.yaml',
] as const

const TRUSTED_RULE_SET = new Set<string>(TRUSTED_REPO_RULE_FILES)

const AGENT_CONFIG_DIR_NAMES = new Set([
  '.claude',
  '.codex',
  '.opencode',
  '.gemini',
])

const BUILD_ARTIFACT_DIR_NAMES = new Set([
  'node_modules',
  'dist',
  '.nuxt',
  '.output',
  'target',
])

const STRIPPED_EXACT_FILES = new Set([
  '.gitmodules',
  '.mcp.json',
  'opencode.json',
  'opencode.jsonc',
  '.env',
])

export const MAX_SNAPSHOT_FILE_BYTES = 1 * 1024 * 1024

export const STRIPPED_BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.ico',
  '.bmp',
  '.tif',
  '.tiff',
  '.mp4',
  '.mov',
  '.webm',
  '.mkv',
  '.avi',
  '.mp3',
  '.wav',
  '.ogg',
  '.flac',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.wasm',
  '.glb',
  '.gltf',
  '.blend',
  '.fbx',
  '.obj',
  '.psd',
  '.ai',
  '.sketch',
  '.fig',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.a',
  '.node',
  '.dmg',
  '.pkg',
  '.deb',
  '.rpm',
])

const MAX_REPORTED_STRIPPED_ENTRIES_PER_DIR = 128

export interface BuildSnapshotOptions {
  workspaceDir: string
  baseRef?: string
  contextJson?: JsonObject
  maxBytes?: number
  maxFileBytes?: number
}

export interface BuiltSnapshot {
  archive: Buffer
  includedFiles: number
  strippedFiles: string[]
  bytes: number
}

function toPosixPath(filePath: string): string {
  return filePath.replace(/\\/g, '/')
}

function isStrippedDirectoryName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === '.git' || AGENT_CONFIG_DIR_NAMES.has(lower) || BUILD_ARTIFACT_DIR_NAMES.has(lower)
}

function isStrippedFileName(name: string): boolean {
  const lower = name.toLowerCase()
  if (STRIPPED_EXACT_FILES.has(lower) || lower.startsWith('.env.'))
    return true
  const dot = lower.lastIndexOf('.')
  if (dot > 0 && STRIPPED_BINARY_EXTENSIONS.has(lower.slice(dot)))
    return true
  return false
}

const DRIZZLE_MIGRATION_SNAPSHOT_PATTERN = /(?:^|\/)migrations\/(?:[^/]+\/snapshot\.json|meta\/[^/]+_snapshot\.json)$/i

export function isStrippedSnapshotPath(relativePath: string): boolean {
  const normalized = toPosixPath(relativePath).replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '')
  if (normalized.length === 0)
    return false
  if (DRIZZLE_MIGRATION_SNAPSHOT_PATTERN.test(normalized))
    return true
  const segments = normalized.split('/')
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!
    if (isStrippedDirectoryName(segment))
      return true
    if (i === segments.length - 1 && isStrippedFileName(segment))
      return true
  }
  return false
}

async function collectStrippedDirectoryPaths(
  workspaceRoot: string,
  dirPath: string,
  relPath: string,
  out: string[],
  remaining: { count: number },
): Promise<void> {
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => null)
  if (!entries || entries.length === 0) {
    out.push(`${relPath}/`)
    return
  }
  let recordedAny = false
  for (const entry of entries) {
    if (remaining.count <= 0)
      break
    const full = join(dirPath, entry.name)
    const childRel = toPosixPath(relative(workspaceRoot, full))
    const info = await lstat(full).catch(() => null)
    if (!info)
      continue
    if (info.isSymbolicLink() || info.isFile()) {
      out.push(childRel)
      remaining.count--
      recordedAny = true
    }
    else if (info.isDirectory()) {
      await collectStrippedDirectoryPaths(workspaceRoot, full, childRel, out, remaining)
      recordedAny = true
    }
  }
  if (!recordedAny)
    out.push(`${relPath}/`)
}

function isValidGitRef(ref: string): boolean {
  return ref.length > 0 && ref.length <= 256 && !ref.startsWith('-') && !/[\s\0~^:?*[\\]/.test(ref) && !ref.includes('..')
}

async function resolveGitRef(workspaceDir: string, baseRef: string): Promise<Result<string, TaskFailure>> {
  if (!isValidGitRef(baseRef))
    return err({ _tag: 'Configuration', message: `Invalid baseRef for trusted rules: ${baseRef}.` })
  const candidates = baseRef.startsWith('origin/') || baseRef.startsWith('refs/')
    ? [baseRef]
    : [baseRef, `origin/${baseRef}`]
  for (const candidate of candidates) {
    const resolved = await execFileAsync('git', ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], {
      cwd: workspaceDir,
      maxBuffer: 64 * 1024,
    }).then(() => candidate, () => null)
    if (resolved)
      return ok(resolved)
  }
  return err<TaskFailure>({
    _tag: 'Configuration',
    message: `Cannot resolve baseRef "${baseRef}" in workspace.`,
  })
}

async function readTrustedGitFile(workspaceDir: string, baseRef: string, repoPath: string): Promise<Buffer | null> {
  return execFileAsync('git', ['show', `${baseRef}:${repoPath}`], {
    cwd: workspaceDir,
    encoding: 'buffer',
    maxBuffer: 4 * 1024 * 1024,
  }).then(result => Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout), () => null)
}

export async function buildStrippedSnapshot(options: BuildSnapshotOptions): Promise<Result<BuiltSnapshot, TaskFailure>> {
  const maxBytes = options.maxBytes ?? MAX_SNAPSHOT_BYTES
  const maxFileBytes = options.maxFileBytes ?? MAX_SNAPSHOT_FILE_BYTES
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_SNAPSHOT_BYTES) {
    return err({
      _tag: 'Configuration',
      message: `maxBytes must be an integer between 1 and ${MAX_SNAPSHOT_BYTES}.`,
    })
  }

  const workspaceRoot = resolve(options.workspaceDir)
  const rootStat = await stat(workspaceRoot).then(ok, () => err<TaskFailure>({
    _tag: 'Configuration',
    message: `Workspace directory does not exist: ${workspaceRoot}.`,
  }))
  if (rootStat._tag === 'Err')
    return rootStat
  if (!rootStat.value.isDirectory())
    return err({ _tag: 'Configuration', message: `Workspace path is not a directory: ${workspaceRoot}.` })

  const rawBaseRef = options.baseRef?.trim()
  let baseRef: string | undefined
  if (rawBaseRef !== undefined && rawBaseRef.length > 0) {
    const verified = await resolveGitRef(workspaceRoot, rawBaseRef)
    if (verified._tag === 'Err')
      return verified
    baseRef = verified.value
  }

  const tempRoot = await mkdtemp(join(tmpdir(), 'pulld-snapshot-'))
  const stagingDir = join(tempRoot, 'staging')
  const archivePath = join(tempRoot, 'snapshot.tar.gz')

  try {
    await mkdir(stagingDir, { recursive: true })

    let includedFiles = 0
    const strippedFiles: string[] = []
    const seenUntrustedRules = new Set<string>()
    const useTrustedBaseRules = baseRef !== undefined && baseRef.length > 0

    const walk = async (currentDir: string): Promise<void> => {
      const entries = await readdir(currentDir, { withFileTypes: true })
      entries.sort((a, b) => a.name.localeCompare(b.name))

      for (const entry of entries) {
        const fullPath = join(currentDir, entry.name)
        const relPath = toPosixPath(relative(workspaceRoot, fullPath))
        const info = await lstat(fullPath)

        // Hard-strip every symlink: never follow or pack symlinks into the snapshot.
        if (info.isSymbolicLink()) {
          strippedFiles.push(relPath)
          continue
        }

        if (info.isDirectory()) {
          const lowerName = entry.name.toLowerCase()
          if (lowerName === '.git') {
            strippedFiles.push(`${relPath}/`)
            const gitChildren = await readdir(fullPath).catch(() => [])
            for (const child of gitChildren) {
              if (child === 'hooks' || child === 'config')
                strippedFiles.push(`${relPath}/${child}`)
            }
            continue
          }
          if (AGENT_CONFIG_DIR_NAMES.has(lowerName)) {
            await collectStrippedDirectoryPaths(
              workspaceRoot,
              fullPath,
              relPath,
              strippedFiles,
              { count: MAX_REPORTED_STRIPPED_ENTRIES_PER_DIR },
            )
            continue
          }
          if (BUILD_ARTIFACT_DIR_NAMES.has(lowerName)) {
            strippedFiles.push(`${relPath}/`)
            continue
          }
          await walk(fullPath)
          continue
        }

        if (!info.isFile())
          continue

        if (isStrippedFileName(entry.name) || DRIZZLE_MIGRATION_SNAPSHOT_PATTERN.test(relPath) || info.size > maxFileBytes) {
          strippedFiles.push(relPath)
          continue
        }

        // When baseRef is supplied, never trust root-level repo rule files from the PR working tree.
        if (useTrustedBaseRules && TRUSTED_RULE_SET.has(relPath)) {
          seenUntrustedRules.add(relPath)
          continue
        }

        const destPath = join(stagingDir, relPath)
        await mkdir(dirname(destPath), { recursive: true })
        await copyFile(fullPath, destPath)
        includedFiles++
      }
    }

    await walk(workspaceRoot)

    if (baseRef) {
      for (const rulePath of TRUSTED_REPO_RULE_FILES) {
        const trustedContent = await readTrustedGitFile(workspaceRoot, baseRef, rulePath)
        if (trustedContent !== null) {
          const destPath = join(stagingDir, rulePath)
          await mkdir(dirname(destPath), { recursive: true })
          await writeFile(destPath, trustedContent)
          includedFiles++
        }
        else if (seenUntrustedRules.has(rulePath)) {
          strippedFiles.push(rulePath)
        }
      }
    }

    if (options.contextJson !== undefined) {
      await writeFile(join(stagingDir, '.pulld-context.json'), JSON.stringify(options.contextJson, null, 2), 'utf8')
      includedFiles++
    }

    const packed = await execFileAsync('tar', ['-czf', archivePath, '-C', stagingDir, '.'], {
      maxBuffer: 1024 * 1024,
    }).then(() => ok(undefined), (error: unknown) => err<TaskFailure>({
      _tag: 'Permanent',
      message: `Failed to pack stripped snapshot archive: ${error instanceof Error ? error.message : String(error)}.`,
    }))
    if (packed._tag === 'Err')
      return packed

    const archive = await readFile(archivePath)
    if (archive.byteLength > maxBytes) {
      return err({
        _tag: 'Capacity',
        message: `Stripped snapshot size (${archive.byteLength} bytes) exceeds limit (${maxBytes} bytes).`,
      })
    }

    return ok({
      archive,
      includedFiles,
      strippedFiles,
      bytes: archive.byteLength,
    })
  }
  finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {
      // Best-effort cleanup of temp snapshot staging directory.
    })
  }
}
