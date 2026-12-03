import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { estimateUsageCost, findModelSpec, loadModelCatalog, parseModelsDevPayload } from '../src/model-catalog.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

const samplePayload = {
  anthropic: {
    id: 'anthropic',
    models: {
      'claude-opus-5-5': {
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        tool_call: true,
        reasoning: true,
        structured_output: true,
        modalities: { input: ['text', 'image'] },
        cost: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
        limit: { context: 200_000, output: 32_000 },
      },
    },
  },
  openai: {
    id: 'openai',
    models: {
      'gpt-6.2-sol': {
        id: 'gpt-6.2-sol',
        name: 'GPT-6.2 Sol',
        tool_call: true,
        reasoning: true,
        cost: { input: 2, output: 10 },
        limit: { context: 400_000, output: 64_000 },
      },
    },
  },
}

describe('model catalog (models.dev)', () => {
  it('parses models.dev payloads, matches opaque model IDs, and prices usage accurately', () => {
    const parsed = parseModelsDevPayload(samplePayload, 'https://models.dev/api.json', '2026-12-04T00:00:00.000Z')
    expect(parsed._tag).toBe('Ok')
    if (parsed._tag !== 'Ok')
      return
    const exact = findModelSpec(parsed.value, 'anthropic/claude-opus-5-5')
    expect(exact).toMatchObject({ providerId: 'anthropic', toolCall: true, reasoning: true, vision: true })
    const bare = findModelSpec(parsed.value, 'gpt-6.2-sol')
    expect(bare?.providerId).toBe('openai')
    expect(findModelSpec(parsed.value, 'brand-new-unlisted-model-2027')).toBeNull()
    expect(estimateUsageCost({ inputTokens: 100_000, outputTokens: 10_000 }, exact)).toBe(0.75)
    expect(estimateUsageCost({ inputTokens: 100_000, outputTokens: 10_000 }, null)).toBeNull()
  })

  it('caches live fetches to disk and falls back to stale cache when offline', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'octorun-models-'))
    dirs.push(dir)
    const cachePath = join(dir, 'models-cache.json')
    let calls = 0
    const mockFetch: typeof fetch = async () => {
      calls++
      return new Response(JSON.stringify(samplePayload), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const now = new Date('2026-12-04T00:00:00.000Z')
    const first = await loadModelCatalog({ cachePath, fetch: mockFetch, now: () => now })
    expect(first._tag).toBe('Ok')
    expect(calls).toBe(1)

    // Fresh cache hits without network.
    const second = await loadModelCatalog({ cachePath, fetch: mockFetch, now: () => new Date(now.getTime() + 60_000) })
    expect(second._tag).toBe('Ok')
    expect(calls).toBe(1)

    // Stale cache falls back gracefully if upstream is unreachable.
    const offline = await loadModelCatalog({
      cachePath,
      fetch: async () => {
        throw new Error('offline')
      },
      now: () => new Date(now.getTime() + 48 * 3600 * 1000),
    })
    expect(offline._tag).toBe('Ok')
    if (offline._tag === 'Ok')
      expect(findModelSpec(offline.value, 'gpt-6.2-sol')?.providerId).toBe('openai')
  })

  it('ignores corrupt cache files and recovers from live fetch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'octorun-models-corrupt-'))
    dirs.push(dir)
    const cachePath = join(dir, 'models-cache.json')
    await writeFile(cachePath, '{not-json')
    const loaded = await loadModelCatalog({
      cachePath,
      fetch: async () => new Response(JSON.stringify(samplePayload), { status: 200 }),
    })
    expect(loaded._tag).toBe('Ok')
  })
})
