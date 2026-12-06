import type { ModelTier } from '../model-tier.ts'
import type { PublisherIdentity, PulldPlugin } from '../profile.ts'
import type { Result, TaskFailure } from '../types.ts'
import type { MergeRiskPolicy } from './merge-risk.ts'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { definePulldPlugin } from '../profile.ts'
import { err, isPlainObject, ok } from '../types.ts'

/** Four universal starter presets derived from the (Ship speed, Must work, Budget) triangle. */
export type PresetBucket = 'strict' | 'balanced' | 'frugal' | 'rapid'

/**
 * Iron-Triangle weights where higher `budget` means more frugal (minimize token spend).
 * Weights are normalized on the simplex so callers cannot claim maximum speed, safety,
 * and frugality simultaneously.
 */
export interface RiskTriangle {
  speed: number
  mustWork: number
  budget: number
}

export type SpecialistRole = 'correctness' | 'security' | 'regression' | 'perf'

export interface GenericPresetLabels {
  ready: string
  spec: string
  needsInfo: string
  autoMerge: string
  delicate: string
}

export interface VerifyAfterMergePolicy {
  mode: 'release-and-smoke' | 'deploy-and-smoke' | 'ci-only' | 'light-smoke'
  skipRevisionOnSkippedDeploy: boolean
  acceptSupersededDeploy: boolean
  failLoudOnSkippedDeploy: boolean
}

export interface ReviewPolicy {
  preset: PresetBucket
  name: string
  triangle: RiskTriangle
  /** Cross-repo fleet priority weight used as tie-breaker after Value (balanced 4 > strict 3 > frugal 2 > rapid 1). */
  fleetPriority: number
  /** Only `strict` enables multi-agent specialist pooling by default; other presets run 1 agent. */
  multiAgentPool: boolean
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
  verifyAfterMerge: VerifyAfterMergePolicy
}

export interface CustomPresetConfig {
  extends?: PresetBucket
  triangle?: RiskTriangle
  reviewers?: readonly SpecialistRole[]
  addReviewers?: readonly SpecialistRole[]
  modelTier?: Partial<ReviewPolicy['modelTier']>
  fastMerge?: Partial<ReviewPolicy['fastMerge']>
  delicateMaxEase?: 1 | 2 | 3
  issueSpecMaxEase?: 1 | 2 | 3
  sensitivePathsAdd?: readonly string[]
  containedPaths?: readonly string[]
  repairMaxRounds?: number
  labels?: Partial<GenericPresetLabels>
  verifyAfterMerge?: Partial<VerifyAfterMergePolicy>
}

export interface PresetSelectionConfig {
  preset?: string
  triangle?: RiskTriangle
  presets?: Record<string, CustomPresetConfig>
  reviewers?: {
    set?: readonly SpecialistRole[]
    add?: readonly SpecialistRole[]
  }
  policy?: {
    fastMerge?: Partial<ReviewPolicy['fastMerge']>
    sensitivePaths?: { add?: readonly string[] }
    containedPaths?: readonly string[]
    repairMaxRounds?: number
  }
  labels?: Partial<GenericPresetLabels>
  verifyAfterMerge?: Partial<VerifyAfterMergePolicy>
}

/**
 * Canonical integer anchors summing to 100, ordered strictly safety-first
 * (`strict > balanced > frugal > rapid`) so equidistant ties break safely.
 */
export const PRESET_ANCHORS: ReadonlyArray<{ bucket: PresetBucket } & RiskTriangle> = [
  { bucket: 'strict', speed: 15, mustWork: 70, budget: 15 },
  { bucket: 'balanced', speed: 40, mustWork: 45, budget: 15 },
  { bucket: 'frugal', speed: 15, mustWork: 35, budget: 50 },
  { bucket: 'rapid', speed: 55, mustWork: 10, budget: 35 },
]

export const DEFAULT_PRESET_LABELS: GenericPresetLabels = {
  ready: 'ready',
  spec: 'needs-spec',
  needsInfo: 'needs-info',
  autoMerge: 'auto-merge',
  delicate: 'delicate',
}

export const BUILTIN_SENSITIVE_PATHS: readonly string[] = [
  '**/migrations/**',
  '**/*.sql',
  '**/.env*',
  '**/*auth*',
  '**/*security*',
  '**/*permission*',
  '**/package.json',
  '**/.npmrc',
  '**/pnpm-workspace.yaml',
  '**/tsconfig*.json',
  '**/wrangler.*',
  '**/Dockerfile*',
  '**/docker-compose*.yml',
  '**/action.yml',
]

export const BUILTIN_REVIEW_POLICIES: Record<PresetBucket, ReviewPolicy> = {
  strict: {
    preset: 'strict',
    name: 'strict',
    triangle: { speed: 15, mustWork: 70, budget: 15 },
    fleetPriority: 3,
    multiAgentPool: true,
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
      requireTestChange: true,
    },
    repairMaxRounds: 3,
    labels: { ...DEFAULT_PRESET_LABELS },
    verifyAfterMerge: {
      mode: 'release-and-smoke',
      skipRevisionOnSkippedDeploy: true,
      acceptSupersededDeploy: true,
      failLoudOnSkippedDeploy: false,
    },
  },
  balanced: {
    preset: 'balanced',
    name: 'balanced',
    triangle: { speed: 40, mustWork: 45, budget: 15 },
    fleetPriority: 4,
    multiAgentPool: false,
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
      requireTestChange: true,
    },
    repairMaxRounds: 3,
    labels: { ...DEFAULT_PRESET_LABELS },
    verifyAfterMerge: {
      mode: 'deploy-and-smoke',
      skipRevisionOnSkippedDeploy: true,
      acceptSupersededDeploy: true,
      failLoudOnSkippedDeploy: false,
    },
  },
  frugal: {
    preset: 'frugal',
    name: 'frugal',
    triangle: { speed: 15, mustWork: 35, budget: 50 },
    fleetPriority: 2,
    multiAgentPool: false,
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
      requireTestChange: false,
    },
    repairMaxRounds: 2,
    labels: { ...DEFAULT_PRESET_LABELS },
    verifyAfterMerge: {
      mode: 'ci-only',
      skipRevisionOnSkippedDeploy: true,
      acceptSupersededDeploy: true,
      failLoudOnSkippedDeploy: false,
    },
  },
  rapid: {
    preset: 'rapid',
    name: 'rapid',
    triangle: { speed: 55, mustWork: 10, budget: 35 },
    fleetPriority: 1,
    multiAgentPool: false,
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
      requireTestChange: false,
    },
    repairMaxRounds: 1,
    labels: { ...DEFAULT_PRESET_LABELS },
    verifyAfterMerge: {
      mode: 'light-smoke',
      skipRevisionOnSkippedDeploy: true,
      acceptSupersededDeploy: true,
      failLoudOnSkippedDeploy: false,
    },
  },
}

const VALID_BUCKETS = new Set<string>(['strict', 'balanced', 'frugal', 'rapid'])
const VALID_ROLES = new Set<string>(['correctness', 'security', 'regression', 'perf'])
const VALID_VERIFY_MODES = new Set<string>(['release-and-smoke', 'deploy-and-smoke', 'ci-only', 'light-smoke'])

export function isPresetBucket(value: string): value is PresetBucket {
  return VALID_BUCKETS.has(value)
}

function configError(message: string): TaskFailure {
  return { _tag: 'Configuration', message }
}

export function resolvePresetBucket(triangle: RiskTriangle): Result<PresetBucket, TaskFailure> {
  const { speed, mustWork, budget } = triangle
  if (!Number.isFinite(speed) || !Number.isFinite(mustWork) || !Number.isFinite(budget))
    return err(configError('Risk triangle weights must be finite numbers.'))
  if (speed < 0 || mustWork < 0 || budget < 0)
    return err(configError('Risk triangle weights must be zero or positive.'))
  const total = speed + mustWork + budget
  if (total <= 0)
    return err(configError('Risk triangle weights must sum to a positive number.'))

  let best: PresetBucket = 'strict'
  let bestDistance = Number.POSITIVE_INFINITY
  for (const anchor of PRESET_ANCHORS) {
    const ds = 100 * speed - total * anchor.speed
    const dm = 100 * mustWork - total * anchor.mustWork
    const db = 100 * budget - total * anchor.budget
    const distance = ds * ds + dm * dm + db * db
    if (distance < bestDistance) {
      bestDistance = distance
      best = anchor.bucket
    }
  }
  return ok(best)
}

function dedupe<T>(items: readonly T[]): T[] {
  return [...new Set(items)]
}

function parseRoles(raw: unknown, field: string): Result<SpecialistRole[], TaskFailure> {
  if (!Array.isArray(raw) || raw.some(item => typeof item !== 'string' || !VALID_ROLES.has(item)))
    return err(configError(`${field} must be an array of correctness, security, regression, or perf.`))
  return ok(raw as SpecialistRole[])
}

function parseLabels(raw: unknown): Result<Partial<GenericPresetLabels>, TaskFailure> {
  if (!isPlainObject(raw))
    return err(configError('labels must be an object of string label names.'))
  const out: Partial<GenericPresetLabels> = {}
  for (const key of ['ready', 'spec', 'needsInfo', 'autoMerge', 'delicate'] as const) {
    const value = raw[key]
    if (value !== undefined) {
      if (typeof value !== 'string' || value.trim().length === 0)
        return err(configError(`labels.${key} must be a non-empty string.`))
      out[key] = value.trim()
    }
  }
  return ok(out)
}

function parseVerifyAfterMerge(raw: unknown): Result<Partial<VerifyAfterMergePolicy>, TaskFailure> {
  if (!isPlainObject(raw))
    return err(configError('verifyAfterMerge must be an object.'))
  const out: Partial<VerifyAfterMergePolicy> = {}
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== 'string' || !VALID_VERIFY_MODES.has(raw.mode))
      return err(configError('verifyAfterMerge.mode must be release-and-smoke, deploy-and-smoke, ci-only, or light-smoke.'))
    out.mode = raw.mode as VerifyAfterMergePolicy['mode']
  }
  if (raw.skipRevisionOnSkippedDeploy !== undefined)
    out.skipRevisionOnSkippedDeploy = Boolean(raw.skipRevisionOnSkippedDeploy)
  if (raw.acceptSupersededDeploy !== undefined)
    out.acceptSupersededDeploy = Boolean(raw.acceptSupersededDeploy)
  if (raw.failLoudOnSkippedDeploy !== undefined)
    out.failLoudOnSkippedDeploy = Boolean(raw.failLoudOnSkippedDeploy)
  return ok(out)
}

function parseTriangleObject(raw: unknown): Result<RiskTriangle, TaskFailure> {
  if (!isPlainObject(raw))
    return err(configError('triangle must be an object with speed, mustWork, and budget numbers.'))
  const speed = Number(raw.speed)
  const mustWork = Number(raw.mustWork)
  const budget = Number(raw.budget)
  const check = resolvePresetBucket({ speed, mustWork, budget })
  if (check._tag === 'Err')
    return check
  return ok({ speed, mustWork, budget })
}

/** Parses untrusted YAML/JSON preset config into a validated `PresetSelectionConfig`. */
export function parsePresetSelectionConfig(raw: unknown): Result<PresetSelectionConfig, TaskFailure> {
  if (raw === null || raw === undefined)
    return ok({})
  if (!isPlainObject(raw))
    return err(configError('Preset configuration must be a YAML or JSON object.'))

  const config: PresetSelectionConfig = {}
  if (raw.preset !== undefined) {
    if (typeof raw.preset !== 'string' || raw.preset.trim().length === 0)
      return err(configError('preset must be a non-empty string.'))
    config.preset = raw.preset.trim()
  }
  if (raw.triangle !== undefined) {
    const tri = parseTriangleObject(raw.triangle)
    if (tri._tag === 'Err')
      return tri
    config.triangle = tri.value
  }
  if (raw.labels !== undefined) {
    const parsed = parseLabels(raw.labels)
    if (parsed._tag === 'Err')
      return parsed
    config.labels = parsed.value
  }
  if (raw.verifyAfterMerge !== undefined) {
    const parsed = parseVerifyAfterMerge(raw.verifyAfterMerge)
    if (parsed._tag === 'Err')
      return parsed
    config.verifyAfterMerge = parsed.value
  }
  if (raw.reviewers !== undefined) {
    if (!isPlainObject(raw.reviewers))
      return err(configError('reviewers must be an object with set or add arrays.'))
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
  if (raw.policy !== undefined) {
    if (!isPlainObject(raw.policy))
      return err(configError('policy must be an object.'))
    config.policy = {}
    if (isPlainObject(raw.policy.fastMerge))
      config.policy.fastMerge = raw.policy.fastMerge as Partial<ReviewPolicy['fastMerge']>
    if (isPlainObject(raw.policy.sensitivePaths) && Array.isArray(raw.policy.sensitivePaths.add))
      config.policy.sensitivePaths = { add: raw.policy.sensitivePaths.add.filter((x): x is string => typeof x === 'string') }
    if (Array.isArray(raw.policy.containedPaths))
      config.policy.containedPaths = raw.policy.containedPaths.filter((x): x is string => typeof x === 'string')
    if (typeof raw.policy.repairMaxRounds === 'number' && Number.isInteger(raw.policy.repairMaxRounds) && raw.policy.repairMaxRounds >= 0)
      config.policy.repairMaxRounds = raw.policy.repairMaxRounds
  }
  if (raw.presets !== undefined) {
    if (!isPlainObject(raw.presets))
      return err(configError('presets must be a map of custom preset names to definitions.'))
    config.presets = {}
    for (const [name, entry] of Object.entries(raw.presets)) {
      if (!isPlainObject(entry))
        return err(configError(`presets.${name} must be an object.`))
      const custom: CustomPresetConfig = {}
      if (entry.extends !== undefined) {
        if (typeof entry.extends !== 'string' || !isPresetBucket(entry.extends))
          return err(configError(`presets.${name}.extends must be strict, balanced, frugal, or rapid.`))
        custom.extends = entry.extends
      }
      if (entry.triangle !== undefined) {
        const tri = parseTriangleObject(entry.triangle)
        if (tri._tag === 'Err')
          return tri
        custom.triangle = tri.value
      }
      if (entry.reviewers !== undefined) {
        const roles = parseRoles(entry.reviewers, `presets.${name}.reviewers`)
        if (roles._tag === 'Err')
          return roles
        custom.reviewers = roles.value
      }
      if (entry.addReviewers !== undefined) {
        const roles = parseRoles(entry.addReviewers, `presets.${name}.addReviewers`)
        if (roles._tag === 'Err')
          return roles
        custom.addReviewers = roles.value
      }
      if (entry.labels !== undefined) {
        const parsed = parseLabels(entry.labels)
        if (parsed._tag === 'Err')
          return parsed
        custom.labels = parsed.value
      }
      if (entry.verifyAfterMerge !== undefined) {
        const parsed = parseVerifyAfterMerge(entry.verifyAfterMerge)
        if (parsed._tag === 'Err')
          return parsed
        custom.verifyAfterMerge = parsed.value
      }
      if (isPlainObject(entry.fastMerge))
        custom.fastMerge = entry.fastMerge as Partial<ReviewPolicy['fastMerge']>
      if (Array.isArray(entry.sensitivePathsAdd))
        custom.sensitivePathsAdd = entry.sensitivePathsAdd.filter((x): x is string => typeof x === 'string')
      if (Array.isArray(entry.containedPaths))
        custom.containedPaths = entry.containedPaths.filter((x): x is string => typeof x === 'string')
      if (typeof entry.repairMaxRounds === 'number' && Number.isInteger(entry.repairMaxRounds) && entry.repairMaxRounds >= 0)
        custom.repairMaxRounds = entry.repairMaxRounds
      config.presets[name] = custom
    }
  }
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
  let name = 'balanced'
  let custom: CustomPresetConfig | undefined

  if (config.preset !== undefined) {
    const customDef = config.presets?.[config.preset]
    if (customDef !== undefined) {
      custom = customDef
      name = config.preset
      if (customDef.triangle !== undefined) {
        const resolved = resolvePresetBucket(customDef.triangle)
        if (resolved._tag === 'Err')
          return resolved
        bucket = resolved.value
      }
      else if (customDef.extends !== undefined) {
        if (!isPresetBucket(customDef.extends))
          return err(configError(`Unknown base preset: ${customDef.extends}.`))
        bucket = customDef.extends
      }
    }
    else if (isPresetBucket(config.preset)) {
      bucket = config.preset
      name = config.preset
    }
    else {
      return err(configError(`Unknown preset: ${config.preset}.`))
    }
  }
  else if (config.triangle !== undefined) {
    const resolved = resolvePresetBucket(config.triangle)
    if (resolved._tag === 'Err')
      return resolved
    bucket = resolved.value
    name = bucket
  }

  const base = BUILTIN_REVIEW_POLICIES[bucket]
  let reviewers: SpecialistRole[] = custom?.reviewers ? [...custom.reviewers] : [...base.reviewers]
  if (custom?.addReviewers)
    reviewers = dedupe([...reviewers, ...custom.addReviewers])
  if (config.reviewers?.set)
    reviewers = [...config.reviewers.set]
  if (config.reviewers?.add)
    reviewers = dedupe([...reviewers, ...config.reviewers.add])

  const sensitivePaths = dedupe([
    ...BUILTIN_SENSITIVE_PATHS,
    ...base.mergeRisk.sensitivePaths,
    ...(custom?.sensitivePathsAdd ?? []),
    ...(config.policy?.sensitivePaths?.add ?? []),
  ])

  const fastMerge = {
    ...base.fastMerge,
    ...custom?.fastMerge,
    ...config.policy?.fastMerge,
  }

  return ok({
    ...base,
    name,
    triangle: config.triangle ?? custom?.triangle ?? base.triangle,
    multiAgentPool: reviewers.length > 1,
    reviewers,
    modelTier: { ...base.modelTier, ...custom?.modelTier },
    fastMerge,
    delicateMaxEase: custom?.delicateMaxEase ?? base.delicateMaxEase,
    issueSpecMaxEase: custom?.issueSpecMaxEase ?? base.issueSpecMaxEase,
    mergeRisk: {
      ...base.mergeRisk,
      sensitivePaths,
      containedPaths: [...(config.policy?.containedPaths ?? custom?.containedPaths ?? base.mergeRisk.containedPaths)],
      requireTestChange: fastMerge.requireTestChange,
    },
    repairMaxRounds: config.policy?.repairMaxRounds ?? custom?.repairMaxRounds ?? base.repairMaxRounds,
    labels: {
      ...base.labels,
      ...custom?.labels,
      ...config.labels,
    },
    verifyAfterMerge: {
      ...base.verifyAfterMerge,
      ...custom?.verifyAfterMerge,
      ...config.verifyAfterMerge,
    },
  })
}

/**
 * Selects the effective model tier for one pull request review, always elevating
 * high-risk changes (`ease <= 2`, `worth === 5`, protected paths, or external forks)
 * to `elevated` (`flagship`) even on `rapid` or `frugal` presets.
 */
export function selectEffectiveModelTier(
  policy: ReviewPolicy,
  context: { ease: number, worth: number, hasProtectedPaths: boolean, isExternalFork?: boolean, stage?: 1 | 2 },
): ModelTier {
  if (context.ease <= 2 || context.worth >= 5 || context.hasProtectedPaths || context.isExternalFork)
    return policy.modelTier.elevated
  return context.stage === 1 ? policy.modelTier.stage1 : policy.modelTier.default
}

export interface PresetPluginOptions {
  policy: ReviewPolicy
  identity?: PublisherIdentity
  extraProtectedPaths?: readonly string[]
}

export interface PulldPresetPlugin extends PulldPlugin {
  readonly policy: ReviewPolicy
}

/**
 * Builds a `PulldPlugin` backed by a resolved `ReviewPolicy` via `definePulldPlugin()`.
 * Keeps `pulld` core completely agnostic while giving any host turnkey preset enforcement.
 */
export function createPresetPlugin(options: PresetPluginOptions): PulldPresetPlugin {
  const base = definePulldPlugin({
    name: `pulld-preset:${options.policy.name}`,
    ...(options.identity !== undefined ? { identity: options.identity } : {}),
    ...(options.extraProtectedPaths && options.extraProtectedPaths.length > 0
      ? { profileOverride: { protectedPaths: [...options.extraProtectedPaths] } }
      : {}),
    authorizeJob: () => ok(undefined),
  })
  return {
    ...base,
    policy: options.policy,
  }
}
