import type { ProofMode } from './config.ts'
import type { DirectionMode } from './direction.ts'
import type { CheckExecutionMode, SpecializedCheckId } from './gate.ts'
import type { MergeRiskPolicy } from './merge-risk.ts'
import type { Result } from './types.ts'
import { parseDocument } from 'yaml'
import { COMPILED_SPECIALIZED_CHECKS, SPECIALIZED_CHECK_IDS } from './gate.ts'
import { DEFAULT_MERGE_RISK_POLICY } from './merge-risk.ts'
import { err, ok } from './types.ts'

export interface RepoGateConfig {
  enabled: boolean
  skipProseOnly: boolean
  sanityMaxFiles: number
  sanityMaxLines: number
  directionMode: DirectionMode
  directionMinLines: number
  directionAlways: boolean
}

export interface RepoCheckConfig {
  id: SpecializedCheckId
  paths: string[]
  mode: CheckExecutionMode
  always: boolean
  metrics: string[]
}

export const DEFAULT_REPO_GATE_CONFIG: RepoGateConfig = {
  enabled: false,
  skipProseOnly: true,
  sanityMaxFiles: 3,
  sanityMaxLines: 40,
  directionMode: 'shadow',
  directionMinLines: 80,
  directionAlways: false,
}

export interface RepoReviewConfig {
  instructions?: string
  ignorePaths: string[]
  roles: string[]
  proofMode: ProofMode
  mergeRisk: MergeRiskPolicy
  learningsPath: string
  readAgentsMd: boolean
}

export interface RepoRepairConfig {
  enabled: boolean
  maxRounds: number
  allowedBranches: string[]
  checkCommand?: string[]
}

export interface RepoConfig {
  version: 1
  review: RepoReviewConfig
  repair: RepoRepairConfig
  gate?: RepoGateConfig
  checks?: RepoCheckConfig[]
}

export const DEFAULT_REPO_CONFIG: RepoConfig = {
  version: 1,
  review: {
    ignorePaths: [],
    roles: ['correctness', 'security'],
    proofMode: 'off',
    mergeRisk: DEFAULT_MERGE_RISK_POLICY,
    learningsPath: '.octorun/learnings.md',
    readAgentsMd: true,
  },
  repair: {
    enabled: false,
    maxRounds: 3,
    allowedBranches: [],
  },
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
const invalid = (message: string): Result<never> => err({ _tag: 'Configuration', message })
const safeRelPath = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256 && !value.startsWith('/') && !value.split('/').includes('..') && !value.includes('\0')
const stringList = (value: unknown, maxItems: number, maxLen = 256): value is string[] => Array.isArray(value) && value.length <= maxItems && value.every(item => typeof item === 'string' && item.length > 0 && item.length <= maxLen && !item.includes('\0'))
const allowedKeys = (input: Record<string, unknown>, allowed: readonly string[]) => Object.keys(input).find(key => !allowed.includes(key))

function parseMergeRisk(value: unknown): Result<MergeRiskPolicy> {
  if (value === undefined)
    return ok(DEFAULT_MERGE_RISK_POLICY)
  if (!isRecord(value))
    return invalid('.octorun.yaml review.mergeRisk must be an object.')
  const unknown = allowedKeys(value, ['maximumChangedFiles', 'maximumChangedLines', 'sensitivePaths', 'containedPaths', 'requireTestChange'])
  if (unknown)
    return invalid(`Unknown review.mergeRisk setting: ${unknown}.`)
  const maximumChangedFiles = value.maximumChangedFiles ?? DEFAULT_MERGE_RISK_POLICY.maximumChangedFiles
  const maximumChangedLines = value.maximumChangedLines ?? DEFAULT_MERGE_RISK_POLICY.maximumChangedLines
  const sensitivePaths = value.sensitivePaths ?? DEFAULT_MERGE_RISK_POLICY.sensitivePaths
  const containedPaths = value.containedPaths ?? DEFAULT_MERGE_RISK_POLICY.containedPaths
  const requireTestChange = value.requireTestChange ?? DEFAULT_MERGE_RISK_POLICY.requireTestChange
  if (typeof maximumChangedFiles !== 'number' || !Number.isSafeInteger(maximumChangedFiles) || maximumChangedFiles < 1 || maximumChangedFiles > 500)
    return invalid('review.mergeRisk.maximumChangedFiles must be an integer between 1 and 500.')
  if (typeof maximumChangedLines !== 'number' || !Number.isSafeInteger(maximumChangedLines) || maximumChangedLines < 1 || maximumChangedLines > 50_000)
    return invalid('review.mergeRisk.maximumChangedLines must be an integer between 1 and 50000.')
  if (!stringList(sensitivePaths, 100) || !stringList(containedPaths, 100))
    return invalid('review.mergeRisk path lists must contain bounded path patterns.')
  if (typeof requireTestChange !== 'boolean')
    return invalid('review.mergeRisk.requireTestChange must be a boolean.')
  return ok({ maximumChangedFiles, maximumChangedLines, sensitivePaths, containedPaths, requireTestChange })
}

function parseGateConfig(value: unknown): Result<RepoGateConfig> {
  if (!isRecord(value))
    return invalid('.octorun.yaml gate must be an object.')
  const unknown = allowedKeys(value, ['enabled', 'skipProseOnly', 'sanityMaxFiles', 'sanityMaxLines', 'directionMode', 'directionMinLines', 'directionAlways'])
  if (unknown)
    return invalid(`Unknown .octorun.yaml gate setting: ${unknown}.`)
  const enabled = value.enabled ?? true
  const skipProseOnly = value.skipProseOnly ?? DEFAULT_REPO_GATE_CONFIG.skipProseOnly
  const sanityMaxFiles = value.sanityMaxFiles ?? DEFAULT_REPO_GATE_CONFIG.sanityMaxFiles
  const sanityMaxLines = value.sanityMaxLines ?? DEFAULT_REPO_GATE_CONFIG.sanityMaxLines
  const directionMode = value.directionMode ?? DEFAULT_REPO_GATE_CONFIG.directionMode
  const directionMinLines = value.directionMinLines ?? DEFAULT_REPO_GATE_CONFIG.directionMinLines
  const directionAlways = value.directionAlways ?? DEFAULT_REPO_GATE_CONFIG.directionAlways
  if (typeof enabled !== 'boolean' || typeof skipProseOnly !== 'boolean' || typeof directionAlways !== 'boolean')
    return invalid('gate boolean settings must be true or false.')
  if (typeof sanityMaxFiles !== 'number' || !Number.isSafeInteger(sanityMaxFiles) || sanityMaxFiles < 0 || sanityMaxFiles > 50)
    return invalid('gate.sanityMaxFiles must be an integer between 0 and 50.')
  if (typeof sanityMaxLines !== 'number' || !Number.isSafeInteger(sanityMaxLines) || sanityMaxLines < 0 || sanityMaxLines > 5_000)
    return invalid('gate.sanityMaxLines must be an integer between 0 and 5000.')
  if (typeof directionMinLines !== 'number' || !Number.isSafeInteger(directionMinLines) || directionMinLines < 0 || directionMinLines > 50_000)
    return invalid('gate.directionMinLines must be an integer between 0 and 50000.')
  if (typeof directionMode !== 'string' || !['off', 'shadow', 'live'].includes(directionMode))
    return invalid('gate.directionMode must be off, shadow, or live.')
  return ok({
    enabled,
    skipProseOnly,
    sanityMaxFiles,
    sanityMaxLines,
    directionMode: directionMode as DirectionMode,
    directionMinLines,
    directionAlways,
  })
}

function parseRepoChecks(value: unknown): Result<RepoCheckConfig[]> {
  if (!Array.isArray(value) || value.length > 10)
    return invalid('.octorun.yaml checks must be a list of up to 10 compiled checks.')
  const seen = new Set<string>()
  const checks: RepoCheckConfig[] = []
  for (const entry of value) {
    if (!isRecord(entry))
      return invalid('Each .octorun.yaml checks entry must be an object.')
    const unknown = allowedKeys(entry, ['id', 'paths', 'mode', 'always', 'metrics'])
    if (unknown)
      return invalid(`Unknown .octorun.yaml check setting: ${unknown}.`)
    const id = entry.id
    if (typeof id !== 'string' || !SPECIALIZED_CHECK_IDS.includes(id as SpecializedCheckId))
      return invalid(`Unsupported compiled check id: ${String(id)}. Supported: ${SPECIALIZED_CHECK_IDS.join(', ')}.`)
    if (seen.has(id))
      return invalid(`Duplicate compiled check id: ${id}.`)
    seen.add(id)
    const paths = entry.paths ?? []
    if (!stringList(paths, 100))
      return invalid(`checks[${id}].paths must be a list of up to 100 glob patterns.`)
    const mode = entry.mode ?? 'live'
    if (typeof mode !== 'string' || !['shadow', 'live'].includes(mode))
      return invalid(`checks[${id}].mode must be shadow or live.`)
    const always = entry.always ?? false
    if (typeof always !== 'boolean')
      return invalid(`checks[${id}].always must be a boolean.`)
    const metrics = entry.metrics ?? []
    if (!stringList(metrics, 10, 64))
      return invalid(`checks[${id}].metrics must be a list of up to 10 metric names.`)
    const definition = COMPILED_SPECIALIZED_CHECKS[id as SpecializedCheckId]
    const invalidMetric = (metrics as string[]).find(metric => !definition.allowedMetrics.includes(metric))
    if (invalidMetric !== undefined)
      return invalid(`Unsupported metric ${invalidMetric} for check ${id}. Allowed: ${definition.allowedMetrics.join(', ')}.`)
    checks.push({
      id: id as SpecializedCheckId,
      paths: paths as string[],
      mode: mode as CheckExecutionMode,
      always,
      metrics: [...new Set(metrics as string[])],
    })
  }
  return ok(checks)
}

/**
 * Parses trusted default-branch `.octorun.yaml`.
 *
 * Repository configuration cannot expand operator capabilities or run arbitrary code.
 */
export function parseRepoConfig(text: string): Result<RepoConfig> {
  if (Buffer.byteLength(text, 'utf8') > 65_536)
    return invalid('.octorun.yaml exceeds the 64 KiB limit.')
  const doc = parseDocument(text, { strict: true, uniqueKeys: true })
  if (doc.errors.length > 0)
    return invalid('.octorun.yaml contains invalid YAML or duplicate keys.')
  let raw: unknown
  try {
    raw = doc.toJS({ maxAliasCount: 0 })
  }
  catch {
    return invalid('.octorun.yaml cannot use YAML aliases.')
  }
  if (!isRecord(raw))
    return invalid('.octorun.yaml must be a YAML mapping.')
  const unknownRoot = allowedKeys(raw, ['version', 'review', 'repair', 'gate', 'checks'])
  if (unknownRoot)
    return invalid(`Unknown .octorun.yaml setting: ${unknownRoot}.`)
  if (raw.version !== undefined && raw.version !== 1)
    return invalid('.octorun.yaml version must be 1.')

  let review: RepoReviewConfig = DEFAULT_REPO_CONFIG.review
  if (raw.review !== undefined) {
    if (!isRecord(raw.review))
      return invalid('.octorun.yaml review must be an object.')
    const unknownReview = allowedKeys(raw.review, ['instructions', 'ignorePaths', 'roles', 'proofMode', 'mergeRisk', 'learningsPath', 'readAgentsMd'])
    if (unknownReview)
      return invalid(`Unknown .octorun.yaml review setting: ${unknownReview}.`)
    let instructions: string | undefined
    if (raw.review.instructions !== undefined) {
      if (typeof raw.review.instructions !== 'string' || raw.review.instructions.length > 8_000)
        return invalid('review.instructions must be text up to 8000 characters.')
      const trimmed = raw.review.instructions.trim()
      if (trimmed)
        instructions = trimmed
    }
    const ignorePaths = raw.review.ignorePaths ?? []
    if (!stringList(ignorePaths, 200))
      return invalid('review.ignorePaths must be a list of up to 200 glob patterns.')
    const roles = raw.review.roles ?? DEFAULT_REPO_CONFIG.review.roles
    if (!Array.isArray(roles) || roles.length < 1 || roles.length > 4 || roles.some(role => !['correctness', 'security', 'regression', 'maintainability'].includes(String(role))))
      return invalid('review.roles must contain 1 to 4 supported reviewer roles.')
    const proofMode = raw.review.proofMode ?? 'off'
    if (typeof proofMode !== 'string' || !['off', 'node-permission', 'bwrap'].includes(proofMode))
      return invalid('review.proofMode must be off, node-permission, or bwrap.')
    const mergeRisk = parseMergeRisk(raw.review.mergeRisk)
    if (mergeRisk._tag === 'Err')
      return mergeRisk
    const learningsPath = raw.review.learningsPath ?? DEFAULT_REPO_CONFIG.review.learningsPath
    if (!safeRelPath(learningsPath))
      return invalid('review.learningsPath must be a safe repository-relative path.')
    const readAgentsMd = raw.review.readAgentsMd ?? true
    if (typeof readAgentsMd !== 'boolean')
      return invalid('review.readAgentsMd must be a boolean.')
    review = {
      ...(instructions === undefined ? {} : { instructions }),
      ignorePaths: ignorePaths as string[],
      roles: [...new Set(roles as string[])],
      proofMode: proofMode as ProofMode,
      mergeRisk: mergeRisk.value,
      learningsPath,
      readAgentsMd,
    }
  }

  let repair: RepoRepairConfig = DEFAULT_REPO_CONFIG.repair
  if (raw.repair !== undefined) {
    if (!isRecord(raw.repair))
      return invalid('.octorun.yaml repair must be an object.')
    const unknownRepair = allowedKeys(raw.repair, ['enabled', 'maxRounds', 'allowedBranches', 'checkCommand'])
    if (unknownRepair)
      return invalid(`Unknown .octorun.yaml repair setting: ${unknownRepair}.`)
    const enabled = raw.repair.enabled ?? false
    if (typeof enabled !== 'boolean')
      return invalid('repair.enabled must be a boolean.')
    const maxRounds = raw.repair.maxRounds ?? 3
    if (typeof maxRounds !== 'number' || !Number.isSafeInteger(maxRounds) || maxRounds < 1 || maxRounds > 3)
      return invalid('repair.maxRounds must be an integer between 1 and 3.')
    const allowedBranches = raw.repair.allowedBranches ?? []
    if (!stringList(allowedBranches, 50))
      return invalid('repair.allowedBranches must be a list of branch patterns.')
    let checkCommand: string[] | undefined
    if (raw.repair.checkCommand !== undefined) {
      if (!stringList(raw.repair.checkCommand, 32))
        return invalid('repair.checkCommand must be a non-empty list of arguments.')
      if (raw.repair.checkCommand.length === 0)
        return invalid('repair.checkCommand cannot be empty.')
      checkCommand = raw.repair.checkCommand
    }
    repair = {
      enabled,
      maxRounds,
      allowedBranches: allowedBranches as string[],
      ...(checkCommand === undefined ? {} : { checkCommand }),
    }
  }

  let gate: RepoGateConfig | undefined
  if (raw.gate !== undefined) {
    const parsedGate = parseGateConfig(raw.gate)
    if (parsedGate._tag === 'Err')
      return parsedGate
    gate = parsedGate.value
  }

  let checks: RepoCheckConfig[] | undefined
  if (raw.checks !== undefined) {
    const parsedChecks = parseRepoChecks(raw.checks)
    if (parsedChecks._tag === 'Err')
      return parsedChecks
    checks = parsedChecks.value
  }

  return ok({
    version: 1,
    review,
    repair,
    ...(gate === undefined ? {} : { gate }),
    ...(checks === undefined ? {} : { checks }),
  })
}

export interface LoadedRepoContext {
  config: RepoConfig
  learnings: string | null
  agentsInstructions: string | null
}

/**
 * Loads `.octorun.yaml`, `.octorun/learnings.md`, and optional `AGENTS.md` from a trusted reader
 * (such as the repository's default branch commit SHA). Pull request branches never supply these files.
 */
export async function loadTrustedRepoContext(
  readTrustedFile: (path: string) => Promise<Result<string | null>>,
): Promise<Result<LoadedRepoContext>> {
  let configText = await readTrustedFile('.octorun.yaml')
  if (configText._tag === 'Err')
    return configText
  if (configText.value === null) {
    configText = await readTrustedFile('.octorun.yml')
    if (configText._tag === 'Err')
      return configText
  }
  const parsed = configText.value === null ? ok(DEFAULT_REPO_CONFIG) : parseRepoConfig(configText.value)
  if (parsed._tag === 'Err')
    return parsed
  const learningsRaw = await readTrustedFile(parsed.value.review.learningsPath)
  if (learningsRaw._tag === 'Err')
    return learningsRaw
  const agentsRaw = parsed.value.review.readAgentsMd ? await readTrustedFile('AGENTS.md') : ok(null)
  if (agentsRaw._tag === 'Err')
    return agentsRaw
  return ok({
    config: parsed.value,
    learnings: learningsRaw.value ? learningsRaw.value.trim().slice(0, 8_000) : null,
    agentsInstructions: agentsRaw.value ? agentsRaw.value.trim().slice(0, 8_000) : null,
  })
}
