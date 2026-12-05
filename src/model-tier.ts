import type { BridgeProviderKind } from './bridge-protocol.ts'
import type { Result } from './types.ts'
import { err, ok } from './types.ts'

/**
 * Capacity tier for provider-agnostic model selection.
 *
 * Defaults to `flagship` (Opus 5.5 class) so workflows and env files never need
 * to bake literal model IDs when using the default tier.
 */
export type ModelTier = 'flagship' | 'standard' | 'fast'

export const MODEL_TIERS: readonly ModelTier[] = ['flagship', 'standard', 'fast']

export const DEFAULT_MODEL_TIER: ModelTier = 'flagship'

export const PROVIDER_MODEL_ENV_KEYS: Record<BridgeProviderKind, string> = {
  claude: 'OCTORUN_CLAUDE_MODEL',
  codex: 'OCTORUN_CODEX_MODEL',
  agy: 'OCTORUN_AGY_MODEL',
  http: 'OCTORUN_HTTP_MODEL',
  ollama: 'OCTORUN_OLLAMA_MODEL',
  acp: 'OCTORUN_ACP_MODEL',
}

export const PROVIDER_TIER_MODELS: Record<BridgeProviderKind, Record<ModelTier, string | undefined>> = {
  claude: {
    flagship: 'claude-opus-5-5',
    standard: 'claude-sonnet-4-6',
    fast: 'claude-haiku-4-5',
  },
  codex: {
    flagship: undefined,
    standard: 'gpt-5-mini',
    fast: 'gpt-5-nano',
  },
  agy: {
    flagship: undefined,
    standard: undefined,
    fast: undefined,
  },
  http: {
    flagship: 'gpt-5',
    standard: 'gpt-5-mini',
    fast: 'gpt-5-nano',
  },
  ollama: {
    flagship: 'qwen2.5-coder:32b',
    standard: 'qwen2.5-coder:14b',
    fast: 'qwen2.5-coder:7b',
  },
  acp: {
    flagship: undefined,
    standard: undefined,
    fast: undefined,
  },
}

export interface ResolveProviderModelOptions {
  model?: string
  tier?: ModelTier | string
  env?: NodeJS.ProcessEnv
  /**
   * When false (multi-provider failover bridge), ignores global `OCTORUN_MODEL`
   * so one provider's model ID never leaks into a fallback provider.
   */
  allowGlobalModelEnv?: boolean
}

export function parseModelTier(value: string | undefined): Result<ModelTier> {
  const trimmed = value?.trim().toLowerCase()
  if (!trimmed)
    return ok(DEFAULT_MODEL_TIER)
  if ((MODEL_TIERS as readonly string[]).includes(trimmed))
    return ok(trimmed as ModelTier)
  return err({
    _tag: 'Configuration',
    message: `Invalid model tier "${value}". Expected one of: ${MODEL_TIERS.join(', ')}.`,
  })
}

/**
 * Resolves the concrete model identifier for one provider from explicit overrides,
 * per-provider env variables (`OCTORUN_<PROVIDER>_MODEL`), optional global
 * `OCTORUN_MODEL`, or the configured capacity tier (`OCTORUN_MODEL_TIER`, default `flagship`).
 */
export function resolveProviderModel(
  kind: BridgeProviderKind,
  options: ResolveProviderModelOptions = {},
): Result<string | undefined> {
  const env = options.env ?? {}
  const parsedTier = parseModelTier(options.tier ?? env.OCTORUN_MODEL_TIER)
  if (parsedTier._tag === 'Err')
    return parsedTier

  const explicit = options.model?.trim()
  if (explicit)
    return ok(explicit)

  const providerOverride = env[PROVIDER_MODEL_ENV_KEYS[kind]]?.trim()
  if (providerOverride)
    return ok(providerOverride)

  if (options.allowGlobalModelEnv !== false) {
    const globalOverride = env.OCTORUN_MODEL?.trim()
    if (globalOverride)
      return ok(globalOverride)
  }

  return ok(PROVIDER_TIER_MODELS[kind][parsedTier.value])
}
