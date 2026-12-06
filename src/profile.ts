import type { AgentBackend, ConcreteAgentBackend, JobSpec, SafeOutputProposal } from './protocol.ts'
import type { Result, TaskFailure } from './types.ts'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { VALID_BACKENDS } from './protocol.ts'
import { err, isPlainObject, ok } from './types.ts'

export interface McpServerConfig {
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
}

export interface DaemonProfile {
  /** Global instruction files mounted read-only into every job sandbox (e.g. ~/.claude/CLAUDE.md). */
  globalRules: string[]
  /** Explicit allowlist of skill directories mounted read-only into the sandbox. */
  skills: string[]
  /** Named dev/site MCP servers that may be opted in per repository on trusted jobs ONLY. */
  mcps: Record<string, McpServerConfig>
  /** Maps "owner/repo" (or "owner/*") to allowlisted MCP server names from `mcps`. */
  repoMcps: Record<string, string[]>
  /** Extra glob/path patterns blocked from agent patches in addition to DEFAULT_PROTECTED_PATHS. */
  protectedPaths: string[]
  /** Default agent driver selection. */
  defaultAgent: AgentBackend
  /** Driver failover order when backend is "auto". */
  driverOrder: ConcreteAgentBackend[]
  /** Maximum concurrent jobs on this daemon. */
  concurrency: number
  /** Optional model override per driver. */
  models: Partial<Record<ConcreteAgentBackend, string>>
  /** Optional host-specific paths or hostnames scrubbed from all outbound logs/proposals. */
  privateDetails: string[]
}

export interface PublisherIdentity {
  /** Bot login shown in markers/attribution (e.g. "harlan-github-agent[bot]"). */
  actorLogin?: string
  /** Git commit author name when creating commits via Safe Publisher. */
  gitName?: string
  /** Git commit author email when creating commits via Safe Publisher. */
  gitEmail?: string
  /** Optional footer/disclosure appended to PRs and comments. */
  disclosure?: string
  /** Optional GitHub App ID for minting bot-attributed installation tokens. */
  appId?: number
  /** Optional PEM private key content or file path for GitHub App auth. */
  privateKey?: string
  privateKeyPath?: string
}

/**
 * Pluggable extension point so downstream hosts (such as `harlan-agent-kit`)
 * can customize bot identity, policy hooks, and profile overrides cleanly.
 */
export interface PulldPlugin {
  readonly name: string
  readonly identity?: PublisherIdentity
  readonly profileOverride?: Partial<DaemonProfile>
  readonly authorizeJob?: (job: JobSpec) => Promise<Result<void, TaskFailure>> | Result<void, TaskFailure>
  readonly filterProposal?: (
    proposal: SafeOutputProposal,
    job: JobSpec,
  ) => Promise<Result<SafeOutputProposal | null, TaskFailure>> | Result<SafeOutputProposal | null, TaskFailure>
}

export function definePulldPlugin(plugin: PulldPlugin): PulldPlugin {
  return plugin
}

export const DEFAULT_DAEMON_PROFILE: DaemonProfile = {
  globalRules: [],
  skills: [],
  mcps: {},
  repoMcps: {},
  protectedPaths: [],
  defaultAgent: 'auto',
  driverOrder: ['claude', 'codex', 'agy', 'opencode'],
  concurrency: 2,
  models: {},
  privateDetails: [],
}

/**
 * Paths blocked from agent patches by default (ported from harlan-github-agent).
 * Prevents prompt-injected patches from altering CI workflows, agent instructions, or repo policy.
 */
const BEHAVIOUR_PATTERN = /(?:^|\/)(?:SKILL\.md|AGENTS\.md|CLAUDE\.md|GEMINI\.md|VISION\.md|GLOSSARY\.md|COPY\.md|DESIGN\.md|REVIEW\.md)$|(?:^|\/)(?:\.github|\.claude|\.codex[^/]*|\.agents|\.pulld|agent-context)\//i
const REPOSITORY_POLICY_PATTERN = /^(?:docs\/)?CODEOWNERS$|(?:^|\/)\.gitattributes$|^\.gitmodules$|^\.pulld\.ya?ml$/i
const GIT_INTERNALS_PATTERN = /(?:^|\/)\.git(?:\/|$)/

export function normalizeRepoRelativePath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^a\/|^b\//, '').replace(/^\.\//, '').replace(/^\/+/, '')
}

export function matchesGlob(filePath: string, pattern: string): boolean {
  const normalizedPath = normalizeRepoRelativePath(filePath)
  const normalizedPattern = normalizeRepoRelativePath(pattern)
  let regex = '^'
  for (let i = 0; i < normalizedPattern.length; i++) {
    const ch = normalizedPattern[i]!
    if (ch === '*') {
      if (normalizedPattern[i + 1] === '*') {
        if (normalizedPattern[i + 2] === '/') {
          regex += '(?:.+/)?'
          i += 2
        }
        else {
          regex += '.*'
          i += 1
        }
      }
      else {
        regex += '[^/]*'
      }
    }
    else if (ch === '?') {
      regex += '[^/]'
    }
    else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  regex += '$'
  return new RegExp(regex).test(normalizedPath)
}

export function isProtectedPath(filePath: string, extraPatterns: readonly string[] = []): boolean {
  const normalized = normalizeRepoRelativePath(filePath)
  if (normalized.length === 0 || normalized.split('/').includes('..'))
    return true
  if (GIT_INTERNALS_PATTERN.test(normalized))
    return true
  if (BEHAVIOUR_PATTERN.test(normalized) || REPOSITORY_POLICY_PATTERN.test(normalized))
    return true
  return extraPatterns.some(pattern => matchesGlob(normalized, pattern))
}

export function resolveRepoMcps(
  profile: DaemonProfile,
  repositoryFullName: string,
  trustTier: 'untrusted' | 'trusted',
): Record<string, McpServerConfig> {
  if (trustTier !== 'trusted')
    return {}
  const allowlistedNames = new Set<string>()
  for (const [pattern, names] of Object.entries(profile.repoMcps)) {
    if (pattern.toLowerCase() === repositoryFullName.toLowerCase() || matchesGlob(repositoryFullName.toLowerCase(), pattern.toLowerCase())) {
      for (const name of names)
        allowlistedNames.add(name)
    }
  }
  const resolved: Record<string, McpServerConfig> = {}
  for (const name of allowlistedNames) {
    const server = profile.mcps[name]
    if (server)
      resolved[name] = server
  }
  return resolved
}

export function mergeDaemonProfile(base: DaemonProfile, override?: Partial<DaemonProfile>): DaemonProfile {
  if (!override)
    return base
  return {
    globalRules: override.globalRules ?? base.globalRules,
    skills: override.skills ?? base.skills,
    mcps: { ...base.mcps, ...override.mcps },
    repoMcps: { ...base.repoMcps, ...override.repoMcps },
    protectedPaths: [...new Set([...base.protectedPaths, ...(override.protectedPaths ?? [])])],
    defaultAgent: override.defaultAgent ?? base.defaultAgent,
    driverOrder: override.driverOrder ?? base.driverOrder,
    concurrency: override.concurrency ?? base.concurrency,
    models: { ...base.models, ...override.models },
    privateDetails: [...new Set([...base.privateDetails, ...(override.privateDetails ?? [])])],
  }
}

export function parseDaemonProfile(raw: unknown): Result<DaemonProfile, TaskFailure> {
  if (raw === null || raw === undefined)
    return ok({ ...DEFAULT_DAEMON_PROFILE })
  if (!isPlainObject(raw))
    return err({ _tag: 'Configuration', message: 'Daemon profile must be a YAML/JSON object.' })

  const readStringArray = (val: unknown, name: string): Result<string[], TaskFailure> => {
    if (val === undefined)
      return ok([])
    if (!Array.isArray(val) || val.some(x => typeof x !== 'string' || x.trim().length === 0))
      return err({ _tag: 'Configuration', message: `${name} must be an array of non-empty strings.` })
    return ok(val.map(x => (x as string).trim()))
  }

  const globalRules = readStringArray(raw.globalRules, 'globalRules')
  if (globalRules._tag === 'Err')
    return globalRules
  const skills = readStringArray(raw.skills, 'skills')
  if (skills._tag === 'Err')
    return skills
  const protectedPaths = readStringArray(raw.protectedPaths, 'protectedPaths')
  if (protectedPaths._tag === 'Err')
    return protectedPaths
  const privateDetails = readStringArray(raw.privateDetails, 'privateDetails')
  if (privateDetails._tag === 'Err')
    return privateDetails

  const mcps: Record<string, McpServerConfig> = {}
  if (raw.mcps !== undefined) {
    if (!isPlainObject(raw.mcps))
      return err({ _tag: 'Configuration', message: 'mcps must be a map of server name to config.' })
    for (const [name, cfg] of Object.entries(raw.mcps)) {
      if (!isPlainObject(cfg))
        return err({ _tag: 'Configuration', message: `mcps.${name} must be an object.` })
      const entry: McpServerConfig = {}
      if (typeof cfg.command === 'string' && cfg.command.trim().length > 0)
        entry.command = cfg.command.trim()
      if (Array.isArray(cfg.args) && cfg.args.every(a => typeof a === 'string'))
        entry.args = cfg.args
      if (typeof cfg.url === 'string' && cfg.url.trim().length > 0)
        entry.url = cfg.url.trim()
      if (isPlainObject(cfg.env)) {
        const env: Record<string, string> = {}
        for (const [k, v] of Object.entries(cfg.env)) {
          if (typeof v === 'string')
            env[k] = v
        }
        entry.env = env
      }
      if (!entry.command && !entry.url)
        return err({ _tag: 'Configuration', message: `mcps.${name} must specify command or url.` })
      mcps[name] = entry
    }
  }

  const repoMcps: Record<string, string[]> = {}
  if (raw.repoMcps !== undefined) {
    if (!isPlainObject(raw.repoMcps))
      return err({ _tag: 'Configuration', message: 'repoMcps must be a map of repo pattern to MCP name array.' })
    for (const [repoPattern, names] of Object.entries(raw.repoMcps)) {
      const parsed = readStringArray(names, `repoMcps.${repoPattern}`)
      if (parsed._tag === 'Err')
        return parsed
      repoMcps[repoPattern] = parsed.value
    }
  }

  const defaultAgent = (raw.defaultAgent ?? 'auto') as AgentBackend
  if (typeof defaultAgent !== 'string' || !VALID_BACKENDS.has(defaultAgent))
    return err({ _tag: 'Configuration', message: 'defaultAgent must be auto, claude, codex, agy, or opencode.' })

  let driverOrder = DEFAULT_DAEMON_PROFILE.driverOrder
  if (raw.driverOrder !== undefined) {
    const parsedOrder = readStringArray(raw.driverOrder, 'driverOrder')
    if (parsedOrder._tag === 'Err')
      return parsedOrder
    const validConcrete = new Set<string>(['claude', 'codex', 'agy', 'opencode'])
    if (parsedOrder.value.some(d => !validConcrete.has(d)))
      return err({ _tag: 'Configuration', message: 'driverOrder entries must be claude, codex, agy, or opencode.' })
    driverOrder = parsedOrder.value as ConcreteAgentBackend[]
  }

  const concurrency = raw.concurrency === undefined ? DEFAULT_DAEMON_PROFILE.concurrency : Number(raw.concurrency)
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 32)
    return err({ _tag: 'Configuration', message: 'concurrency must be an integer between 1 and 32.' })

  const models: Partial<Record<ConcreteAgentBackend, string>> = {}
  if (raw.models !== undefined) {
    if (!isPlainObject(raw.models))
      return err({ _tag: 'Configuration', message: 'models must be a map of driver name to model id.' })
    for (const key of ['claude', 'codex', 'agy', 'opencode'] as const) {
      const val = raw.models[key]
      if (val !== undefined) {
        if (typeof val !== 'string' || val.trim().length === 0)
          return err({ _tag: 'Configuration', message: `models.${key} must be a non-empty string.` })
        models[key] = val.trim()
      }
    }
  }

  return ok({
    globalRules: globalRules.value,
    skills: skills.value,
    mcps,
    repoMcps,
    protectedPaths: protectedPaths.value,
    defaultAgent,
    driverOrder,
    concurrency,
    models,
    privateDetails: privateDetails.value,
  })
}

export async function loadDaemonProfile(profilePath: string): Promise<Result<DaemonProfile, TaskFailure>> {
  const resolved = resolve(profilePath)
  const rawText = await readFile(resolved, 'utf8').then(ok, (error: unknown) => {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT')
      return ok('')
    return err<TaskFailure>({ _tag: 'Configuration', message: `Cannot read daemon profile ${resolved}.` })
  })
  if (rawText._tag === 'Err')
    return rawText
  if (rawText.value.trim().length === 0)
    return ok({ ...DEFAULT_DAEMON_PROFILE })
  const parsed = await Promise.resolve()
    .then(() => parseYaml(rawText.value) as unknown)
    .then(ok, () => err<TaskFailure>({ _tag: 'Configuration', message: `Invalid YAML in daemon profile ${resolved}.` }))
  if (parsed._tag === 'Err')
    return parsed
  return parseDaemonProfile(parsed.value)
}
