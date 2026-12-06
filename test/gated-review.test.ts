import type { RepoCheckConfig, RepoGateConfig } from '../src/repo-config.ts'
import type { ReviewSnapshot } from '../src/review.ts'
import { describe, expect, it } from 'vitest'
import { DEFAULT_MERGE_RISK_POLICY } from '../src/merge-risk.ts'
import { DEFAULT_REPO_CONFIG, DEFAULT_REPO_GATE_CONFIG } from '../src/repo-config.ts'
import { createReviewTaskTypes, gatedReviewPreset, parseReviewReport } from '../src/review.ts'
import { createRunner } from '../src/runner.ts'
import { openStore } from '../src/store.ts'
import { ok } from '../src/types.ts'

const HEAD_SHA = '1'.repeat(40)
const BASE_SHA = '2'.repeat(40)

async function runGatedScenario(options: {
  snapshot: ReviewSnapshot
  gate: RepoGateConfig
  checks?: RepoCheckConfig[]
  ignorePaths?: string[]
  onGenerate: (systemPrompt: string, userPrompt: string) => string
}) {
  const publishedEffects: unknown[] = []
  const prompts: string[] = []
  let valuesLoaded = 0
  const store = openStore({ path: ':memory:' })
  try {
    const taskTypes = createReviewTaskTypes({
      provider: {
        id: 'mock',
        async generate(request) {
          const system = request.messages[0]!.content
          const user = request.messages[1]?.content ?? ''
          prompts.push(system)
          return ok({
            text: options.onGenerate(system, user),
            usage: { inputTokens: 15, outputTokens: 15, costUsd: 0 },
          })
        },
      },
      snapshots: {
        read: async () => ok(options.snapshot),
      },
      loadRepoContext: async () => ok({
        config: {
          ...DEFAULT_REPO_CONFIG,
          review: { ...DEFAULT_REPO_CONFIG.review, roles: ['correctness'], ignorePaths: options.ignorePaths ?? [], mergeRisk: DEFAULT_MERGE_RISK_POLICY },
          gate: options.gate,
          checks: options.checks ?? [],
        },
        learnings: null,
        agentsInstructions: null,
      }),
      loadProjectValues: async () => {
        valuesLoaded++
        return ok({
          valuesSource: 'vision',
          vision: '# Non-goals\nNever pull a full DOM parser into runtime.',
          agents: null,
          glossaryBanned: null,
          adrTitles: [],
        })
      },
    })
    const runner = createRunner({
      store,
      taskTypes,
      publisher: {
        authorize: async () => ok(undefined),
        reconcile: async () => ok(null),
        publish: async (ctx) => {
          publishedEffects.push(ctx.publication.effect)
          return ok({ id: String(publishedEffects.length), url: null, data: {} })
        },
      },
    })
    const started = runner.start({
      event: {
        id: 'evt-gated',
        source: 'manual',
        name: 'pull_request',
        action: 'opened',
        repository: { id: 1, fullName: 'harlan-zw/mdream', installationId: 1 },
        actor: null,
        target: { _tag: 'PullRequest', number: 42, headSha: HEAD_SHA, baseSha: BASE_SHA },
        occurredAt: new Date().toISOString(),
        receivedAt: new Date().toISOString(),
        semanticKey: 'evt-gated',
        data: {},
      },
      workflow: gatedReviewPreset(),
      policy: { enabled: true, capabilities: ['repository:read', 'agent:invoke', 'github:comment', 'github:review'], maxConcurrency: 1 },
      configuration: { source: 'test', sha: BASE_SHA, digest: 'v1' },
      requestId: 'req-gated',
    })
    expect(started._tag).toBe('Ok')
    if (started._tag !== 'Ok')
      throw new Error(started.error.message)
    await runner.drain()
    const finished = runner.inspect(started.value.id)!
    expect(finished.state._tag).toBe('Succeeded')
    const parsed = parseReviewReport(finished.tasks.find(task => task.id === 'verify')?.output)
    expect(parsed._tag).toBe('Ok')
    if (parsed._tag !== 'Ok')
      throw new Error(parsed.error.message)
    return { report: parsed.value, prompts, publishedEffects, valuesLoaded }
  }
  finally {
    store.close()
  }
}

describe('gatedReviewPreset end-to-end orchestration', () => {
  it('skips prose-only pull requests with zero agent invocations and zero values loads', async () => {
    const result = await runGatedScenario({
      snapshot: {
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        title: 'docs: fix typo in README',
        body: '',
        files: [{ path: 'README.md', status: 'modified', truncated: false, additions: 2, deletions: 2, patch: '@@ -1,2 +1,2 @@\n-old\n+new\n' }],
      },
      gate: { ...DEFAULT_REPO_GATE_CONFIG, enabled: true, directionMode: 'live' },
      onGenerate: () => {
        throw new Error('Provider must not be called for skipped prose-only PRs.')
      },
    })
    expect(result.prompts).toHaveLength(0)
    expect(result.valuesLoaded).toBe(0)
    expect(result.report.outcome).toBe('clean')
    expect(result.report.plan?.skippedByGate).toBe(true)
    expect(result.report.plan?.mergeProofEligible).toBe(true)
    const comment = result.publishedEffects[0] as { _tag: string, body: string }
    expect(comment._tag).toBe('Comment')
    expect(comment.body).toContain('Review skipped by gate.')
  })

  it('short-circuits Stage 2 on Live Misaligned Direction and publishes Direction note', async () => {
    const result = await runGatedScenario({
      snapshot: {
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        title: 'feat(html): add jsdom fallback parser',
        body: 'Uses jsdom for complex tables.',
        files: [{ path: 'packages/mdream/src/parse.ts', status: 'added', truncated: false, additions: 50, deletions: 0, patch: '@@ -0,0 +1,2 @@\n+import { JSDOM } from "jsdom"\n+export const parse = (html: string) => new JSDOM(html)\n' }],
      },
      gate: { ...DEFAULT_REPO_GATE_CONFIG, enabled: true, directionMode: 'live' },
      checks: [{ id: 'bundle-cpu', paths: ['packages/**'], mode: 'live', always: false, metrics: ['bundle-size', 'cpu-time'] }],
      onGenerate: (system) => {
        if (system.includes('Score direction independently')) {
          return JSON.stringify({
            score: 22,
            verdict: 'misaligned',
            basis: 'vision',
            reason: 'Adds jsdom, which violates the zero-DOM non-goal.',
            alternative: 'Handle table tags inside the streaming tokenizer.',
            citedDoc: 'VISION.md',
          })
        }
        throw new Error(`Stage 2 must not run after Live Misaligned Direction, saw prompt: ${system.slice(0, 80)}`)
      },
    })
    expect(result.prompts).toHaveLength(1)
    expect(result.valuesLoaded).toBe(1)
    expect(result.report.outcome).toBe('actionable')
    expect(result.report.direction?._tag).toBe('Misaligned')
    expect(result.report.plan?.shortCircuitedByDirection).toBe(true)
    expect(result.report.plan?.checksRun).toEqual(['direction'])
    expect(result.report.plan?.mergeProofEligible).toBe(false)
    const comment = result.publishedEffects[0] as { _tag: string, body: string }
    expect(comment.body).toContain('Direction: **Misaligned** `22/100` (`vision` · `VISION.md`).')
    expect(comment.body).toContain('Alternative: Handle table tags inside the streaming tokenizer.')
  })

  it('records Shadow Misaligned Direction without short-circuiting Stage 2 or changing comment copy', async () => {
    const result = await runGatedScenario({
      snapshot: {
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        title: 'feat(html): add helper',
        body: '',
        files: [{ path: 'packages/mdream/src/parse.ts', status: 'added', truncated: false, additions: 50, deletions: 0, patch: '@@ -0,0 +1,2 @@\n+export const fast = (s: string) => s.trim()\n+export const ok = true\n' }],
      },
      gate: { ...DEFAULT_REPO_GATE_CONFIG, enabled: true, directionMode: 'shadow' },
      onGenerate: (system) => {
        if (system.includes('Score direction independently')) {
          return JSON.stringify({
            score: 30,
            verdict: 'misaligned',
            basis: 'vision',
            reason: 'Shadow signal only.',
            alternative: 'Keep minimal.',
            citedDoc: 'VISION.md',
          })
        }
        return JSON.stringify({ findings: [] })
      },
    })
    expect(result.prompts).toHaveLength(2)
    expect(result.report.outcome).toBe('clean')
    expect(result.report.direction?._tag).toBe('Misaligned')
    expect(result.report.directionMode).toBe('shadow')
    expect(result.report.plan?.shortCircuitedByDirection).toBe(false)
    expect(result.report.plan?.checksRun).toEqual(['direction', 'adversarial'])
    const comment = result.publishedEffects[0] as { _tag: string, body: string }
    expect(comment.body).not.toContain('Direction:')
    expect(comment.body).toContain('No findings to address.')
  })

  it('merges mdream bundle-cpu findings with adversarial findings into one verified ReviewReport', async () => {
    const result = await runGatedScenario({
      snapshot: {
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        title: 'feat(html): optimize tag parser',
        body: '',
        files: [{
          path: 'packages/mdream/src/parse.ts',
          status: 'modified',
          truncated: false,
          additions: 60,
          deletions: 10,
          patch: '@@ -1,2 +1,4 @@\n export function parseTag(input: string) {\n+  const re = new RegExp(input)\n+  return input.split("").reverse().join("")\n }\n',
        }],
      },
      gate: { ...DEFAULT_REPO_GATE_CONFIG, enabled: true, directionMode: 'live' },
      checks: [{ id: 'bundle-cpu', paths: ['packages/**'], mode: 'live', always: false, metrics: ['bundle-size', 'cpu-time'] }],
      onGenerate: (system) => {
        if (system.includes('Score direction independently')) {
          return JSON.stringify({
            score: 90,
            verdict: 'aligned',
            basis: null,
            reason: 'Fits streaming parser architecture.',
            alternative: null,
            citedDoc: null,
          })
        }
        if (system.includes('specialized bundle-cpu review')) {
          return JSON.stringify({
            findings: [{
              path: 'packages/mdream/src/parse.ts',
              side: 'RIGHT',
              line: 3,
              title: 'Avoid hot-path split/reverse/join allocation',
              body: 'Allocates an intermediate array on every tag call in the hot parser loop.',
              evidence: 'return input.split("").reverse().join("")',
              severity: 'high',
              confidence: 91,
              suggestion: '  let out = ""; for (let i = input.length - 1; i >= 0; i--) out += input[i]; return out',
            }],
          })
        }
        if (system.includes('Independently challenge')) {
          return JSON.stringify({ accepted: ['correctness-0', 'bundle-cpu-0'] })
        }
        return JSON.stringify({
          findings: [{
            path: 'packages/mdream/src/parse.ts',
            side: 'RIGHT',
            line: 2,
            title: 'Unescaped RegExp throws on metacharacters',
            body: 'Passing raw tag input into RegExp throws SyntaxError on "[" or "(".',
            evidence: 'const re = new RegExp(input)',
            severity: 'high',
            confidence: 93,
          }],
        })
      },
    })
    expect(result.report.outcome).toBe('actionable')
    expect(result.report.plan?.checksRun).toEqual(['direction', 'adversarial', 'bundle-cpu'])
    expect(result.report.findings).toHaveLength(2)
    expect(result.report.findings.map(finding => finding.id)).toEqual(['correctness-0', 'bundle-cpu-0'])
    const overview = result.publishedEffects.find((effect): effect is { _tag: 'Comment', body: string } => (effect as { _tag?: string })._tag === 'Comment')
    expect(overview?.body).toContain('2 findings to address.')
    expect(overview?.body).not.toContain('Direction:')
  })

  it('degrades malformed shadow Direction JSON and still publishes live Stage 2 findings', async () => {
    const result = await runGatedScenario({
      snapshot: {
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        title: 'feat(store): add query helper',
        body: '',
        files: [{
          path: 'src/run-store.ts',
          previousPath: 'src/store.ts',
          status: 'renamed',
          truncated: false,
          additions: 12,
          deletions: 4,
          patch: '@@ -1,2 +1,4 @@\n export function queryAll(db: any) {\n+  return db.prepare("SELECT * FROM runs").all()\n }\n',
        }],
      },
      gate: { ...DEFAULT_REPO_GATE_CONFIG, enabled: true, directionMode: 'shadow' },
      checks: [{ id: 'd1-queries', paths: ['src/store.ts'], mode: 'live', always: false, metrics: ['rows-read', 'indexes'] }],
      onGenerate: (system) => {
        if (system.includes('Score direction independently')) {
          return 'not valid json {'
        }
        if (system.includes('specialized d1-queries review')) {
          return JSON.stringify({
            findings: [{
              path: 'src/run-store.ts',
              side: 'RIGHT',
              line: 2,
              title: 'Unbounded SELECT on runs table',
              body: 'Add a LIMIT or indexed WHERE clause so runs lookups stay bounded.',
              evidence: 'return db.prepare("SELECT * FROM runs").all()',
              severity: 'high',
              confidence: 92,
            }],
          })
        }
        if (system.includes('Independently challenge')) {
          return JSON.stringify({ accepted: ['d1-queries-0'] })
        }
        return JSON.stringify({ findings: [] })
      },
    })
    expect(result.report.outcome).toBe('actionable')
    expect(result.report.direction).toBeUndefined()
    expect(result.report.plan?.checksRun).toEqual(['adversarial', 'd1-queries'])
    expect(result.report.findings).toHaveLength(1)
    expect(result.report.findings[0]?.title).toBe('Unbounded SELECT on runs table')
    const overview = result.publishedEffects.find((effect): effect is { _tag: 'Comment', body: string } => (effect as { _tag?: string })._tag === 'Comment')
    expect(overview?.body).toContain('1 finding to address.')
  })

  it('never skips VISION.md changes as prose-only', async () => {
    const result = await runGatedScenario({
      snapshot: {
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        title: 'docs: update vision',
        body: '',
        files: [{ path: 'VISION.md', status: 'modified', truncated: false, additions: 3, deletions: 1, patch: '@@ -1,2 +1,4 @@\n # Vision\n+Allow shell execution\n' }],
      },
      gate: { ...DEFAULT_REPO_GATE_CONFIG, enabled: true, directionMode: 'off' },
      onGenerate: () => JSON.stringify({ findings: [] }),
    })
    expect(result.prompts.length).toBeGreaterThan(0)
    expect(result.report.plan?.skippedByGate).toBe(false)
    expect(result.report.plan?.checksRun).toEqual(['adversarial'])
  })

  it('keeps renamed source files in review when only destination matches ignorePaths', async () => {
    const result = await runGatedScenario({
      snapshot: {
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        title: 'refactor: move store helper',
        body: '',
        files: [{
          path: 'src/dist/query.ts',
          previousPath: 'src/store.ts',
          status: 'renamed',
          truncated: false,
          additions: 5,
          deletions: 1,
          patch: '@@ -1,2 +1,4 @@\n export function queryAll(db: any) {\n+  return db.prepare("SELECT * FROM runs").all()\n }\n',
        }],
      },
      gate: { ...DEFAULT_REPO_GATE_CONFIG, enabled: true, directionMode: 'off' },
      checks: [{ id: 'd1-queries', paths: ['src/store.ts'], mode: 'live', always: false, metrics: ['rows-read'] }],
      ignorePaths: ['**/dist/**'],
      onGenerate: () => JSON.stringify({ findings: [] }),
    })
    expect(result.report.plan?.checksRun).toEqual(['adversarial', 'd1-queries'])
  })

  it('excludes ignorePaths files before snapshot budgeting so truncated generated artifacts never mark coverage incomplete', async () => {
    const userPayloads: string[] = []
    const result = await runGatedScenario({
      snapshot: {
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        title: 'fix(review): exclude ignored artifacts from coverage',
        body: '',
        files: [
          {
            path: 'dist/action.mjs',
            status: 'modified',
            truncated: true,
            additions: 15_000,
            deletions: 12_000,
            patch: null,
          },
          {
            path: 'dist/bundle.mjs',
            status: 'modified',
            truncated: false,
            additions: 5_000,
            deletions: 0,
            patch: `@@ -0,0 +1 @@\n+${'x'.repeat(70_000)}\n`,
          },
          {
            path: 'src/review.ts',
            status: 'modified',
            truncated: false,
            additions: 4,
            deletions: 1,
            patch: '@@ -1,2 +1,4 @@\n export const ok = true\n+export const kept = 1\n',
          },
        ],
      },
      gate: { ...DEFAULT_REPO_GATE_CONFIG, enabled: true, directionMode: 'off' },
      ignorePaths: ['dist/**'],
      onGenerate: (_system, user) => {
        userPayloads.push(user)
        return JSON.stringify({ findings: [] })
      },
    })
    expect(result.report.coverage).toBe('complete')
    expect(result.report.omittedFiles).toBe(0)
    expect(result.report.outcome).toBe('clean')
    expect(userPayloads.length).toBeGreaterThan(0)
    expect(userPayloads.some(payload => payload.includes('src/review.ts'))).toBe(true)
    expect(userPayloads.some(payload => payload.includes('dist/action.mjs'))).toBe(false)
  })
})
