import type { StateIssueContext } from '../src/action.ts'
import type { AutomationProcessRequest, AutomationProcessRunner } from '../src/automation.ts'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  evaluateBuiltInRoutineGate,
  MAX_AUTOMATION_GH_OUTPUT_BYTES,
  parseAutomationReturn,
  runAutomationScript,
  sanitizeAutomationEnv,
  validateReadOnlyGhArgs,
} from '../src/automation.ts'
import { MAX_PROMPT_CHARS } from '../src/protocol.ts'

const tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

const sampleStateIssue: StateIssueContext = {
  stateKey: 'ci-watch',
  number: 42,
  title: 'CI watch tracker',
  state: 'open',
  url: 'https://github.com/acme/repo/issues/42',
  updatedAt: '2026-12-06T00:00:00Z',
  labels: ['pulld'],
  body: 'Tracking recent CI failures.',
  comments: [],
}

describe('parseAutomationReturn', () => {
  it('treats null, undefined, false, and empty strings as zero-token Skip', () => {
    for (const raw of [null, undefined, false, '', '   \n\t  ']) {
      const parsed = parseAutomationReturn(raw)
      expect(parsed).toEqual({ _tag: 'Ok', value: { _tag: 'Skip' } })
    }
  })

  it('converts a non-empty string into InvokeAgent and redacts secrets', () => {
    const parsed = parseAutomationReturn('  Investigate token ghp_1234567890abcdef123456 in logs  ')
    expect(parsed).toEqual({
      _tag: 'Ok',
      value: {
        _tag: 'InvokeAgent',
        prompt: 'Investigate token ghp_*** in logs',
      },
    })
  })

  it('parses Skip and CloseStateIssue objects and redacts secret fields', () => {
    const skip = parseAutomationReturn({
      skip: true,
      reason: 'All clear with key sk-ant-api03-secretvalue12345',
    })
    expect(skip).toEqual({
      _tag: 'Ok',
      value: {
        _tag: 'Skip',
        reason: 'All clear with key sk-ant-***',
      },
    })

    const close = parseAutomationReturn({
      closeStateIssue: true,
      reason: 'Green again',
      title: 'CI green',
      body: 'Cleared bearer Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345',
    })
    expect(close).toEqual({
      _tag: 'Ok',
      value: {
        _tag: 'CloseStateIssue',
        reason: 'Green again',
        title: 'CI green',
        body: 'Cleared bearer Bearer ***',
      },
    })
  })

  it('parses full InvokeAgent decision objects and redacts nested context secrets', () => {
    const parsed = parseAutomationReturn({
      prompt: 'Fix CI failure for ghp_abcdef1234567890abcd',
      context: {
        runId: 99,
        logs: ['ok', 'leaked sk-ant-secretvalue123456'],
        nested: { header: 'Bearer abcdefghijklmnop123456' },
      },
      allowedOutputs: ['propose_patch', 'upsert_issue', 'propose_patch'],
      priority: 25,
      agent: 'claude',
      model: 'claude-sonnet-4-6',
      verify: 'pnpm test:run',
    })

    expect(parsed).toEqual({
      _tag: 'Ok',
      value: {
        _tag: 'InvokeAgent',
        prompt: 'Fix CI failure for ghp_***',
        context: {
          runId: 99,
          logs: ['ok', 'leaked sk-ant-***'],
          nested: { header: 'Bearer ***' },
        },
        allowedOutputs: ['propose_patch', 'upsert_issue'],
        priority: 25,
        agent: 'claude',
        model: 'claude-sonnet-4-6',
        verify: 'pnpm test:run',
      },
    })
  })

  it('rejects invalid shapes, bounds, and unsupported options', () => {
    const invalidInputs: unknown[] = [
      true,
      123,
      ['not', 'an', 'object'],
      {},
      { foo: 'bar' },
      { skip: false },
      { skip: true, prompt: 'conflict' },
      { closeStateIssue: true, prompt: 'conflict' },
      { prompt: '   ' },
      { prompt: 'x'.repeat(MAX_PROMPT_CHARS + 1) },
      { prompt: 'ok', allowedOutputs: [] },
      { prompt: 'ok', allowedOutputs: ['delete_repo'] },
      { prompt: 'ok', priority: 1001 },
      { prompt: 'ok', priority: -1001 },
      { prompt: 'ok', priority: 1.5 },
      { prompt: 'ok', agent: 'unknown-agent' },
      { prompt: 'ok', context: ['not', 'plain', 'object'] },
      { prompt: 'ok', context: { bad: Number.NaN } },
      { prompt: 'ok', context: { fn: () => {} } },
    ]

    for (const invalid of invalidInputs) {
      const parsed = parseAutomationReturn(invalid)
      expect(parsed._tag).toBe('Err')
      if (parsed._tag === 'Err')
        expect(parsed.error._tag).toBe('Configuration')
    }
  })
})

describe('sanitizeAutomationEnv and validateReadOnlyGhArgs', () => {
  it('strips secret environment variables while retaining non-secret vars', () => {
    const sanitized = sanitizeAutomationEnv({
      PATH: '/usr/bin',
      HOME: '/home/runner',
      GITHUB_TOKEN: 'ghp_1234567890abcdef123456',
      GH_TOKEN: 'ghp_1234567890abcdef123456',
      ANTHROPIC_API_KEY: 'sk-ant-secret12345678',
      AWS_SECRET_ACCESS_KEY: 'secret',
      DB_PASSWORD: 'pw',
      NPM_AUTH_HEADER: 'auth',
      GOOGLE_CREDENTIAL_PATH: '/creds',
      SAFE_FLAG: 'yes',
    })

    expect(sanitized).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/runner',
      SAFE_FLAG: 'yes',
    })
  })

  it('allows read-only gh commands and blocks mutating, graphql, or unrecognized gh api flags', () => {
    expect(validateReadOnlyGhArgs(['run', 'list', '--status', 'failure'])._tag).toBe('Ok')
    expect(validateReadOnlyGhArgs(['run', 'view', '123', '--log-failed'])._tag).toBe('Ok')
    expect(validateReadOnlyGhArgs(['pr', 'list', '--state', 'open'])._tag).toBe('Ok')
    expect(validateReadOnlyGhArgs(['api', 'repos/acme/repo/actions/runs'])._tag).toBe('Ok')
    expect(validateReadOnlyGhArgs(['api', '-X', 'GET', 'repos/acme/repo'])._tag).toBe('Ok')
    expect(validateReadOnlyGhArgs(['api', '--method=get', '-H', 'Accept: application/vnd.github+json', '-q', '.name', '-i', '-s', '--paginate', '--slurp', '--cache', '5m', '--preview', 'corsair', '--hostname', 'github.com', 'repos/acme/repo'])._tag).toBe('Ok')
    expect(validateReadOnlyGhArgs(['api', '-isq', '.name', '--template={{.}}', 'repos/acme/repo'])._tag).toBe('Ok')

    expect(validateReadOnlyGhArgs(['auth', 'token'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['pr', 'create', '--title', 'hi'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['issue', 'close', '1'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '-X', 'POST', 'repos/acme/repo/issues'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '--method=DELETE', 'repos/acme/repo/issues/1'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '-f', 'title=hi', 'repos/acme/repo/issues'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '--input=body.json', 'repos/acme/repo/issues'])._tag).toBe('Err')

    // Regression: pflag attached/clustered mutating flags, unrecognized flags, and GraphQL endpoints
    expect(validateReadOnlyGhArgs(['api', '-XPOST', 'repos/acme/repo/issues'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '-ftitle=x', 'repos/acme/repo/issues'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '-Fbody=x', 'repos/acme/repo/issues'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '-iX', 'POST', 'repos/acme/repo/issues'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '-sfquery=mutation', 'repos/acme/repo/issues'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '--unknown-flag', 'repos/acme/repo'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', 'graphql'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '/graphql?operationName=x'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', 'https://api.github.com/graphql'])._tag).toBe('Err')
    expect(validateReadOnlyGhArgs(['api', '--', 'graphql'])._tag).toBe('Err')
  })
})

describe('runAutomationScript', () => {
  it('runs a TypeScript automation returning null as Skip', async () => {
    const workspaceDir = await createTempDir('pulld-auto-ts-')
    await mkdir(join(workspaceDir, 'automations'), { recursive: true })
    await writeFile(
      join(workspaceDir, 'automations', 'skip.ts'),
      `export default async function (ctx: { repository: string, log: (m: string) => void }): Promise<null> {
  ctx.log('checked ' + ctx.repository)
  return null
}
`,
      'utf8',
    )

    const logs: string[] = []
    const result = await runAutomationScript({
      scriptPath: 'automations/skip.ts',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
      log: msg => logs.push(msg),
    })

    expect(result).toEqual({ _tag: 'Ok', value: { _tag: 'Skip' } })
    expect(logs).toEqual(['checked acme/repo'])
  })

  it('runs an .mjs automation exporting run() and returns InvokeAgent with context', async () => {
    const workspaceDir = await createTempDir('pulld-auto-mjs-')
    await writeFile(
      join(workspaceDir, 'check.mjs'),
      `export async function run(ctx) {
  return {
    prompt: 'Fix broken build for ' + ctx.repository + ' at ' + ctx.headSha,
    context: { stateKey: ctx.stateKey ?? null, hasState: ctx.stateIssue !== null },
    allowedOutputs: ['propose_patch', 'upsert_issue'],
    priority: 15,
  }
}
`,
      'utf8',
    )

    const result = await runAutomationScript({
      scriptPath: 'check.mjs',
      workspaceDir,
      repository: 'acme/widget',
      headSha: 'deadbeef',
      stateKey: 'ci-watch',
      stateIssue: sampleStateIssue,
    })

    expect(result).toEqual({
      _tag: 'Ok',
      value: {
        _tag: 'InvokeAgent',
        prompt: 'Fix broken build for acme/widget at deadbeef',
        context: { stateKey: 'ci-watch', hasState: true },
        allowedOutputs: ['propose_patch', 'upsert_issue'],
        priority: 15,
      },
    })
  })

  it('rejects path traversal, absolute paths, unsupported extensions, and symlink escapes', async () => {
    const workspaceDir = await createTempDir('pulld-auto-safe-')
    const outsideDir = await createTempDir('pulld-auto-outside-')
    const outsideScript = join(outsideDir, 'evil.ts')
    await writeFile(outsideScript, 'export default () => "pwned"\n', 'utf8')
    await symlink(outsideScript, join(workspaceDir, 'escape.ts'))
    await writeFile(join(workspaceDir, 'notes.md'), '# hello\n', 'utf8')

    const traversal = await runAutomationScript({
      scriptPath: '../evil.ts',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
    })
    expect(traversal._tag).toBe('Err')
    if (traversal._tag === 'Err')
      expect(traversal.error._tag).toBe('Authorization')

    const absolute = await runAutomationScript({
      scriptPath: outsideScript,
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
    })
    expect(absolute._tag).toBe('Err')
    if (absolute._tag === 'Err')
      expect(absolute.error._tag).toBe('Authorization')

    const escapedSymlink = await runAutomationScript({
      scriptPath: 'escape.ts',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
    })
    expect(escapedSymlink._tag).toBe('Err')
    if (escapedSymlink._tag === 'Err')
      expect(escapedSymlink.error._tag).toBe('Authorization')

    const badExt = await runAutomationScript({
      scriptPath: 'notes.md',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
    })
    expect(badExt._tag).toBe('Err')
    if (badExt._tag === 'Err')
      expect(badExt.error._tag).toBe('Configuration')
  })

  it('strips GITHUB_TOKEN and ANTHROPIC_API_KEY in ctx.exec', async () => {
    const workspaceDir = await createTempDir('pulld-auto-exec-')
    await writeFile(
      join(workspaceDir, 'inspect-env.mjs'),
      `export default async function (ctx) {
  const res = await ctx.exec(process.execPath, [
    '-e',
    'console.log(JSON.stringify({ gh: process.env.GITHUB_TOKEN ?? null, ant: process.env.ANTHROPIC_API_KEY ?? null, safe: process.env.PULLD_TEST_SAFE ?? null }))',
  ])
  return {
    prompt: 'Env inspected',
    context: { exitCode: res.exitCode, env: JSON.parse(res.stdout) },
  }
}
`,
      'utf8',
    )

    const result = await runAutomationScript({
      scriptPath: 'inspect-env.mjs',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
      env: {
        PATH: process.env.PATH,
        GITHUB_TOKEN: 'ghp_1234567890abcdef123456',
        ANTHROPIC_API_KEY: 'sk-ant-secretvalue123456',
        PULLD_TEST_SAFE: 'visible',
      },
    })

    expect(result).toEqual({
      _tag: 'Ok',
      value: {
        _tag: 'InvokeAgent',
        prompt: 'Env inspected',
        context: {
          exitCode: 0,
          env: {
            gh: null,
            ant: null,
            safe: 'visible',
          },
        },
      },
    })
  })

  it('runs gh.json and gh.text with GH_TOKEN only, caps output, and scrubs secrets', async () => {
    const workspaceDir = await createTempDir('pulld-auto-gh-')
    await writeFile(
      join(workspaceDir, 'check-gh.mjs'),
      `export default async function (ctx) {
  const runs = await ctx.gh.json(['run', 'list', '--status', 'failure'])
  const logText = await ctx.gh.text(['run', 'view', '101', '--log-failed'])
  return {
    prompt: 'Check failed run',
    context: { runs, logText },
  }
}
`,
      'utf8',
    )

    const calls: AutomationProcessRequest[] = []
    const mockSpawn: AutomationProcessRunner = async (request) => {
      calls.push(request)
      if (request.args[0] === 'run' && request.args[1] === 'list') {
        return {
          exitCode: 0,
          stdout: JSON.stringify([{ databaseId: 101, note: 'token ghp_1234567890abcdef123456' }]),
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      }
      return {
        exitCode: 0,
        stdout: `Error with sk-ant-api03-supersecret12345\n${'a'.repeat(MAX_AUTOMATION_GH_OUTPUT_BYTES + 200)}`,
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
      }
    }

    const result = await runAutomationScript({
      scriptPath: 'check-gh.mjs',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
      env: {
        PATH: '/usr/bin',
        GITHUB_TOKEN: 'ghp_9999999999999999999999',
        ANTHROPIC_API_KEY: 'sk-ant-should-be-stripped-1234',
      },
      spawnProcess: mockSpawn,
    })

    expect(calls).toHaveLength(2)
    expect(calls[0]!.command).toBe('gh')
    expect(calls[0]!.env.GH_TOKEN).toBe('ghp_9999999999999999999999')
    expect(calls[0]!.env.GH_REPO).toBe('acme/repo')
    expect(calls[0]!.env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(calls[0]!.env.GITHUB_TOKEN).toBeUndefined()

    expect(result._tag).toBe('Ok')
    if (result._tag === 'Ok' && result.value._tag === 'InvokeAgent') {
      expect(result.value.context?.runs).toEqual([{ databaseId: 101, note: 'token ghp_***' }])
      const logText = result.value.context?.logText
      expect(typeof logText).toBe('string')
      expect((logText as string).length).toBeLessThanOrEqual(MAX_AUTOMATION_GH_OUTPUT_BYTES)
      expect(logText as string).toContain('Error with sk-ant-***')
      expect(logText as string).not.toContain('supersecret')
    }
  })

  it('enforces timeoutMs guard on hung scripts', async () => {
    const workspaceDir = await createTempDir('pulld-auto-timeout-')
    await writeFile(
      join(workspaceDir, 'slow.mjs'),
      `export default async function () {
  await new Promise(resolve => setTimeout(resolve, 5000))
  return null
}
`,
      'utf8',
    )

    const result = await runAutomationScript({
      scriptPath: 'slow.mjs',
      workspaceDir,
      repository: 'acme/repo',
      headSha: 'abc1234',
      timeoutMs: 80,
    })

    expect(result._tag).toBe('Err')
    if (result._tag === 'Err') {
      expect(result.error._tag).toBe('Transient')
      expect(result.error.message).toContain('timed out')
    }
  })

  it('runs examples/automations/ci-watch.ts across green, closeStateIssue, and failure paths', async () => {
    const repoRoot = resolve(import.meta.dirname, '..')

    const greenRunner: AutomationProcessRunner = async () => ({
      exitCode: 0,
      stdout: '[]',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
    })

    const greenNoTracker = await runAutomationScript({
      scriptPath: 'examples/automations/ci-watch.ts',
      workspaceDir: repoRoot,
      repository: 'acme/repo',
      headSha: 'abc1234',
      githubToken: 'ghp_1234567890abcdef123456',
      stateIssue: null,
      spawnProcess: greenRunner,
    })
    expect(greenNoTracker).toEqual({ _tag: 'Ok', value: { _tag: 'Skip' } })

    const greenWithTracker = await runAutomationScript({
      scriptPath: 'examples/automations/ci-watch.ts',
      workspaceDir: repoRoot,
      repository: 'acme/repo',
      headSha: 'abc1234',
      githubToken: 'ghp_1234567890abcdef123456',
      stateIssue: sampleStateIssue,
      spawnProcess: greenRunner,
    })
    expect(greenWithTracker).toEqual({
      _tag: 'Ok',
      value: {
        _tag: 'CloseStateIssue',
        title: 'CI watch: all checks green',
        body: 'No recent failed workflow runs remain.',
      },
    })

    const failingRunner: AutomationProcessRunner = async (request) => {
      if (request.args[1] === 'list') {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            { databaseId: 777, workflowName: 'CI', headBranch: 'main', url: 'https://github.com/acme/repo/actions/runs/777' },
          ]),
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        }
      }
      return {
        exitCode: 0,
        stdout: 'FAIL test/math.test.ts: expected 4 to be 5',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
      }
    }

    const failedResult = await runAutomationScript({
      scriptPath: 'examples/automations/ci-watch.ts',
      workspaceDir: repoRoot,
      repository: 'acme/repo',
      headSha: 'abc1234',
      githubToken: 'ghp_1234567890abcdef123456',
      stateIssue: null,
      spawnProcess: failingRunner,
    })
    expect(failedResult._tag).toBe('Ok')
    if (failedResult._tag === 'Ok') {
      expect(failedResult.value._tag).toBe('InvokeAgent')
      if (failedResult.value._tag === 'InvokeAgent') {
        expect(failedResult.value.prompt).toContain('CI')
        expect(failedResult.value.allowedOutputs).toEqual(['propose_patch', 'upsert_issue', 'comment'])
        expect(failedResult.value.priority).toBe(10)
        expect(failedResult.value.context?.latestLogTail).toBe('FAIL test/math.test.ts: expected 4 to be 5')
      }
    }
  })
})

describe('evaluateBuiltInRoutineGate', () => {
  it('handles ci-review skip, closeStateIssue, and proceed cases', () => {
    expect(evaluateBuiltInRoutineGate({
      routine: 'ci-review',
      hasOpenStateIssue: false,
      failedRuns: [],
    })).toEqual({
      _tag: 'Skip',
      reason: 'No failed workflow runs.',
    })

    expect(evaluateBuiltInRoutineGate({
      routine: 'ci-review',
      hasOpenStateIssue: true,
      failedRuns: [],
    })).toEqual({
      _tag: 'CloseStateIssue',
      title: 'CI review: all checks green',
      body: 'No recent failed workflow runs remain.',
    })

    expect(evaluateBuiltInRoutineGate({
      routine: 'ci-review',
      hasOpenStateIssue: false,
      failedRuns: [{ databaseId: 1 }],
    })).toBeNull()

    expect(evaluateBuiltInRoutineGate({
      routine: 'ci-review',
      hasOpenStateIssue: false,
    })).toBeNull()
  })

  it('handles stale-prs skip, closeStateIssue, and proceed cases', () => {
    expect(evaluateBuiltInRoutineGate({
      routine: 'stale-prs',
      hasOpenStateIssue: false,
      openPullRequests: [],
    })).toEqual({
      _tag: 'Skip',
      reason: 'No open pull requests.',
    })

    expect(evaluateBuiltInRoutineGate({
      routine: 'stale-prs',
      hasOpenStateIssue: true,
      openPullRequests: [],
    })).toEqual({
      _tag: 'CloseStateIssue',
      title: 'Stale PRs: queue clear',
      body: 'No open pull requests remain.',
    })

    expect(evaluateBuiltInRoutineGate({
      routine: 'stale-prs',
      hasOpenStateIssue: true,
      openPullRequests: [{ number: 12 }],
    })).toBeNull()

    expect(evaluateBuiltInRoutineGate({
      routine: 'stale-prs',
      hasOpenStateIssue: false,
    })).toBeNull()
  })

  it('returns null for other routines', () => {
    expect(evaluateBuiltInRoutineGate({
      routine: 'dependency-updates',
      hasOpenStateIssue: false,
      failedRuns: [],
      openPullRequests: [],
    })).toBeNull()
  })
})
