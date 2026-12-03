import { describe, expect, it } from 'vitest'
import { combineMergeRisk, DEFAULT_MERGE_RISK_POLICY, mergeRiskFloor } from '../src/merge-risk.ts'
import { loadTrustedRepoContext, parseRepoConfig } from '../src/repo-config.ts'
import { createReviewTaskTypes, parseReviewReport } from '../src/review.ts'
import { createRunner } from '../src/runner.ts'
import { openStore } from '../src/store.ts'
import { ok } from '../src/types.ts'

describe('mergeRisk, .octorun.yaml repo config, and review suggestions', () => {
  it('enforces immutable instruction-file sensitivity and combines floor with agent claim', () => {
    expect(mergeRiskFloor([{ path: 'AGENTS.md', status: 'modified', additions: 1, deletions: 0 }])._tag).toBe('Sensitive')
    expect(mergeRiskFloor([{ path: 'docs/old.md', previousPath: 'CLAUDE.md', status: 'renamed', additions: 0, deletions: 0 }])._tag).toBe('Sensitive')
    expect(mergeRiskFloor([{ path: 'src/auth/login.ts', status: 'modified', additions: 2, deletions: 1 }])._tag).toBe('Sensitive')
    expect(mergeRiskFloor([{ path: 'src/util.ts', status: 'modified', additions: 5, deletions: 2 }])._tag).toBe('Contained')
    expect(mergeRiskFloor([{ path: 'src/util.ts', status: 'modified', additions: 5, deletions: 2 }], { ...DEFAULT_MERGE_RISK_POLICY, requireTestChange: true })._tag).toBe('Reviewable')

    // More dangerous verdict always wins.
    expect(combineMergeRisk({ _tag: 'Contained' }, { _tag: 'Sensitive', reason: 'Shared default changed' })._tag).toBe('Sensitive')
    expect(combineMergeRisk({ _tag: 'Sensitive', reason: 'Migration' }, { _tag: 'Contained' })._tag).toBe('Sensitive')
  })

  it('parses .octorun.yaml and loads trusted learnings and AGENTS.md', async () => {
    const parsed = parseRepoConfig(`
version: 1
review:
  instructions: Check error propagation carefully.
  ignorePaths:
    - "dist/**"
  roles: [correctness]
  proofMode: node-permission
  mergeRisk:
    maximumChangedFiles: 8
    requireTestChange: true
repair:
  enabled: true
  maxRounds: 2
  checkCommand: [pnpm, test:run]
`)
    expect(parsed._tag).toBe('Ok')
    if (parsed._tag !== 'Ok')
      return
    expect(parsed.value.review.proofMode).toBe('node-permission')
    expect(parsed.value.repair.maxRounds).toBe(2)

    const loaded = await loadTrustedRepoContext(async (path) => {
      if (path === '.octorun.yaml')
        return ok('version: 1\nreview:\n  instructions: Avoid silent catches.\n')
      if (path === '.octorun/learnings.md')
        return ok('- Always validate webhook signatures first.')
      if (path === 'AGENTS.md')
        return ok('# Repo rules')
      return ok(null)
    })
    expect(loaded._tag).toBe('Ok')
    if (loaded._tag === 'Ok') {
      expect(loaded.value.learnings).toContain('webhook signatures')
      expect(loaded.value.agentsInstructions).toBe('# Repo rules')
    }
  })

  it('publishes inline GitHub suggestion blocks, premise, and mergeRisk through the review workflow', async () => {
    const publishedEffects: unknown[] = []
    const store = openStore({ path: ':memory:' })
    try {
      const headSha = 'a'.repeat(40)
      const baseSha = 'b'.repeat(40)
      let promptsSeen = 0
      const taskTypes = createReviewTaskTypes({
        provider: {
          id: 'mock',
          async generate(request) {
            promptsSeen++
            if (request.messages[0]!.content.includes('Independently challenge'))
              return ok({ text: JSON.stringify({ accepted: ['correctness-0'] }), usage: { inputTokens: 10, outputTokens: 10, costUsd: 0 } })
            expect(request.messages[0]!.content).toContain('Avoid silent catches')
            return ok({
              text: JSON.stringify({
                premise: { verdict: 'sound', reason: 'Fix keeps intended API.' },
                mergeRisk: { verdict: 'reviewable', reason: 'Changes parser fallback path.' },
                findings: [{
                  path: 'src/a.ts',
                  side: 'RIGHT',
                  line: 2,
                  title: 'Guard null input',
                  body: 'Passing null throws TypeError.',
                  evidence: 'return input.trim()',
                  severity: 'high',
                  confidence: 92,
                  impact: 88,
                  suggestion: 'return input?.trim() ?? ""',
                }],
              }),
              usage: { inputTokens: 20, outputTokens: 20, costUsd: 0 },
            })
          },
        },
        snapshots: {
          read: async () => ok({
            headSha,
            baseSha,
            title: 'Trim input',
            body: '',
            files: [{ path: 'src/a.ts', status: 'modified', truncated: false, additions: 1, deletions: 1, patch: '@@ -1,2 +1,2 @@\n export function clean(input) {\n-return String(input)\n+return input.trim()\n' }],
          }),
        },
        loadRepoContext: async () => ok({
          config: { version: 1, review: { instructions: 'Avoid silent catches.', ignorePaths: [], roles: ['correctness'], proofMode: 'off', mergeRisk: DEFAULT_MERGE_RISK_POLICY, learningsPath: '.octorun/learnings.md', readAgentsMd: false }, repair: { enabled: false, maxRounds: 3, allowedBranches: [] } },
          learnings: '- Keep null guards explicit.',
          agentsInstructions: null,
        }),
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
        event: { id: 'e1', source: 'manual', name: 'pull_request', action: 'opened', repository: { id: 1, fullName: 'acme/app', installationId: 1 }, actor: null, target: { _tag: 'PullRequest', number: 5, headSha, baseSha }, occurredAt: new Date().toISOString(), receivedAt: new Date().toISOString(), semanticKey: 'e1', data: {} },
        workflow: { version: 1, id: 'adversarial-review', name: 'Adversarial review', on: [], tasks: [{ id: 'snapshot', uses: 'review.snapshot', with: {} }, { id: 'reviewers', uses: 'review.adversarial', with: { snapshot: { $ref: 'tasks.snapshot.output' }, roles: ['correctness'] } }, { id: 'verify', uses: 'review.verify', with: { snapshot: { $ref: 'tasks.snapshot.output' }, review: { $ref: 'tasks.reviewers.output' } } }, { id: 'publish', uses: 'review.publish', with: { report: { $ref: 'tasks.verify.output' } } }], concurrency: { mode: 'replace', group: 'target' }, limits: { maxAttempts: 1, timeoutMs: 30_000, maxTokens: 50_000, maxCostUsd: null, maxDurationMs: 60_000 } },
        policy: { enabled: true, capabilities: ['repository:read', 'agent:invoke', 'github:comment', 'github:review'], maxConcurrency: 1 },
        configuration: { source: 'test', sha: baseSha, digest: 'v1' },
        requestId: 'r1',
      })
      expect(started._tag).toBe('Ok')
      if (started._tag !== 'Ok')
        return
      await runner.drain()
      const finished = runner.inspect(started.value.id)!
      expect(finished.state._tag).toBe('Succeeded')
      expect(promptsSeen).toBe(2)
      const report = parseReviewReport(finished.tasks.find(t => t.id === 'verify')?.output)
      expect(report._tag).toBe('Ok')
      if (report._tag === 'Ok') {
        expect(report.value.mergeRisk).toEqual({ _tag: 'Reviewable', reason: 'Changes parser fallback path.' })
        expect(report.value.premise).toEqual({ verdict: 'sound', reason: 'Fix keeps intended API.' })
      }
      const overviewPub = publishedEffects.find((e): e is { _tag: 'Comment', body: string } => (e as { _tag?: string })._tag === 'Comment')
      expect(overviewPub?.body).toBe(
        `### Adversarial review\n\n1 finding to address.\n\nCommit \`${headSha.slice(0, 12)}\`. Compared with the base branch.\n\nFor a full review, mention Octorun in a comment followed by \`review full\`. Reply to a review comment to ask about that finding.`,
      )
      const reviewPub = publishedEffects.find((e): e is { _tag: 'Review', comments: Array<{ body: string }> } => (e as { _tag?: string })._tag === 'Review')
      expect(reviewPub?.comments[0]?.body).toBe(
        '**Guard null input** (high, 92% confidence)\n\nPassing null throws TypeError.\n\nEvidence: return input.trim()\n\n```suggestion\nreturn input?.trim() ?? ""\n```',
      )
    }
    finally {
      store.close()
    }
  })
})
