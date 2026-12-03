import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { runGitHubAction } from '../src/action.ts'
import { formatBenchMarkdown, loadBenchSuite, runBenchSuite } from '../src/bench.ts'
import { buildGitHubAppManifest, startManifestSetupServer } from '../src/manifest-init.ts'
import { conflictResolutionPreset, createRepairTaskTypes, scopedRepairPreset } from '../src/repair.ts'
import { createRunner } from '../src/runner.ts'
import { openStore } from '../src/store.ts'
import { ok } from '../src/types.ts'

const execute = promisify(execFile)
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('onboarding manifest, GitHub Action, bench suite, and Repair/Conflict presets', () => {
  it('generates least-privilege App manifests and completes the loopback manifest conversion flow', async () => {
    const readOnly = buildGitHubAppManifest({ name: 'octorun', url: 'https://example.test', callbackUrl: 'http://127.0.0.1:4000/callback' })
    expect((readOnly.default_permissions as Record<string, string>).contents).toBe('read')
    const withWrite = buildGitHubAppManifest({ name: 'octorun', url: 'https://example.test', callbackUrl: 'http://127.0.0.1:4000/callback', enableWrite: true })
    expect((withWrite.default_permissions as Record<string, string>).contents).toBe('write')

    const server = await startManifestSetupServer({
      appName: 'my-reviewer',
      fetch: async () => new Response(JSON.stringify({
        id: 4242,
        slug: 'my-reviewer',
        name: 'my-reviewer',
        pem: '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
        webhook_secret: 'secret-1234567890',
        html_url: 'https://github.com/apps/my-reviewer',
      }), { status: 201 }),
    })
    try {
      const formRes = await fetch(server.url)
      expect(formRes.status).toBe(200)
      expect(await formRes.text()).toContain('https://github.com/settings/apps/new')

      const cbRes = await fetch(`${server.url}/callback?code=validcode12345`)
      expect(cbRes.status).toBe(200)
      const app = await server.waitForApp
      expect(app._tag).toBe('Ok')
      if (app._tag === 'Ok')
        expect(app.value).toMatchObject({ appId: 4242, slug: 'my-reviewer' })
    }
    finally {
      await server.close()
    }
  })

  it('runs the starter golden PR benchmark suite and scores precision, recall, and cost', async () => {
    const cases = await loadBenchSuite(join(rootDir, 'examples', 'bench'))
    expect(cases._tag).toBe('Ok')
    if (cases._tag !== 'Ok')
      return
    expect(cases.value.length).toBeGreaterThanOrEqual(3)

    const summary = await runBenchSuite({
      cases: cases.value,
      model: 'mock-model',
      modelSpec: { cost: { input: 2, output: 10 } },
      provider: {
        id: 'mock-bench',
        async generate(request) {
          const sys = request.messages[0]!.content
          const user = request.messages[1]!.content
          if (sys.includes('Independently challenge')) {
            const parsed = JSON.parse(user) as { findings: Array<{ id: string }> }
            return ok({ text: JSON.stringify({ accepted: parsed.findings.map(f => f.id) }), usage: { inputTokens: 100, outputTokens: 20, costUsd: null } })
          }
          if (user.includes('src/auth/guard.ts')) {
            return ok({
              text: JSON.stringify({
                premise: { verdict: 'sound', reason: 'Intent is valid.' },
                mergeRisk: { verdict: 'sensitive', reason: 'Auth guard.' },
                findings: [{ path: 'src/auth/guard.ts', side: 'RIGHT', line: 2, title: 'Prefix auth bypass', body: 'startsWith(/public) allows /public-admin prefix bypass.', evidence: 'if (pathname.startsWith(\'/public\'))', severity: 'high', confidence: 95 }],
              }),
              usage: { inputTokens: 200, outputTokens: 50, costUsd: null },
            })
          }
          if (user.includes('src/stream-decoder.ts')) {
            return ok({
              text: JSON.stringify({
                premise: { verdict: 'sound', reason: 'Streaming decode is valid.' },
                mergeRisk: { verdict: 'reviewable', reason: 'Decoder change.' },
                findings: [{ path: 'src/stream-decoder.ts', side: 'RIGHT', line: 4, title: 'UTF-8 chunk boundary corruption', body: 'Decoding chunks independently corrupts split multi-byte UTF-8 characters.', evidence: 'result += Buffer.from(chunk).toString(\'utf8\')', severity: 'high', confidence: 93 }],
              }),
              usage: { inputTokens: 200, outputTokens: 50, costUsd: null },
            })
          }
          return ok({
            text: JSON.stringify({ premise: { verdict: 'sound', reason: 'Clean refactor.' }, mergeRisk: { verdict: 'contained', reason: 'Local helper.' }, findings: [] }),
            usage: { inputTokens: 150, outputTokens: 30, costUsd: null },
          })
        },
      },
    })
    expect(summary.precision).toBe(1)
    expect(summary.recall).toBe(1)
    expect(summary.f1).toBe(1)
    expect(summary.premiseAccuracy).toBe(1)
    expect(summary.mergeRiskAccuracy).toBe(1)
    expect(formatBenchMarkdown(summary)).toContain('Precision: 100.0%')
  })

  it('runs stateless GitHub Action mode in dry-run with GITHUB_TOKEN', async () => {
    const headSha = 'c'.repeat(40)
    const baseSha = 'd'.repeat(40)
    const repo = { id: 50, full_name: 'acme/ci-repo', default_branch: 'main', private: false, archived: false }
    const actor = { id: 12, login: 'dev', type: 'User' }
    const result = await runGitHubAction({
      repository: 'acme/ci-repo',
      pullRequestNumber: 9,
      token: 'ghs_test_token',
      postToGitHub: false,
      failOnActionable: true,
      fetch: async (url) => {
        const path = new URL(String(url)).pathname
        if (path === '/repos/acme/ci-repo')
          return new Response(JSON.stringify(repo), { status: 200 })
        if (path === '/repos/acme/ci-repo/commits/main')
          return new Response(JSON.stringify({ sha: baseSha }), { status: 200 })
        if (path === '/repos/acme/ci-repo/pulls/9')
          return new Response(JSON.stringify({ number: 9, title: 'Clean PR', body: '', state: 'open', draft: false, changed_files: 1, updated_at: '2026-12-04T00:00:00Z', user: actor, labels: [], head: { sha: headSha, repo }, base: { sha: baseSha, repo } }), { status: 200 })
        if (path === '/repos/acme/ci-repo/pulls/9/files')
          return new Response(JSON.stringify([{ filename: 'src/ok.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n export const a = 1\n+export const b = 2\n' }]), { status: 200 })
        return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 })
      },
      provider: {
        id: 'mock-action',
        async generate() {
          return ok({ text: JSON.stringify({ findings: [] }), usage: { inputTokens: 20, outputTokens: 10, costUsd: 0 } })
        },
      },
    })
    expect(result._tag).toBe('Ok')
    if (result._tag === 'Ok') {
      expect(result.value.report.outcome).toBe('clean')
      expect(result.value.shouldFail).toBe(false)
      expect(result.value.published).toBe(false)
    }
  })

  it('runs scoped repair with regression test and fenced push, and resolves real git merge conflicts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'octorun-repair-repo-'))
    dirs.push(dir)
    await execute('git', ['init', '-b', 'main'], { cwd: dir })
    await execute('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
    await execute('git', ['config', 'user.name', 'Test'], { cwd: dir })
    await mkdir(join(dir, 'src'), { recursive: true })
    await mkdir(join(dir, 'test'), { recursive: true })
    await writeFile(join(dir, 'src/val.ts'), 'export const value = 1\n', 'utf8')
    await writeFile(join(dir, 'test/val.test.ts'), 'export const tested = 1\n', 'utf8')
    await execute('git', ['add', '-A'], { cwd: dir })
    await execute('git', ['commit', '-m', 'base'], { cwd: dir })
    const baseSha = (await execute('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()

    // Create a feature commit and a diverging main commit for conflict test.
    await execute('git', ['checkout', '-b', 'feat/x'], { cwd: dir })
    await writeFile(join(dir, 'src/val.ts'), 'export const value = 2\n', 'utf8')
    await execute('git', ['commit', '-am', 'feat change'], { cwd: dir })
    const headSha = (await execute('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()

    await execute('git', ['checkout', 'main'], { cwd: dir })
    await writeFile(join(dir, 'src/val.ts'), 'export const value = 3\n', 'utf8')
    await execute('git', ['commit', '-am', 'main change'], { cwd: dir })
    const mainHeadSha = (await execute('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()

    const pushedShas: string[] = []
    const store = openStore({ path: ':memory:' })
    try {
      const repairTypes = createRepairTaskTypes({
        provider: {
          id: 'mock-repair',
          async generate(request) {
            if (request.messages[1]!.content.includes('Resolve Git merge conflicts')) {
              const body = request.messages[1]!.content
              const match = /"src\/val\.ts":"([^"]+)"/.exec(body)
              const conflictText = JSON.parse(`"${match![1]}"`) as string
              return ok({
                text: JSON.stringify({
                  commitMessage: 'chore: resolve conflict',
                  regressionTestPath: 'src/val.ts',
                  edits: [{ path: 'src/val.ts', search: conflictText, replace: 'export const value = 4\n' }],
                }),
                usage: { inputTokens: 30, outputTokens: 20, costUsd: 0 },
              })
            }
            return ok({
              text: JSON.stringify({
                commitMessage: 'fix(val): return expected value',
                regressionTestPath: 'test/val.test.ts',
                edits: [
                  { path: 'src/val.ts', search: 'export const value = 2', replace: 'export const value = 42' },
                  { path: 'test/val.test.ts', search: 'export const tested = 1', replace: 'export const tested = 42' },
                ],
              }),
              usage: { inputTokens: 30, outputTokens: 20, costUsd: 0 },
            })
          },
        },
        resolveCheckout: () => ({ checkout: dir, maxRepairRounds: 3, checkCommand: [process.execPath, '-e', 'process.exit(0)'] }),
        pushFencedCommit: async ({ commitSha, workspace }) => {
          const content = await readFile(join(workspace, 'src/val.ts'), 'utf8')
          expect(content).not.toContain('<<<<<<<')
          pushedShas.push(commitSha)
          return ok({ pushedSha: commitSha })
        },
      })
      const runner = createRunner({
        store,
        taskTypes: repairTypes,
        publisher: { authorize: async () => ok(undefined), reconcile: async () => ok(null), publish: async () => ok({ id: '1', url: null, data: {} }) },
      })

      // 1. Scoped repair succeeds and pushes fenced commit.
      const repairRun = runner.start({
        event: { id: 'rep1', source: 'manual', name: 'octorun.command', action: 'command', repository: { id: 1, fullName: 'acme/app', installationId: 1 }, actor: null, target: { _tag: 'PullRequest', number: 1, headSha, baseSha }, occurredAt: new Date().toISOString(), receivedAt: new Date().toISOString(), semanticKey: 'rep1', data: { findingId: 'f1', findingSummary: 'Value should be 42', branch: 'feat/x' } },
        workflow: scopedRepairPreset(),
        policy: { enabled: true, capabilities: ['repository:read', 'repository:write', 'process:execute', 'agent:invoke', 'github:comment'], maxConcurrency: 1 },
        configuration: { source: 'test', sha: baseSha, digest: 'v1' },
        requestId: 'rep-1',
      })
      expect(repairRun._tag).toBe('Ok')
      await runner.drain()
      expect(runner.inspect(repairRun._tag === 'Ok' ? repairRun.value.id : '')?.state._tag).toBe('Succeeded')

      // 2. Conflict resolution resolves real Git conflict markers and pushes fenced commit.
      const conflictRun = runner.start({
        event: { id: 'conf1', source: 'manual', name: 'octorun.command', action: 'command', repository: { id: 1, fullName: 'acme/app', installationId: 1 }, actor: null, target: { _tag: 'PullRequest', number: 1, headSha, baseSha: mainHeadSha }, occurredAt: new Date().toISOString(), receivedAt: new Date().toISOString(), semanticKey: 'conf1', data: { branch: 'feat/x', baseBranch: 'main' } },
        workflow: conflictResolutionPreset(),
        policy: { enabled: true, capabilities: ['repository:read', 'repository:write', 'process:execute', 'agent:invoke', 'github:comment'], maxConcurrency: 1 },
        configuration: { source: 'test', sha: mainHeadSha, digest: 'v1' },
        requestId: 'conf-1',
      })
      expect(conflictRun._tag).toBe('Ok')
      await runner.drain()
      expect(runner.inspect(conflictRun._tag === 'Ok' ? conflictRun.value.id : '')?.state._tag).toBe('Succeeded')
      expect(pushedShas).toHaveLength(2)
    }
    finally {
      store.close()
    }
  })
})
