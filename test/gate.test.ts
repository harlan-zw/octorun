import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { planPullRequestReview } from '../src/gate.ts'
import { DEFAULT_MERGE_RISK_POLICY } from '../src/merge-risk.ts'
import { DEFAULT_REPO_GATE_CONFIG, parseRepoConfig } from '../src/repo-config.ts'

const HEAD_SHA = 'a'.repeat(40)

describe('pr gate planner and .octorun.yaml gate/checks config', () => {
  it('skips prose-only pull requests cleanly while keeping protected instruction files gated', () => {
    const prosePlan = planPullRequestReview({
      headSha: HEAD_SHA,
      title: 'docs: clarify quickstart',
      files: [{ path: 'README.md', status: 'modified', additions: 12, deletions: 4 }],
      gate: { ...DEFAULT_REPO_GATE_CONFIG, enabled: true },
      checks: [],
      mergeRiskPolicy: DEFAULT_MERGE_RISK_POLICY,
    })
    expect(prosePlan.skipAll).toBe(true)
    expect(prosePlan.stage1).toEqual([])
    expect(prosePlan.stage2).toEqual([])
    expect(prosePlan.mergeProofEligible).toBe(true)

    const agentsPlan = planPullRequestReview({
      headSha: HEAD_SHA,
      title: 'docs: tweak AGENTS.md',
      files: [{ path: 'AGENTS.md', status: 'modified', additions: 3, deletions: 1 }],
      gate: { ...DEFAULT_REPO_GATE_CONFIG, enabled: true },
      checks: [],
      mergeRiskPolicy: DEFAULT_MERGE_RISK_POLICY,
    })
    expect(agentsPlan.skipAll).toBe(false)
    expect(agentsPlan.stage2.map(check => check.id)).toEqual(['adversarial'])
    expect(agentsPlan.mergeProofEligible).toBe(true)

    const docsCodePlan = planPullRequestReview({
      headSha: HEAD_SHA,
      title: 'docs: add executable example under docs',
      files: [{ path: 'docs/examples/session.ts', status: 'added', additions: 20, deletions: 0 }],
      gate: { ...DEFAULT_REPO_GATE_CONFIG, enabled: true },
      checks: [],
      mergeRiskPolicy: DEFAULT_MERGE_RISK_POLICY,
    })
    expect(docsCodePlan.skipAll).toBe(false)
    expect(docsCodePlan.stage2.map(check => check.id)).toEqual(['sanity'])
  })

  it('schedules sanity for tiny isolated fixes without granting mergeProofEligible', () => {
    const plan = planPullRequestReview({
      headSha: HEAD_SHA,
      title: 'fix(parser): guard empty token',
      files: [{ path: 'src/util.ts', status: 'modified', additions: 6, deletions: 2 }],
      gate: { ...DEFAULT_REPO_GATE_CONFIG, enabled: true },
      checks: [],
      mergeRiskPolicy: DEFAULT_MERGE_RISK_POLICY,
    })
    expect(plan.skipAll).toBe(false)
    expect(plan.runDirection).toBe(false)
    expect(plan.stage2.map(check => check.id)).toEqual(['sanity'])
    expect(plan.mergeProofEligible).toBe(false)
  })

  it('triggers Direction and compiled mdream bundle-cpu check when matching paths change', async () => {
    const exampleYaml = await readFile(resolve(process.cwd(), 'examples/octorun-mdream.yaml'), 'utf8')
    const parsed = parseRepoConfig(exampleYaml)
    expect(parsed._tag).toBe('Ok')
    if (parsed._tag !== 'Ok')
      return

    const plan = planPullRequestReview({
      headSha: HEAD_SHA,
      title: 'feat(html): stream table parsing',
      files: [
        { path: 'packages/mdream/src/parse.ts', status: 'modified', additions: 65, deletions: 20 },
        { path: 'README.md', status: 'modified', additions: 4, deletions: 1 },
      ],
      gate: parsed.value.gate ?? DEFAULT_REPO_GATE_CONFIG,
      checks: parsed.value.checks ?? [],
      mergeRiskPolicy: parsed.value.review.mergeRisk,
    })
    expect(plan.skipAll).toBe(false)
    expect(plan.runDirection).toBe(true)
    expect(plan.directionMode).toBe('shadow')
    expect(plan.stage1.map(check => check.id)).toEqual(['direction'])
    expect(plan.stage2.map(check => check.id)).toEqual(['adversarial', 'bundle-cpu'])
    const bundleCheck = plan.stage2.find(check => check.id === 'bundle-cpu')
    expect(bundleCheck?.matchedPaths).toEqual(['packages/mdream/src/parse.ts'])
    expect(bundleCheck?.metrics).toEqual(['bundle-size', 'cpu-time', 'allocations', 'tree-shaking'])
    expect(plan.mergeProofEligible).toBe(true)
  })

  it('rejects unknown check ids, disallowed metrics, and invalid direction modes in .octorun.yaml', () => {
    expect(parseRepoConfig('version: 1\nchecks:\n  - id: run-arbitrary-shell\n')._tag).toBe('Err')
    expect(parseRepoConfig('version: 1\nchecks:\n  - id: bundle-cpu\n    metrics: [made-up-metric]\n')._tag).toBe('Err')
    expect(parseRepoConfig('version: 1\ngate:\n  directionMode: invalid\n')._tag).toBe('Err')
  })
})
