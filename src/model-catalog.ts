import type { Result, Usage } from './types.ts'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { err, ok } from './types.ts'

export const MODELS_DEV_API_URL = 'https://models.dev/api.json'

export interface ModelCostPerMillion {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
}

export interface ModelLimits {
  context: number
  output: number
  input?: number
}

export interface ModelSpec {
  id: string
  providerId: string
  name: string
  toolCall: boolean
  reasoning: boolean
  structuredOutput: boolean
  vision: boolean
  cost: ModelCostPerMillion | null
  limit: ModelLimits | null
}

export interface ModelCatalog {
  source: string
  fetchedAt: string
  models: Record<string, ModelSpec>
}

export interface LoadModelCatalogOptions {
  cachePath?: string
  url?: string
  ttlMs?: number
  maxBytes?: number
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
  now?: () => Date
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const finiteNonNegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
const positiveInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

function parseCost(raw: unknown): ModelCostPerMillion | null {
  if (!isRecord(raw) || !finiteNonNegative(raw.input) || !finiteNonNegative(raw.output))
    return null
  const cacheRead = finiteNonNegative(raw.cache_read) ? raw.cache_read : finiteNonNegative(raw.cacheRead) ? raw.cacheRead : undefined
  const cacheWrite = finiteNonNegative(raw.cache_write) ? raw.cache_write : finiteNonNegative(raw.cacheWrite) ? raw.cacheWrite : undefined
  return {
    input: raw.input,
    output: raw.output,
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
  }
}

function parseLimit(raw: unknown): ModelLimits | null {
  if (!isRecord(raw) || !positiveInteger(raw.context) || !positiveInteger(raw.output))
    return null
  const input = positiveInteger(raw.input) ? raw.input : undefined
  return { context: raw.context, output: raw.output, ...(input === undefined ? {} : { input }) }
}

function hasImageModality(raw: unknown): boolean {
  if (!isRecord(raw) || !Array.isArray(raw.input))
    return false
  return raw.input.some(item => item === 'image' || (typeof item === 'string' && item.startsWith('image/')))
}

/**
 * Parses a models.dev `api.json` payload into a flat provider/model index.
 *
 * Unknown fields are ignored so upstream catalog additions never break parsing.
 */
export function parseModelsDevPayload(payload: unknown, source = MODELS_DEV_API_URL, fetchedAt = new Date().toISOString()): Result<ModelCatalog> {
  if (!isRecord(payload))
    return err({ _tag: 'Permanent', message: 'The models.dev catalog payload must be a JSON object.' })
  const models: Record<string, ModelSpec> = {}
  for (const [providerId, providerEntry] of Object.entries(payload)) {
    if (!isRecord(providerEntry) || !isRecord(providerEntry.models))
      continue
    for (const [modelKey, rawModel] of Object.entries(providerEntry.models)) {
      if (!isRecord(rawModel))
        continue
      const id = typeof rawModel.id === 'string' && rawModel.id.trim().length > 0 ? rawModel.id.trim() : modelKey
      const name = typeof rawModel.name === 'string' && rawModel.name.trim().length > 0 ? rawModel.name.trim() : id
      const spec: ModelSpec = {
        id,
        providerId,
        name,
        toolCall: rawModel.tool_call === true || rawModel.toolCall === true,
        reasoning: rawModel.reasoning === true,
        structuredOutput: rawModel.structured_output === true || rawModel.structuredOutput === true,
        vision: rawModel.attachment === true || hasImageModality(rawModel.modalities),
        cost: parseCost(rawModel.cost),
        limit: parseLimit(rawModel.limit),
      }
      models[`${providerId}/${id}`] = spec
    }
  }
  return ok({ source, fetchedAt, models })
}

/**
 * Finds metadata for an opaque model ID.
 *
 * Checks exact `provider/model`, then `providerHint/model`, then unambiguous bare `model` ID.
 * Unknown or newly released model IDs return null rather than failing validation.
 */
export function findModelSpec(catalog: ModelCatalog, modelId: string, providerHint?: string): ModelSpec | null {
  const trimmed = modelId.trim()
  if (!trimmed)
    return null
  const exact = catalog.models[trimmed]
  if (exact)
    return exact
  if (providerHint) {
    const hinted = catalog.models[`${providerHint.trim()}/${trimmed}`]
    if (hinted)
      return hinted
  }
  const lower = trimmed.toLowerCase()
  const matches: ModelSpec[] = []
  for (const [key, spec] of Object.entries(catalog.models)) {
    if (key.toLowerCase() === lower || spec.id.toLowerCase() === lower)
      matches.push(spec)
  }
  if (matches.length === 0)
    return null
  if (providerHint) {
    const preferred = matches.find(spec => spec.providerId.toLowerCase() === providerHint.trim().toLowerCase())
    if (preferred)
      return preferred
  }
  const priced = matches.find(spec => spec.cost !== null)
  return priced ?? matches[0] ?? null
}

/** Prices token usage in USD using a catalog entry's per-million rates. */
export function estimateUsageCost(usage: Pick<Usage, 'inputTokens' | 'outputTokens'>, spec: Pick<ModelSpec, 'cost'> | null): number | null {
  if (!spec?.cost)
    return null
  const inputCost = (usage.inputTokens / 1_000_000) * spec.cost.input
  const outputCost = (usage.outputTokens / 1_000_000) * spec.cost.output
  const total = inputCost + outputCost
  return Number.isFinite(total) ? Number(total.toFixed(6)) : null
}

function parseCachedCatalog(raw: unknown): ModelCatalog | null {
  if (!isRecord(raw) || typeof raw.source !== 'string' || typeof raw.fetchedAt !== 'string' || !isRecord(raw.models))
    return null
  const models: Record<string, ModelSpec> = {}
  for (const [key, value] of Object.entries(raw.models)) {
    if (!isRecord(value) || typeof value.id !== 'string' || typeof value.providerId !== 'string' || typeof value.name !== 'string')
      continue
    models[key] = {
      id: value.id,
      providerId: value.providerId,
      name: value.name,
      toolCall: value.toolCall === true,
      reasoning: value.reasoning === true,
      structuredOutput: value.structuredOutput === true,
      vision: value.vision === true,
      cost: parseCost(value.cost),
      limit: parseLimit(value.limit),
    }
  }
  return { source: raw.source, fetchedAt: raw.fetchedAt, models }
}

async function readBoundedResponse(response: Response, maxBytes: number): Promise<Result<string>> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {
      // Response already rejected by size ceiling.
    })
    return err({ _tag: 'Permanent', message: 'The model catalog response exceeded the configured size limit.' })
  }
  if (!response.body)
    return ok('')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done)
      break
    bytes += chunk.value.byteLength
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => {
        // Reader cancelled after exceeding size ceiling.
      })
      return err({ _tag: 'Permanent', message: 'The model catalog response exceeded the configured size limit.' })
    }
    chunks.push(chunk.value)
  }
  return ok(Buffer.concat(chunks, bytes).toString('utf8'))
}

/**
 * Fetches the live models.dev catalog and caches it on disk when `cachePath` is set.
 * Falls back to a cached snapshot when offline or when upstream is temporarily unreachable.
 */
export async function loadModelCatalog(options: LoadModelCatalogOptions = {}): Promise<Result<ModelCatalog>> {
  const url = options.url ?? MODELS_DEV_API_URL
  const ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000
  const maxBytes = options.maxBytes ?? 16 * 1024 * 1024
  const timeoutMs = options.timeoutMs ?? 15_000
  const now = options.now ?? (() => new Date())
  const transport = options.fetch ?? globalThis.fetch

  let cached: ModelCatalog | null = null
  let cacheFresh = false
  if (options.cachePath) {
    const metadata = await stat(options.cachePath).catch(() => null)
    if (metadata?.isFile()) {
      const content = await readFile(options.cachePath, 'utf8').catch(() => null)
      if (content !== null) {
        const parsed = (() => {
          try {
            return parseCachedCatalog(JSON.parse(content))
          }
          catch {
            return null
          }
        })()
        if (parsed) {
          cached = parsed
          const age = now().getTime() - Date.parse(parsed.fetchedAt)
          cacheFresh = Number.isFinite(age) && age >= 0 && age < ttlMs
        }
      }
    }
  }
  if (cached && cacheFresh)
    return ok(cached)

  const parsedUrl = URL.parse(url)
  if (!parsedUrl || (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsedUrl.hostname))))
    return err({ _tag: 'Configuration', message: 'The model catalog URL must use HTTPS or localhost HTTP.' })

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('Model catalog timeout')), timeoutMs)
  timer.unref()
  const fetched = await (async (): Promise<Result<ModelCatalog>> => {
    const response = await transport(url, {
      method: 'GET',
      headers: { 'accept': 'application/json', 'user-agent': 'octorun' },
      redirect: 'error',
      credentials: 'omit',
      signal: controller.signal,
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {
        // Non-OK response body discarded.
      })
      return err({ _tag: 'Transient', message: `The model catalog returned HTTP ${response.status}.` })
    }
    const body = await readBoundedResponse(response, maxBytes)
    if (body._tag === 'Err')
      return body
    const json: unknown = (() => {
      try {
        return JSON.parse(body.value)
      }
      catch {
        return null
      }
    })()
    return parseModelsDevPayload(json, url, now().toISOString())
  })().catch((): Result<ModelCatalog> => err({ _tag: 'Transient', message: 'The model catalog request failed.' }))
  clearTimeout(timer)

  if (fetched._tag === 'Err')
    return cached ? ok(cached) : fetched

  if (options.cachePath) {
    await mkdir(dirname(options.cachePath), { recursive: true, mode: 0o700 })
      .then(() => writeFile(options.cachePath!, `${JSON.stringify(fetched.value)}\n`, { mode: 0o600 }))
      .catch(() => {
        // Cache persistence is best-effort; callers still receive the verified live catalog.
      })
  }
  return fetched
}
