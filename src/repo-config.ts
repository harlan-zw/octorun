import type { ProofMode } from './config.ts'
import type { MergeRiskPolicy } from './merge-risk.ts'
import type { Result } from './types.ts'
import { parseDocument } from 'yaml'
import { DEFAULT_MERGE_RISK_POLICY } from './merge-risk.ts'
import { err, ok } from './types.ts'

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
  const unknownRoot = allowedKeys(raw, ['version', 'review', 'repair'])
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

  return ok({ version: 1, review, repair })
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
