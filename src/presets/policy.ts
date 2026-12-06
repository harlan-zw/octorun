import type { ModelTier } from '../model-tier.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { MergeRiskPolicy } from './merge-risk.ts'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { err, isPlainObject, ok } from '../types.ts'

/** Four universal starter presets balancing ship velocity, safety, and model budget. */
export type PresetBucket = 'strict' | 'balanced' | 'frugal' | 'rapid'

export type SpecialistRole = 'correctness' | 'security' | 'regression' | 'perf'

export interface GenericPresetLabels {
  ready: string
  spec: string
  needsInfo: string
}

export interface ReviewPolicy {
  preset: PresetBucket
  name: string
  /** Cross-repo fleet priority weight used as tie-breaker after Value (balanced 4 > strict 3 > frugal 2 > rapid 1). */
  fleetPriority: number
  reviewers: readonly SpecialistRole[]
  modelTier: {
    default: ModelTier
    stage1: ModelTier
    elevated: ModelTier
  }
  fastMerge: {
    minEase: 3 | 4 | 5
    minConfidence: number
    allowSanityProof: boolean
    docsAndDepsOnly: boolean
    requireTestChange: boolean
  }
  delicateMaxEase: 1 | 2 | 3
  issueSpecMaxEase: 1 | 2 | 3
  mergeRisk: MergeRiskPolicy
  repairMaxRounds: number
  labels: GenericPresetLabels
}

export interface PresetSelectionConfig {
  preset?: string
  reviewers?: {
    set?: readonly SpecialistRole[]
    add?: readonly SpecialistRole[]
  }
  ignorePaths?: readonly string[]
  sensitivePaths?: readonly string[]
  policy?: {
    fastMerge?: Partial<ReviewPolicy['fastMerge']>
    sensitivePaths?: { add?: readonly string[] }
    ignorePaths?: readonly string[]
    containedPaths?: readonly string[]
    repairMaxRounds?: number
  }
  labels?: Partial<GenericPresetLabels>
}

export interface EffectiveModelTierInput {
  ease: number
  worth: number
  hasProtectedPaths: boolean
  hasSensitivePaths?: boolean
  isExternalFork?: boolean
  isTrivial?: boolean
  stage?: 1 | 2
}

export const DEFAULT_PRESET_LABELS: GenericPresetLabels = {
  ready: 'ready',
  spec: 'needs-spec',
  needsInfo: 'needs-info',
}

export const BUILTIN_SENSITIVE_PATHS: readonly string[] = [
  '**/migrations/**',
  '**/*.sql',
  '**/.env*',
  '**/auth/**',
  '**/*auth*',
  '**/security/**',
  '**/*security*',
  '**/permission*/**',
  '**/*permission*',
  '**/package.json',
  '**/.npmrc',
  '**/pnpm-workspace.yaml',
  '**/tsconfig*.json',
  '**/wrangler.*',
  '**/Dockerfile*',
  '**/docker-compose*.yml',
  '**/docker-compose*.yaml',
  '**/action.yml',
]

export const BUILTIN_REVIEW_POLICIES: Record<PresetBucket, ReviewPolicy> = {
  strict: {
    preset: 'strict',
    name: 'strict',
    fleetPriority: 3,
    reviewers: ['correctness', 'security', 'regression'],
    modelTier: { default: 'flagship', stage1: 'flagship', elevated: 'flagship' },
    fastMerge: { minEase: 5, minConfidence: 95, allowSanityProof: false, docsAndDepsOnly: true, requireTestChange: true },
    delicateMaxEase: 3,
    issueSpecMaxEase: 3,
    mergeRisk: {
      maximumChangedFiles: 6,
      maximumChangedLines: 150,
      sensitivePaths: [...BUILTIN_SENSITIVE_PATHS],
      containedPaths: [],
      ignorePaths: [],
      requireTestChange: true,
    },
    repairMaxRounds: 3,
    labels: { ...DEFAULT_PRESET_LABELS },
  },
  balanced: {
    preset: 'balanced',
    name: 'balanced',
    fleetPriority: 4,
    reviewers: ['correctness'],
    modelTier: { default: 'flagship', stage1: 'standard', elevated: 'flagship' },
    fastMerge: { minEase: 4, minConfidence: 90, allowSanityProof: true, docsAndDepsOnly: false, requireTestChange: true },
    delicateMaxEase: 2,
    issueSpecMaxEase: 2,
    mergeRisk: {
      maximumChangedFiles: 12,
      maximumChangedLines: 300,
      sensitivePaths: [...BUILTIN_SENSITIVE_PATHS, '**/layers/admin/**', '**/billing/**'],
      containedPaths: [],
      ignorePaths: [],
      requireTestChange: true,
    },
    repairMaxRounds: 3,
    labels: { ...DEFAULT_PRESET_LABELS },
  },
  frugal: {
    preset: 'frugal',
    name: 'frugal',
    fleetPriority: 2,
    reviewers: ['correctness'],
    modelTier: { default: 'standard', stage1: 'fast', elevated: 'flagship' },
    fastMerge: { minEase: 4, minConfidence: 90, allowSanityProof: true, docsAndDepsOnly: false, requireTestChange: false },
    delicateMaxEase: 2,
    issueSpecMaxEase: 2,
    mergeRisk: {
      maximumChangedFiles: 12,
      maximumChangedLines: 300,
      sensitivePaths: [...BUILTIN_SENSITIVE_PATHS],
      containedPaths: [],
      ignorePaths: [],
      requireTestChange: false,
    },
    repairMaxRounds: 2,
    labels: { ...DEFAULT_PRESET_LABELS },
  },
  rapid: {
    preset: 'rapid',
    name: 'rapid',
    fleetPriority: 1,
    reviewers: ['correctness'],
    modelTier: { default: 'fast', stage1: 'fast', elevated: 'flagship' },
    fastMerge: { minEase: 3, minConfidence: 80, allowSanityProof: true, docsAndDepsOnly: false, requireTestChange: false },
    delicateMaxEase: 1,
    issueSpecMaxEase: 1,
    mergeRisk: {
      maximumChangedFiles: 20,
      maximumChangedLines: 600,
      sensitivePaths: [...BUILTIN_SENSITIVE_PATHS],
      containedPaths: [],
      ignorePaths: [],
      requireTestChange: false,
    },
    repairMaxRounds: 1,
    labels: { ...DEFAULT_PRESET_LABELS },
  },
}

const VALID_BUCKETS = new Set<string>(['strict', 'balanced', 'frugal', 'rapid'])
const VALID_ROLES = new Set<string>(['correctness', 'security', 'regression', 'perf'])

export function isPresetBucket(value: string): value is PresetBucket {
  return VALID_BUCKETS.has(value)
}

function configError(message: string): TaskFailure {
  return { _tag: 'Configuration', message }
}

function dedupe<T>(items: readonly T[]): T[] {
  return [...new Set(items)]
}

function parseRoles(raw: unknown, field: string): Result<SpecialistRole[], TaskFailure> {
  if (!Array.isArray(raw) || raw.some(item => typeof item !== 'string' || !VALID_ROLES.has(item)))
    return err(configError(`${field} must be an array of correctness, security, regression, or perf.`))
  return ok(raw as SpecialistRole[])
}

function parsePathList(raw: unknown, field: string): Result<string[], TaskFailure> {
  if (!Array.isArray(raw))
    return err(configError(`${field} must be an array of non-empty strings.`))
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0)
      return err(configError(`${field} entries must be non-empty strings.`))
    const trimmed = item.trim()
    if (!out.includes(trimmed))
      out.push(trimmed)
  }
  return ok(out)
}

function parseSensitivePathsField(raw: unknown, field: string): Result<string[], TaskFailure> {
  if (Array.isArray(raw))
    return parsePathList(raw, field)
  if (isPlainObject(raw)) {
    if (raw.add === undefined)
      return ok([])
    return parsePathList(raw.add, `${field}.add`)
  }
  return err(configError(`${field} must be an array of non-empty strings or an object with add.`))
}

function parseLabels(raw: unknown): Result<Partial<GenericPresetLabels>, TaskFailure> {
  if (!isPlainObject(raw))
    return err(configError('labels must be an object of string label names.'))
  const out: Partial<GenericPresetLabels> = {}
  for (const key of ['ready', 'spec', 'needsInfo'] as const) {
    const value = raw[key]
    if (value !== undefined) {
      if (typeof value !== 'string' || value.trim().length === 0)
        return err(configError(`labels.${key} must be a non-empty string.`))
      out[key] = value.trim()
    }
  }
  return ok(out)
}

function parseFastMerge(raw: unknown, field: string): Result<Partial<ReviewPolicy['fastMerge']>, TaskFailure> {
  if (!isPlainObject(raw))
    return err(configError(`${field} must be an object.`))
  const out: Partial<ReviewPolicy['fastMerge']> = {}
  if (raw.minEase !== undefined) {
    if (raw.minEase !== 3 && raw.minEase !== 4 && raw.minEase !== 5)
      return err(configError(`${field}.minEase must be 3, 4, or 5.`))
    out.minEase = raw.minEase
  }
  if (raw.minConfidence !== undefined) {
    if (typeof raw.minConfidence !== 'number' || !Number.isFinite(raw.minConfidence) || raw.minConfidence < 0 || raw.minConfidence > 100)
      return err(configError(`${field}.minConfidence must be a number between 0 and 100.`))
    out.minConfidence = Math.round(raw.minConfidence)
  }
  for (const key of ['allowSanityProof', 'docsAndDepsOnly', 'requireTestChange'] as const) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== 'boolean')
        return err(configError(`${field}.${key} must be a boolean.`))
      out[key] = raw[key]
    }
  }
  return ok(out)
}

/** Parses untrusted YAML/JSON preset config into a validated `PresetSelectionConfig`. */
export function parsePresetSelectionConfig(raw: unknown): Result<PresetSelectionConfig, TaskFailure> {
  if (raw === null || raw === undefined)
    return ok({})
  if (!isPlainObject(raw))
    return err(configError('Preset configuration must be a YAML or JSON object.'))

  const config: PresetSelectionConfig = {}
  const collectedIgnorePaths: string[] = []
  const collectedSensitivePaths: string[] = []
  let legacyContainedPaths: string[] | undefined
  let legacyReviewRoles: SpecialistRole[] | undefined

  if (raw.preset !== undefined) {
    if (typeof raw.preset !== 'string' || raw.preset.trim().length === 0)
      return err(configError('preset must be a non-empty string.'))
    config.preset = raw.preset.trim()
  }
  if (raw.labels !== undefined) {
    const parsed = parseLabels(raw.labels)
    if (parsed._tag === 'Err')
      return parsed
    config.labels = parsed.value
  }
  if (raw.review !== undefined) {
    if (!isPlainObject(raw.review))
      return err(configError('review must be an object.'))
    if (raw.review.roles !== undefined) {
      const roles = parseRoles(raw.review.roles, 'review.roles')
      if (roles._tag === 'Err')
        return roles
      legacyReviewRoles = roles.value
    }
    if (raw.review.ignorePaths !== undefined) {
      const ignored = parsePathList(raw.review.ignorePaths, 'review.ignorePaths')
      if (ignored._tag === 'Err')
        return ignored
      collectedIgnorePaths.push(...ignored.value)
    }
    if (raw.review.mergeRisk !== undefined) {
      if (!isPlainObject(raw.review.mergeRisk))
        return err(configError('review.mergeRisk must be an object.'))
      if (raw.review.mergeRisk.sensitivePaths !== undefined) {
        const sensitive = parseSensitivePathsField(raw.review.mergeRisk.sensitivePaths, 'review.mergeRisk.sensitivePaths')
        if (sensitive._tag === 'Err')
          return sensitive
        collectedSensitivePaths.push(...sensitive.value)
      }
      if (raw.review.mergeRisk.ignorePaths !== undefined) {
        const ignored = parsePathList(raw.review.mergeRisk.ignorePaths, 'review.mergeRisk.ignorePaths')
        if (ignored._tag === 'Err')
          return ignored
        collectedIgnorePaths.push(...ignored.value)
      }
      if (raw.review.mergeRisk.containedPaths !== undefined) {
        const contained = parsePathList(raw.review.mergeRisk.containedPaths, 'review.mergeRisk.containedPaths')
        if (contained._tag === 'Err')
          return contained
        legacyContainedPaths = contained.value
      }
    }
  }
  if (raw.mergeRisk !== undefined) {
    if (!isPlainObject(raw.mergeRisk))
      return err(configError('mergeRisk must be an object.'))
    if (raw.mergeRisk.sensitivePaths !== undefined) {
      const sensitive = parseSensitivePathsField(raw.mergeRisk.sensitivePaths, 'mergeRisk.sensitivePaths')
      if (sensitive._tag === 'Err')
        return sensitive
      collectedSensitivePaths.push(...sensitive.value)
    }
    if (raw.mergeRisk.ignorePaths !== undefined) {
      const ignored = parsePathList(raw.mergeRisk.ignorePaths, 'mergeRisk.ignorePaths')
      if (ignored._tag === 'Err')
        return ignored
      collectedIgnorePaths.push(...ignored.value)
    }
    if (raw.mergeRisk.containedPaths !== undefined) {
      const contained = parsePathList(raw.mergeRisk.containedPaths, 'mergeRisk.containedPaths')
      if (contained._tag === 'Err')
        return contained
      legacyContainedPaths = contained.value
    }
  }
  if (raw.ignorePaths !== undefined) {
    const ignored = parsePathList(raw.ignorePaths, 'ignorePaths')
    if (ignored._tag === 'Err')
      return ignored
    collectedIgnorePaths.push(...ignored.value)
  }
  if (raw.sensitivePaths !== undefined) {
    const sensitive = parseSensitivePathsField(raw.sensitivePaths, 'sensitivePaths')
    if (sensitive._tag === 'Err')
      return sensitive
    collectedSensitivePaths.push(...sensitive.value)
  }
  if (raw.reviewers !== undefined) {
    if (Array.isArray(raw.reviewers)) {
      const parsed = parseRoles(raw.reviewers, 'reviewers')
      if (parsed._tag === 'Err')
        return parsed
      config.reviewers = { set: parsed.value }
    }
    else if (isPlainObject(raw.reviewers)) {
      config.reviewers = {}
      if (raw.reviewers.set !== undefined) {
        const parsed = parseRoles(raw.reviewers.set, 'reviewers.set')
        if (parsed._tag === 'Err')
          return parsed
        config.reviewers.set = parsed.value
      }
      if (raw.reviewers.add !== undefined) {
        const parsed = parseRoles(raw.reviewers.add, 'reviewers.add')
        if (parsed._tag === 'Err')
          return parsed
        config.reviewers.add = parsed.value
      }
    }
    else {
      return err(configError('reviewers must be an array of roles or an object with set or add arrays.'))
    }
  }
  if (legacyReviewRoles !== undefined) {
    config.reviewers ??= {}
    if (config.reviewers.set === undefined)
      config.reviewers.set = legacyReviewRoles
  }
  if (raw.policy !== undefined) {
    if (!isPlainObject(raw.policy))
      return err(configError('policy must be an object.'))
    config.policy = {}
    if (raw.policy.fastMerge !== undefined) {
      const fm = parseFastMerge(raw.policy.fastMerge, 'policy.fastMerge')
      if (fm._tag === 'Err')
        return fm
      config.policy.fastMerge = fm.value
    }
    if (raw.policy.sensitivePaths !== undefined) {
      const sensitive = parseSensitivePathsField(raw.policy.sensitivePaths, 'policy.sensitivePaths')
      if (sensitive._tag === 'Err')
        return sensitive
      if (sensitive.value.length > 0)
        config.policy.sensitivePaths = { add: sensitive.value }
    }
    if (raw.policy.ignorePaths !== undefined) {
      const ignored = parsePathList(raw.policy.ignorePaths, 'policy.ignorePaths')
      if (ignored._tag === 'Err')
        return ignored
      config.policy.ignorePaths = ignored.value
    }
    if (raw.policy.containedPaths !== undefined) {
      const contained = parsePathList(raw.policy.containedPaths, 'policy.containedPaths')
      if (contained._tag === 'Err')
        return contained
      config.policy.containedPaths = contained.value
    }
    if (raw.policy.repairMaxRounds !== undefined) {
      if (typeof raw.policy.repairMaxRounds !== 'number' || !Number.isInteger(raw.policy.repairMaxRounds) || raw.policy.repairMaxRounds < 0)
        return err(configError('policy.repairMaxRounds must be a non-negative integer.'))
      config.policy.repairMaxRounds = raw.policy.repairMaxRounds
    }
  }
  if (legacyContainedPaths !== undefined) {
    config.policy ??= {}
    if (config.policy.containedPaths === undefined)
      config.policy.containedPaths = legacyContainedPaths
  }
  if (collectedIgnorePaths.length > 0)
    config.ignorePaths = dedupe(collectedIgnorePaths)
  if (collectedSensitivePaths.length > 0)
    config.sensitivePaths = dedupe(collectedSensitivePaths)

  return ok(config)
}

/** Parses a YAML preset string directly into a resolved `ReviewPolicy`. */
export function parseReviewPolicyYaml(yamlText: string): Result<ReviewPolicy, TaskFailure> {
  if (yamlText.trim().length === 0)
    return ok(BUILTIN_REVIEW_POLICIES.balanced)
  let raw: unknown
  try {
    raw = parseYaml(yamlText)
  }
  catch {
    return err(configError('Invalid YAML in preset configuration.'))
  }
  const parsed = parsePresetSelectionConfig(raw)
  if (parsed._tag === 'Err')
    return parsed
  return resolveReviewPolicy(parsed.value)
}

/** Loads and resolves a YAML preset file from disk, defaulting to `balanced` when absent. */
export async function loadReviewPolicy(configPath: string): Promise<Result<ReviewPolicy, TaskFailure>> {
  const resolvedPath = resolve(configPath)
  const rawText = await readFile(resolvedPath, 'utf8').then(ok, (error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
      return ok('')
    return err(configError(`Cannot read preset configuration ${resolvedPath}.`))
  })
  if (rawText._tag === 'Err')
    return rawText
  return parseReviewPolicyYaml(rawText.value)
}

/** Resolves a `PresetSelectionConfig` into a concrete `ReviewPolicy` while keeping built-in sensitive paths immutable. */
export function resolveReviewPolicy(config: PresetSelectionConfig): Result<ReviewPolicy, TaskFailure> {
  let bucket: PresetBucket = 'balanced'

  if (config.preset !== undefined) {
    if (!isPresetBucket(config.preset))
      return err(configError(`Unknown preset: ${config.preset}.`))
    bucket = config.preset
  }

  const base = BUILTIN_REVIEW_POLICIES[bucket]
  let reviewers: SpecialistRole[] = [...base.reviewers]
  if (config.reviewers?.set)
    reviewers = [...config.reviewers.set]
  if (config.reviewers?.add)
    reviewers = dedupe([...reviewers, ...config.reviewers.add])

  const sensitivePaths = dedupe([
    ...BUILTIN_SENSITIVE_PATHS,
    ...base.mergeRisk.sensitivePaths,
    ...(config.sensitivePaths ?? []),
    ...(config.policy?.sensitivePaths?.add ?? []),
  ])

  const ignorePaths = dedupe([
    ...(base.mergeRisk.ignorePaths ?? []),
    ...(config.ignorePaths ?? []),
    ...(config.policy?.ignorePaths ?? []),
  ])

  const fastMerge = {
    ...base.fastMerge,
    ...config.policy?.fastMerge,
  }

  return ok({
    ...base,
    name: bucket,
    reviewers,
    fastMerge,
    mergeRisk: {
      ...base.mergeRisk,
      sensitivePaths,
      containedPaths: [...(config.policy?.containedPaths ?? base.mergeRisk.containedPaths)],
      ignorePaths,
      requireTestChange: fastMerge.requireTestChange,
    },
    repairMaxRounds: config.policy?.repairMaxRounds ?? base.repairMaxRounds,
    labels: {
      ...base.labels,
      ...config.labels,
    },
  })
}

/**
 * Selects the effective model tier for one pull request review, always elevating
 * high-risk changes (`ease <= 2`, `worth >= 5`, protected/sensitive paths, or external forks)
 * to `flagship` even on `rapid` or `frugal` presets.
 */
export function selectEffectiveModelTier(
  policy: ReviewPolicy,
  input: EffectiveModelTierInput,
): ModelTier {
  if (
    input.hasProtectedPaths
    || input.hasSensitivePaths
    || input.isExternalFork
    || input.ease <= 2
    || input.worth >= 5
  ) {
    return 'flagship'
  }
  if (input.isTrivial || input.stage === 1)
    return policy.modelTier.stage1
  return policy.modelTier.default
}
