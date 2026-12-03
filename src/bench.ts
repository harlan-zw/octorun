import type { ModelSpec } from './model-catalog.ts'
import type { ReviewFinding, ReviewReport, ReviewSnapshot } from './review.ts'
import type { AgentProvider, Result, Usage } from './types.ts'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { estimateUsageCost } from './model-catalog.ts'
import { adversarialReviewPreset, createReviewTaskTypes, parseReviewReport, parseReviewSnapshot } from './review.ts'
import { createRunner } from './runner.ts'
import { openStore } from './store.ts'
import { err, ok } from './types.ts'

export interface ExpectedBenchFinding {
  path: string
  /** Case-insensitive substring expected in the finding's title, body, or evidence. */
  keyword: string
  minSeverity?: 'critical' | 'high' | 'medium' | 'low'
}

export interface ForbiddenBenchFinding {
  path?: string
  keyword: string
}

export interface BenchCase {
  id: string
  description: string
  snapshot: ReviewSnapshot
  expectedFindings: ExpectedBenchFinding[]
  forbiddenFindings?: ForbiddenBenchFinding[]
  expectedPremise?: 'sound' | 'wrong'
  expectedMergeRisk?: 'Contained' | 'Reviewable' | 'Sensitive'
}

export interface BenchCaseScore {
  id: string
  status: 'Passed' | 'Failed'
  truePositives: number
  falsePositives: number
  falseNegatives: number
  forbiddenHits: number
  premiseMatch: boolean | null
  mergeRiskMatch: boolean | null
  latencyMs: number
  usage: Usage
  estimatedCostUsd: number | null
  findingsCount: number
  error?: string
}

export interface BenchSuiteSummary {
  model: string
  providerId: string
  casesRun: number
  truePositives: number
  falsePositives: number
  falseNegatives: number
  precision: number
  recall: number
  f1: number
  premiseAccuracy: number | null
  mergeRiskAccuracy: number | null
  totalLatencyMs: number
  totalUsage: Usage
  estimatedCostUsd: number | null
  cases: BenchCaseScore[]
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const severityRank: Record<'critical' | 'high' | 'medium' | 'low', number> = { critical: 4, high: 3, medium: 2, low: 1 }

/** Validates a golden pull request benchmark case definition. */
export function parseBenchCase(input: unknown): Result<BenchCase> {
  if (!isRecord(input) || typeof input.id !== 'string' || !input.id.trim() || typeof input.description !== 'string' || !Array.isArray(input.expectedFindings))
    return err({ _tag: 'Configuration', message: 'Benchmark case requires id, description, snapshot, and expectedFindings.' })
  const snapshot = parseReviewSnapshot(input.snapshot)
  if (snapshot._tag === 'Err')
    return snapshot
  const expectedFindings: ExpectedBenchFinding[] = []
  for (const item of input.expectedFindings) {
    if (!isRecord(item) || typeof item.path !== 'string' || typeof item.keyword !== 'string' || !item.keyword.trim())
      return err({ _tag: 'Configuration', message: `Invalid expectedFinding in benchmark case ${input.id}.` })
    const minSeverity = item.minSeverity
    const validSeverity = typeof minSeverity === 'string' && ['critical', 'high', 'medium', 'low'].includes(minSeverity)
      ? minSeverity as 'critical' | 'high' | 'medium' | 'low'
      : undefined
    if (minSeverity !== undefined && validSeverity === undefined)
      return err({ _tag: 'Configuration', message: `Invalid minSeverity in benchmark case ${input.id}.` })
    expectedFindings.push({
      path: item.path,
      keyword: item.keyword,
      ...(validSeverity === undefined ? {} : { minSeverity: validSeverity }),
    })
  }
  const forbiddenFindings: ForbiddenBenchFinding[] = []
  if (input.forbiddenFindings !== undefined) {
    if (!Array.isArray(input.forbiddenFindings))
      return err({ _tag: 'Configuration', message: `forbiddenFindings must be an array in ${input.id}.` })
    for (const item of input.forbiddenFindings) {
      if (!isRecord(item) || typeof item.keyword !== 'string' || (item.path !== undefined && typeof item.path !== 'string'))
        return err({ _tag: 'Configuration', message: `Invalid forbiddenFinding in ${input.id}.` })
      forbiddenFindings.push({ keyword: item.keyword, ...(typeof item.path === 'string' ? { path: item.path } : {}) })
    }
  }
  const expectedPremise = input.expectedPremise
  if (expectedPremise !== undefined && expectedPremise !== 'sound' && expectedPremise !== 'wrong')
    return err({ _tag: 'Configuration', message: `Invalid expectedPremise in ${input.id}.` })
  const expectedMergeRisk = input.expectedMergeRisk
  const validMergeRisk = typeof expectedMergeRisk === 'string' && ['Contained', 'Reviewable', 'Sensitive'].includes(expectedMergeRisk)
    ? expectedMergeRisk as 'Contained' | 'Reviewable' | 'Sensitive'
    : undefined
  if (expectedMergeRisk !== undefined && validMergeRisk === undefined)
    return err({ _tag: 'Configuration', message: `Invalid expectedMergeRisk in ${input.id}.` })
  return ok({
    id: input.id.trim(),
    description: input.description,
    snapshot: snapshot.value,
    expectedFindings,
    ...(forbiddenFindings.length > 0 ? { forbiddenFindings } : {}),
    ...(expectedPremise === undefined ? {} : { expectedPremise }),
    ...(validMergeRisk === undefined ? {} : { expectedMergeRisk: validMergeRisk }),
  })
}

/** Loads every `.json` benchmark case from a directory in deterministic order. */
export async function loadBenchSuite(directory: string): Promise<Result<BenchCase[]>> {
  const entries = await readdir(directory).then(ok, () => err({ _tag: 'Configuration', message: `Cannot read benchmark suite directory: ${directory}.` }))
  if (entries._tag === 'Err')
    return entries
  const jsonFiles = entries.value.filter(name => name.endsWith('.json')).sort()
  if (jsonFiles.length === 0)
    return err({ _tag: 'Configuration', message: `No .json benchmark cases found in ${directory}.` })
  const cases: BenchCase[] = []
  for (const file of jsonFiles) {
    const raw = await readFile(join(directory, file), 'utf8').then(ok, () => err({ _tag: 'Configuration', message: `Cannot read benchmark case: ${file}.` }))
    if (raw._tag === 'Err')
      return raw
    const parsedJson: unknown = (() => {
      try {
        return JSON.parse(raw.value)
      }
      catch {
        return null
      }
    })()
    const parsedCase = parseBenchCase(parsedJson)
    if (parsedCase._tag === 'Err')
      return parsedCase
    cases.push(parsedCase.value)
  }
  return ok(cases)
}

function matchesExpected(finding: ReviewFinding, expected: ExpectedBenchFinding): boolean {
  if (finding.path !== expected.path)
    return false
  if (expected.minSeverity && severityRank[finding.severity] < severityRank[expected.minSeverity])
    return false
  const haystack = `${finding.title} ${finding.body} ${finding.evidence}`.toLowerCase()
  return haystack.includes(expected.keyword.toLowerCase())
}

function matchesForbidden(finding: ReviewFinding, forbidden: ForbiddenBenchFinding): boolean {
  if (forbidden.path && finding.path !== forbidden.path)
    return false
  const haystack = `${finding.title} ${finding.body} ${finding.evidence}`.toLowerCase()
  return haystack.includes(forbidden.keyword.toLowerCase())
}

/** Scores one verified ReviewReport against a golden benchmark case. */
export function scoreBenchReport(benchCase: BenchCase, report: ReviewReport, latencyMs: number, usage: Usage, modelSpec: Pick<ModelSpec, 'cost'> | null = null): BenchCaseScore {
  const matchedFindingIndices = new Set<number>()
  let truePositives = 0
  for (const expected of benchCase.expectedFindings) {
    const index = report.findings.findIndex((finding, idx) => !matchedFindingIndices.has(idx) && matchesExpected(finding, expected))
    if (index >= 0) {
      matchedFindingIndices.add(index)
      truePositives++
    }
  }
  const falseNegatives = benchCase.expectedFindings.length - truePositives
  const falsePositives = report.findings.length - matchedFindingIndices.size
  const forbiddenHits = report.findings.filter(finding => (benchCase.forbiddenFindings ?? []).some(rule => matchesForbidden(finding, rule))).length
  const premiseMatch = benchCase.expectedPremise === undefined ? null : report.premise?.verdict === benchCase.expectedPremise
  const mergeRiskMatch = benchCase.expectedMergeRisk === undefined ? null : report.mergeRisk?._tag === benchCase.expectedMergeRisk
  const estimatedCostUsd = usage.costUsd ?? estimateUsageCost(usage, modelSpec)
  const passed = falseNegatives === 0 && forbiddenHits === 0 && (premiseMatch !== false) && (mergeRiskMatch !== false)
  return {
    id: benchCase.id,
    status: passed ? 'Passed' : 'Failed',
    truePositives,
    falsePositives,
    falseNegatives,
    forbiddenHits,
    premiseMatch,
    mergeRiskMatch,
    latencyMs,
    usage,
    estimatedCostUsd,
    findingsCount: report.findings.length,
  }
}

/**
 * Executes a full golden pull request benchmark suite against one AgentProvider
 * using the exact Octorun review workflow (without posting to GitHub).
 */
export async function runBenchSuite(options: {
  cases: readonly BenchCase[]
  provider: AgentProvider
  model: string
  modelSpec?: Pick<ModelSpec, 'cost'> | null
  now?: () => Date
}): Promise<BenchSuiteSummary> {
  const now = options.now ?? (() => new Date())
  const scores: BenchCaseScore[] = []
  let totalInput = 0
  let totalOutput = 0
  let totalLatencyMs = 0

  for (const benchCase of options.cases) {
    const start = Date.now()
    const store = openStore({ path: ':memory:', now })
    try {
      const taskTypes = createReviewTaskTypes({
        provider: options.provider,
        snapshots: { read: async () => ok(benchCase.snapshot) },
      })
      const runner = createRunner({
        store,
        taskTypes,
        publisher: {
          authorize: async () => ok(undefined),
          reconcile: async () => ok(null),
          publish: async () => ok({ id: 'bench-noop', url: null, data: {} }),
        },
        now,
        concurrency: 1,
      })
      const workflow = adversarialReviewPreset()
      const started = runner.start({
        event: {
          id: `bench:${benchCase.id}`,
          source: 'manual',
          name: 'pull_request',
          action: 'bench',
          repository: { id: 1, fullName: 'bench/suite', installationId: 1 },
          actor: null,
          target: { _tag: 'PullRequest', number: 1, headSha: benchCase.snapshot.headSha, baseSha: benchCase.snapshot.baseSha },
          occurredAt: now().toISOString(),
          receivedAt: now().toISOString(),
          semanticKey: `bench:${benchCase.id}`,
          data: {},
        },
        workflow: { ...workflow, tasks: workflow.tasks.filter(task => task.uses !== 'review.publish') },
        policy: { enabled: true, capabilities: ['repository:read', 'agent:invoke'], maxConcurrency: 1 },
        configuration: { source: 'bench', sha: benchCase.snapshot.baseSha, digest: 'bench-v1' },
        requestId: `bench-${benchCase.id}`,
      })
      if (started._tag === 'Err') {
        scores.push({ id: benchCase.id, status: 'Failed', truePositives: 0, falsePositives: 0, falseNegatives: benchCase.expectedFindings.length, forbiddenHits: 0, premiseMatch: null, mergeRiskMatch: null, latencyMs: Date.now() - start, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, estimatedCostUsd: 0, findingsCount: 0, error: started.error.message })
        continue
      }
      await runner.drain()
      const finished = runner.inspect(started.value.id)
      const latencyMs = Date.now() - start
      totalLatencyMs += latencyMs
      const usage = finished?.usage ?? { inputTokens: 0, outputTokens: 0, costUsd: null }
      totalInput += usage.inputTokens
      totalOutput += usage.outputTokens
      const verifyOutput = finished?.tasks.find(task => task.definition.uses === 'review.verify')?.output
      const report = parseReviewReport(verifyOutput)
      if (!finished || finished.state._tag !== 'Succeeded' || report._tag === 'Err') {
        const message = finished?.state._tag === 'Failed' ? finished.state.error.message : report._tag === 'Err' ? report.error.message : 'Benchmark run did not succeed.'
        scores.push({ id: benchCase.id, status: 'Failed', truePositives: 0, falsePositives: 0, falseNegatives: benchCase.expectedFindings.length, forbiddenHits: 0, premiseMatch: null, mergeRiskMatch: null, latencyMs, usage, estimatedCostUsd: estimateUsageCost(usage, options.modelSpec ?? null), findingsCount: 0, error: message })
        continue
      }
      scores.push(scoreBenchReport(benchCase, report.value, latencyMs, usage, options.modelSpec ?? null))
    }
    finally {
      store.close()
    }
  }

  const truePositives = scores.reduce((sum, item) => sum + item.truePositives, 0)
  const falsePositives = scores.reduce((sum, item) => sum + item.falsePositives, 0)
  const falseNegatives = scores.reduce((sum, item) => sum + item.falseNegatives, 0)
  const precision = truePositives + falsePositives === 0 ? 1 : Number((truePositives / (truePositives + falsePositives)).toFixed(4))
  const recall = truePositives + falseNegatives === 0 ? 1 : Number((truePositives / (truePositives + falseNegatives)).toFixed(4))
  const f1 = precision + recall === 0 ? 0 : Number(((2 * precision * recall) / (precision + recall)).toFixed(4))
  const premiseChecks = scores.filter(item => item.premiseMatch !== null)
  const mergeRiskChecks = scores.filter(item => item.mergeRiskMatch !== null)
  const totalUsage: Usage = { inputTokens: totalInput, outputTokens: totalOutput, costUsd: estimateUsageCost({ inputTokens: totalInput, outputTokens: totalOutput }, options.modelSpec ?? null) }

  return {
    model: options.model,
    providerId: options.provider.id,
    casesRun: scores.length,
    truePositives,
    falsePositives,
    falseNegatives,
    precision,
    recall,
    f1,
    premiseAccuracy: premiseChecks.length ? Number((premiseChecks.filter(item => item.premiseMatch).length / premiseChecks.length).toFixed(4)) : null,
    mergeRiskAccuracy: mergeRiskChecks.length ? Number((mergeRiskChecks.filter(item => item.mergeRiskMatch).length / mergeRiskChecks.length).toFixed(4)) : null,
    totalLatencyMs,
    totalUsage,
    estimatedCostUsd: totalUsage.costUsd,
    cases: scores,
  }
}

/** Formats a benchmark summary into a concise Markdown report table. */
export function formatBenchMarkdown(summary: BenchSuiteSummary): string {
  const lines = [
    `# Octorun Benchmark: ${summary.model} (${summary.providerId})`,
    '',
    `- Cases: ${summary.casesRun}`,
    `- Precision: ${(summary.precision * 100).toFixed(1)}% | Recall: ${(summary.recall * 100).toFixed(1)}% | F1: ${(summary.f1 * 100).toFixed(1)}%`,
    `- Tokens: ${summary.totalUsage.inputTokens} in / ${summary.totalUsage.outputTokens} out${summary.estimatedCostUsd === null ? '' : ` ($${summary.estimatedCostUsd.toFixed(4)})`}`,
    '',
    '| Case | Status | TP | FP | FN | Latency (ms) |',
    '| --- | --- | ---: | ---: | ---: | ---: |',
  ]
  for (const item of summary.cases)
    lines.push(`| ${item.id} | ${item.status} | ${item.truePositives} | ${item.falsePositives} | ${item.falseNegatives} | ${item.latencyMs} |`)
  return `${lines.join('\n')}\n`
}
