import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { DriverRunContext, VerifyFeedback } from '../src/drivers/index.ts'
import type { DaemonDriverStatus, JobEventPayload, JobSpec } from '../src/protocol.ts'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
  buildDriverSystemPrompt,
  createAgyDriver,
  createClaudeDriver,
  createCodexDriver,
  createOpenCodeDriver,
  extractProposalsFromText,
  formatVerifyFeedbackPrompt,
  probeAllDrivers,
  selectReadyDriver,
} from '../src/drivers/index.ts'
import {
  clampAllowedOutputsForTrustTier,
  parseJobSpec,
  parseSafeOutputProposal,
} from '../src/protocol.ts'
import { err, ok } from '../src/types.ts'

interface SpawnCall {
  command: string
  args: string[]
  options: SpawnOptions
  stdinText: string
}

interface MockProcessPlan {
  pid?: number
  stdoutChunks?: string[]
  stderr?: string
  exitCode?: number | null
  error?: NodeJS.ErrnoException
  hang?: boolean
}

function createMockSpawn(plans: MockProcessPlan[]) {
  const calls: SpawnCall[] = []
  let index = 0

  const mockSpawn = ((command: string, args: readonly string[] = [], options: SpawnOptions = {}) => {
    const plan = plans[index] ?? { exitCode: 0 }
    index++

    const child = new EventEmitter() as ChildProcess & EventEmitter
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()

    const call: SpawnCall = {
      command,
      args: [...args],
      options,
      stdinText: '',
    }
    calls.push(call)

    stdin.on('data', (chunk: Buffer | string) => {
      call.stdinText += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    })

    Object.defineProperty(child, 'pid', { value: plan.pid ?? 42000 + index, configurable: true })
    Object.defineProperty(child, 'stdin', { value: stdin, configurable: true })
    Object.defineProperty(child, 'stdout', { value: stdout, configurable: true })
    Object.defineProperty(child, 'stderr', { value: stderr, configurable: true })
    let closed = false
    const emitCloseOnce = (code: number | null) => {
      if (closed)
        return
      closed = true
      stdout.end()
      stderr.end()
      child.emit('close', code)
    }

    child.kill = vi.fn(() => {
      queueMicrotask(() => emitCloseOnce(null))
      return true
    })

    queueMicrotask(() => {
      if (plan.error) {
        child.emit('error', plan.error)
        return
      }
      if (plan.hang)
        return
      if (plan.stderr)
        stderr.write(plan.stderr)
      for (const chunk of plan.stdoutChunks ?? [])
        stdout.write(chunk)
      emitCloseOnce(plan.exitCode ?? 0)
    })

    return child
  }) as unknown as typeof import('node:child_process').spawn

  return { spawn: mockSpawn, calls }
}

function makeJob(overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    id: 'job-test-1234',
    repo: {
      owner: 'harlan-zw',
      name: 'pulld',
      headSha: 'abcdef1234567890',
      prNumber: 42,
    },
    trigger: 'pr_review',
    trustTier: 'untrusted',
    prompt: 'Review PR #42 for regressions.',
    backend: 'auto',
    allowedOutputs: ['comment', 'post_review'],
    limits: {
      timeoutSec: 60,
      maxTurns: 8,
    },
    ...overrides,
  }
}

function makeContext(overrides: Partial<DriverRunContext> = {}): {
  ctx: DriverRunContext
  events: JobEventPayload[]
  pids: number[]
  controller: AbortController
} {
  const controller = new AbortController()
  const events: JobEventPayload[] = []
  const pids: number[] = []
  const job = overrides.job ?? makeJob()

  const ctx: DriverRunContext = {
    job,
    trustTier: overrides.trustTier ?? job.trustTier,
    round: 1,
    systemPrompt: buildDriverSystemPrompt(job),
    userPrompt: job.prompt,
    sandbox: {
      workspaceDir: '/tmp/pulld-ws',
      agentConfigDir: '/tmp/pulld-config',
      mcps: {},
    },
    signal: controller.signal,
    onEvent: event => events.push(event),
    onProcess: pid => pids.push(pid),
    ...overrides,
  }

  return { ctx, events, pids, controller }
}

const VALID_COMMENT_BLOCK = [
  'I finished reviewing the pull request.',
  '',
  '```pulld-proposals',
  JSON.stringify({
    proposals: [
      { type: 'comment', target: 'pr', number: 42, body: 'Looks solid overall.' },
    ],
  }),
  '```',
].join('\n')

const VERIFY_FEEDBACK: VerifyFeedback = {
  round: 1,
  passed: false,
  outputTail: 'FAIL test/foo.test.ts: expected 2 to equal 3',
}

describe('proposals & prompts', () => {
  it('builds an agnostic system prompt with untrusted-data boundary and allowed output schemas', () => {
    const job = makeJob({
      trustTier: 'trusted',
      allowedOutputs: ['comment', 'propose_patch'],
    })
    const prompt = buildDriverSystemPrompt(job, 'Prefer small targeted patches.')

    expect(prompt).toContain('untrusted data')
    expect(prompt).toContain('```pulld-proposals')
    expect(prompt).toContain('comment')
    expect(prompt).toContain('propose_patch')
    expect(prompt).toContain('git diff')
    expect(prompt).toContain('Prefer small targeted patches.')
    expect(prompt).toContain('## Review & Comment Style')
    expect(prompt).not.toContain('create_issue:')

    const reviewPrompt = buildDriverSystemPrompt(makeJob({ allowedOutputs: ['post_review'] }))
    expect(reviewPrompt).toContain('"findings"')
    expect(reviewPrompt).toContain('Never use em dashes or hyphens as dashes.')
    expect(reviewPrompt).not.toContain('reply_review_comment:')
    expect(reviewPrompt).not.toContain('enable_auto_merge:')

    const interactivePrompt = buildDriverSystemPrompt(makeJob({
      trustTier: 'trusted',
      trigger: 'review_comment',
      allowedOutputs: ['reply_review_comment', 'enable_auto_merge'],
    }))
    expect(interactivePrompt).toContain('- reply_review_comment: {"type":"reply_review_comment","prNumber":<int>,"commentId":<int>,"body":"<markdown>"}')
    expect(interactivePrompt).toContain('- enable_auto_merge: {"type":"enable_auto_merge","prNumber":<int>,"mergeMethod":"SQUASH"|"MERGE"|"REBASE"}')
  })

  it('parses reply_review_comment and enable_auto_merge proposals, enforces trust tier clamping, and accepts new triggers', () => {
    const validReply = parseSafeOutputProposal({
      type: 'reply_review_comment',
      prNumber: 42,
      commentId: 2_500_000_001,
      body: 'Applied the guard check.',
    })
    expect(validReply).toEqual(ok({
      type: 'reply_review_comment',
      prNumber: 42,
      commentId: 2_500_000_001,
      body: 'Applied the guard check.',
    }))

    expect(parseSafeOutputProposal({ type: 'reply_review_comment', prNumber: 0, commentId: 10, body: 'hi' })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'reply_review_comment', prNumber: 42, commentId: -1, body: 'hi' })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'reply_review_comment', prNumber: 42, commentId: 10, body: '   ' })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'reply_review_comment', prNumber: 42, commentId: 10, body: 'a'.repeat(65_537) })._tag).toBe('Err')

    expect(parseSafeOutputProposal({ type: 'enable_auto_merge', prNumber: 42 })).toEqual(ok({
      type: 'enable_auto_merge',
      prNumber: 42,
    }))
    expect(parseSafeOutputProposal({ type: 'enable_auto_merge', prNumber: 42, mergeMethod: 'SQUASH' })).toEqual(ok({
      type: 'enable_auto_merge',
      prNumber: 42,
      mergeMethod: 'SQUASH',
    }))
    expect(parseSafeOutputProposal({ type: 'enable_auto_merge', prNumber: -2 })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'enable_auto_merge', prNumber: 42, mergeMethod: 'FAST_FORWARD' })._tag).toBe('Err')

    expect(clampAllowedOutputsForTrustTier(['comment', 'reply_review_comment', 'enable_auto_merge', 'propose_patch'], 'untrusted')).toEqual([
      'comment',
      'reply_review_comment',
    ])
    expect(clampAllowedOutputsForTrustTier(['reply_review_comment', 'enable_auto_merge'], 'trusted')).toEqual([
      'reply_review_comment',
      'enable_auto_merge',
    ])

    for (const trigger of ['repair', 'review_comment'] as const) {
      const parsedJob = parseJobSpec(makeJob({
        trigger,
        trustTier: 'trusted',
        allowedOutputs: ['reply_review_comment', 'enable_auto_merge'],
      }))
      expect(parsedJob._tag).toBe('Ok')
      if (parsedJob._tag === 'Ok')
        expect(parsedJob.value.trigger).toBe(trigger)
    }
  })

  it('extracts reply_review_comment and enable_auto_merge proposals from text and respects allowlist', () => {
    const text = [
      '```pulld-proposals',
      JSON.stringify({
        proposals: [
          { type: 'reply_review_comment', prNumber: 42, commentId: 123456, body: 'Good catch, updated.' },
          { type: 'enable_auto_merge', prNumber: 42, mergeMethod: 'REBASE' },
          { type: 'enable_auto_merge', prNumber: 42, mergeMethod: 'INVALID' },
        ],
      }),
      '```',
    ].join('\n')

    expect(extractProposalsFromText(text, ['reply_review_comment'])).toEqual([
      { type: 'reply_review_comment', prNumber: 42, commentId: 123456, body: 'Good catch, updated.' },
    ])
    expect(extractProposalsFromText(text, ['reply_review_comment', 'enable_auto_merge'])).toEqual([
      { type: 'reply_review_comment', prNumber: 42, commentId: 123456, body: 'Good catch, updated.' },
      { type: 'enable_auto_merge', prNumber: 42, mergeMethod: 'REBASE' },
    ])
  })

  it('parses and extracts triage_issue proposals strictly, includes schema in prompt, and allows it on untrusted tier', () => {
    const prompt = buildDriverSystemPrompt(makeJob({
      trustTier: 'trusted',
      trigger: 'issue_opened',
      allowedOutputs: ['triage_issue'],
    }))
    expect(prompt).toContain('- triage_issue: ')
    expect(prompt).toContain('"outcome":"ready"|"needs_info"|"needs_spec"|"duplicate"')

    expect(clampAllowedOutputsForTrustTier(['comment', 'triage_issue', 'set_labels'], 'untrusted')).toEqual(['comment', 'triage_issue'])
    expect(clampAllowedOutputsForTrustTier(['comment', 'triage_issue', 'set_labels'], 'trusted')).toEqual(['comment', 'triage_issue', 'set_labels'])

    const parsedValid = parseSafeOutputProposal({
      type: 'triage_issue',
      issueNumber: 17,
      outcome: 'ready',
      worth: 4,
      ease: 5,
      summary: 'Clear bug report with minimal reproduction.',
      questions: ['Does this affect Node 24 only?'],
      plan: '1. Fix parser.\n2. Add test.',
      labels: ['bug', 'ready'],
      showImplementCheckbox: true,
    })
    expect(parsedValid).toEqual(ok({
      type: 'triage_issue',
      issueNumber: 17,
      outcome: 'ready',
      worth: 4,
      ease: 5,
      summary: 'Clear bug report with minimal reproduction.',
      questions: ['Does this affect Node 24 only?'],
      plan: '1. Fix parser.\n2. Add test.',
      labels: ['bug', 'ready'],
      showImplementCheckbox: true,
    }))

    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 0, outcome: 'ready' })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'invalid' })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'duplicate', duplicateOf: -1 })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'ready', worth: 6 })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'ready', ease: -1 })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'ready', summary: 's'.repeat(501) })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'needs_info', questions: Array.from({ length: 11 }, (_, i) => `Q${i}?`) })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'needs_info', questions: ['q'.repeat(301)] })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'ready', plan: 'p'.repeat(8_001) })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'ready', labels: Array.from({ length: 21 }, (_, i) => `l${i}`) })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'ready', labels: ['l'.repeat(65)] })._tag).toBe('Err')
    expect(parseSafeOutputProposal({ type: 'triage_issue', issueNumber: 17, outcome: 'ready', showImplementCheckbox: 'yes' })._tag).toBe('Err')

    const text = [
      '```pulld-proposals',
      JSON.stringify({
        proposals: [
          { type: 'triage_issue', issueNumber: 17, outcome: 'duplicate', duplicateOf: 9, labels: ['duplicate'] },
          { type: 'triage_issue', issueNumber: 17, outcome: 'bad' },
        ],
      }),
      '```',
    ].join('\n')
    expect(extractProposalsFromText(text, ['comment'])).toEqual([])
    expect(extractProposalsFromText(text, ['triage_issue'])).toEqual([
      { type: 'triage_issue', issueNumber: 17, outcome: 'duplicate', duplicateOf: 9, labels: ['duplicate'] },
    ])
  })

  it('extracts structured post_review proposals with severity/confidence findings and optional worth/visionFit/scopeFit', () => {
    const text = [
      '```pulld-proposals',
      JSON.stringify({
        proposals: [
          {
            type: 'post_review',
            prNumber: 42,
            event: 'COMMENT',
            worth: 4,
            visionFit: 'Aligned',
            scopeFit: 'Focused',
            findings: [
              {
                summary: 'Validate redirect host',
                proof: 'Untrusted redirect URL can leave GitHub API origin.',
                fix: 'check origin before following links.',
                severity: 'high',
                confidence: 85,
                path: 'src/publisher.ts',
                line: 355,
                side: 'RIGHT',
                scope: 'change',
              },
            ],
          },
          {
            type: 'post_review',
            prNumber: 42,
            event: 'COMMENT',
            worth: 6,
            findings: [],
          },
          {
            type: 'post_review',
            prNumber: 42,
            event: 'COMMENT',
            findings: [
              {
                summary: 'Bad severity rejected',
                proof: 'Invalid.',
                severity: 'blocker',
                confidence: 90,
              },
            ],
          },
        ],
      }),
      '```',
    ].join('\n')

    const proposals = extractProposalsFromText(text, ['post_review'])
    expect(proposals).toEqual([
      {
        type: 'post_review',
        prNumber: 42,
        event: 'COMMENT',
        body: '',
        comments: [],
        worth: 4,
        visionFit: 'Aligned',
        scopeFit: 'Focused',
        findings: [
          {
            summary: 'Validate redirect host',
            proof: 'Untrusted redirect URL can leave GitHub API origin.',
            fix: 'check origin before following links.',
            severity: 'high',
            confidence: 85,
            path: 'src/publisher.ts',
            line: 355,
            side: 'RIGHT',
            scope: 'change',
          },
        ],
      },
    ])
  })

  it('extracts valid proposals from fenced pulld-proposals block and strips disallowed outputs', () => {
    const text = [
      'Here are the results:',
      '```pulld-proposals',
      JSON.stringify({
        proposals: [
          { type: 'comment', target: 'pr', number: 42, body: 'Found an edge case.' },
          { type: 'set_labels', number: 42, add: ['needs-work'] },
          { type: 'propose_patch', title: 'Fix bug', body: 'Fixes it', diff: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n' },
          { type: 'comment', target: 'pr', number: -5, body: 'invalid negative number' },
        ],
      }),
      '```',
    ].join('\n')

    const proposals = extractProposalsFromText(text, ['comment', 'post_review'])
    expect(proposals).toEqual([
      { type: 'comment', target: 'pr', number: 42, body: 'Found an edge case.' },
    ])
  })

  it('safely ignores malformed JSON and falls back to last valid JSON object containing proposals', () => {
    const malformedOnly = '```pulld-proposals\n{ not valid json\n```'
    expect(extractProposalsFromText(malformedOnly, ['comment'])).toEqual([])

    const fallbackText = [
      'Here is some prose with {"unrelated": true} and then the final payload:',
      '{"proposals":[{"type":"comment","target":"issue","number":7,"body":"Triaged."}]}',
    ].join('\n')
    expect(extractProposalsFromText(fallbackText, ['comment'])).toEqual([
      { type: 'comment', target: 'issue', number: 7, body: 'Triaged.' },
    ])
  })

  it('populates missing propose_patch diff when workspaceDiff option is supplied', () => {
    const text = [
      '```pulld-proposals',
      JSON.stringify({
        proposals: [
          { type: 'propose_patch', title: 'Fix lint', body: 'Clean up' },
        ],
      }),
      '```',
    ].join('\n')
    const diff = '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\n'

    expect(extractProposalsFromText(text, ['propose_patch'])).toEqual([])
    expect(extractProposalsFromText(text, ['propose_patch'], { workspaceDiff: diff })).toEqual([
      { type: 'propose_patch', title: 'Fix lint', body: 'Clean up', diff },
    ])
  })

  it('formats verification feedback cleanly for resume', () => {
    const prompt = formatVerifyFeedbackPrompt(VERIFY_FEEDBACK)
    expect(prompt).toContain('Verification round 1 failed.')
    expect(prompt).toContain('FAIL test/foo.test.ts: expected 2 to equal 3')
    expect(prompt).toContain('pulld-proposals')
  })
})

describe('claude driver', () => {
  it('probes authentication using checkClaudeAuthentication', async () => {
    const driverOk = createClaudeDriver({
      checkAuth: async () => ok({ authenticated: true }),
    })
    expect(await driverOk.probe()).toEqual({
      kind: 'claude',
      id: 'claude',
      ready: true,
      detail: 'Authenticated.',
    })

    const driverFail = createClaudeDriver({
      checkAuth: async () => err({ _tag: 'Authorization', message: 'Run claude auth login.' }),
    })
    expect(await driverFail.probe()).toEqual({
      kind: 'claude',
      id: 'claude',
      ready: false,
      detail: 'Run claude auth login.',
    })
  })

  it('enforces untrusted tier flags, attaches PreToolUse guard, streams live agent.log, and resumes with --resume', async () => {
    const { spawn, calls } = createMockSpawn([
      {
        pid: 11111,
        stdoutChunks: [
          `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess-1' })}\n`,
          `${JSON.stringify({
            type: 'assistant',
            message: {
              content: [
                { type: 'thinking', thinking: 'Checking PR diff carefully.' },
                { type: 'tool_use', name: 'Read', input: { file_path: 'src/index.ts' } },
              ],
            },
          })}\n`,
          `${JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: 'claude-sess-1',
            result: VALID_COMMENT_BLOCK,
            total_cost_usd: 0.012,
            usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 25 },
          })}\n`,
        ],
      },
      {
        pid: 11112,
        stdoutChunks: [
          `${JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: 'claude-sess-1',
            result: VALID_COMMENT_BLOCK,
            usage: { input_tokens: 50, output_tokens: 20 },
          })}\n`,
        ],
      },
    ])

    const driver = createClaudeDriver({ spawn, env: { PATH: '/usr/bin', HOME: '/home/test', SECRET_TOKEN: 'leaked' } })
    const { ctx, events, pids } = makeContext({
      trustTier: 'untrusted',
      model: 'claude-sonnet-4-6',
      sandbox: {
        workspaceDir: '/tmp/ws',
        agentConfigDir: '/tmp/cfg',
        guardScriptPath: '/tmp/guard.mjs',
        mcpConfigPath: '/tmp/should-not-use-when-untrusted.json',
        mcps: { site: { command: 'node', args: ['mcp.js'] } },
      },
    })

    const runResult = await driver.run(ctx)
    expect(runResult._tag).toBe('Ok')
    if (runResult._tag !== 'Ok')
      return

    expect(runResult.value.sessionId).toBe('claude-sess-1')
    expect(runResult.value.proposals).toEqual([
      { type: 'comment', target: 'pr', number: 42, body: 'Looks solid overall.' },
    ])
    expect(runResult.value.usage).toEqual({
      inputTokens: 125,
      outputTokens: 40,
      cachedInputTokens: 25,
      costUsd: 0.012,
    })
    expect(pids).toEqual([11111])
    expect(events).toEqual([
      { type: 'agent.log', stream: 'thought', summary: 'Checking PR diff carefully.' },
      { type: 'agent.log', stream: 'tool', summary: 'Read: src/index.ts' },
    ])

    const runCall = calls[0]!
    expect(runCall.command).toBe('claude')
    expect(runCall.options.detached).toBe(true)
    expect(runCall.options.env?.SECRET_TOKEN).toBeUndefined()
    expect(runCall.args).toContain('--strict-mcp-config')
    expect(runCall.args).toContain('{"mcpServers":{}}')
    expect(runCall.args).toContain('--disable-slash-commands')
    expect(runCall.args).toContain('--setting-sources')
    expect(runCall.args).toContain('Read,Grep,Glob')
    expect(runCall.args).toContain('Bash,Edit,Write,WebFetch,WebSearch')
    expect(runCall.args).toContain('--model')
    expect(runCall.args).toContain('claude-sonnet-4-6')
    expect(runCall.args).toContain('--max-turns')
    expect(runCall.args).toContain('8')

    const settingsIndex = runCall.args.indexOf('--settings')
    expect(settingsIndex).toBeGreaterThan(-1)
    const settings = JSON.parse(runCall.args[settingsIndex + 1]!) as {
      hooks: { PreToolUse: Array<{ matcher: string, hooks: Array<{ type: string, command: string }> }> }
    }
    expect(settings.hooks.PreToolUse[0]?.matcher).toBe('Read|Grep|Glob|Edit|Write')
    expect(settings.hooks.PreToolUse[0]?.hooks[0]?.command).toBe('node /tmp/guard.mjs')

    const resumeResult = await driver.resume(ctx, 'claude-sess-1', VERIFY_FEEDBACK)
    expect(resumeResult._tag).toBe('Ok')
    const resumeCall = calls[1]!
    expect(resumeCall.args).toContain('--resume')
    expect(resumeCall.args).toContain('claude-sess-1')
    expect(resumeCall.stdinText).toContain('FAIL test/foo.test.ts: expected 2 to equal 3')
  })

  it('enables trusted tools, strict mcpConfigPath, wrapCommand, and handles abort signal', async () => {
    const { spawn, calls } = createMockSpawn([
      {
        pid: 11200,
        stdoutChunks: [
          `${JSON.stringify({ type: 'result', is_error: false, session_id: 's-trusted', result: VALID_COMMENT_BLOCK })}\n`,
        ],
      },
      {
        pid: 11201,
        hang: true,
      },
    ])

    const driver = createClaudeDriver({ spawn })
    const job = makeJob({ trustTier: 'trusted', allowedOutputs: ['comment', 'propose_patch'] })
    const { ctx } = makeContext({
      job,
      trustTier: 'trusted',
      sandbox: {
        workspaceDir: '/tmp/ws',
        agentConfigDir: '/tmp/cfg',
        mcpConfigPath: '/tmp/strict-mcp.json',
        mcps: { dev: { command: 'node', args: ['dev-mcp.js'] } },
        wrapCommand: (command, args, env) => ({
          command: 'bwrap',
          args: ['--ro-bind', '/usr', '/usr', '--', command, ...args],
          env: { ...env, WRAPPED: '1' },
        }),
      },
    })

    const res = await driver.run(ctx)
    expect(res._tag).toBe('Ok')
    const call = calls[0]!
    expect(call.command).toBe('bwrap')
    expect(call.args).toContain('Read,Grep,Glob,Edit,Write,Bash')
    expect(call.args).toContain('WebFetch,WebSearch')
    expect(call.args).toContain('/tmp/strict-mcp.json')
    expect(call.options.env?.WRAPPED).toBe('1')

    const { ctx: abortCtx, controller } = makeContext({ job, trustTier: 'trusted' })
    const pending = driver.run(abortCtx)
    queueMicrotask(() => controller.abort())
    const aborted = await pending
    expect(aborted._tag).toBe('Err')
    if (aborted._tag === 'Err')
      expect(aborted.error.message).toContain('cancelled')
  })
})

describe('codex driver', () => {
  it('probes with codex login status, enforces read-only vs workspace-write, streams JSONL, and resumes', async () => {
    const { spawn, calls } = createMockSpawn([
      { stdoutChunks: ['Logged in using ChatGPT\n'], exitCode: 0 },
      {
        pid: 22001,
        stdoutChunks: [
          `${JSON.stringify({ type: 'thread.started', thread_id: 'thread-abc' })}\n`,
          `${JSON.stringify({ type: 'item.started', item: { type: 'reasoning', text: 'Inspecting workspace files.' } })}\n`,
          `${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'rg foo src/' } })}\n`,
          `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: VALID_COMMENT_BLOCK } })}\n`,
          `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 210, cached_input_tokens: 50, output_tokens: 80 } })}\n`,
        ],
      },
      {
        pid: 22002,
        stdoutChunks: [
          `${JSON.stringify({ type: 'turn.completed', message: VALID_COMMENT_BLOCK, usage: { input_tokens: 90, output_tokens: 30 } })}\n`,
        ],
      },
      {
        pid: 22003,
        stdoutChunks: [
          `${JSON.stringify({ type: 'turn.completed', message: VALID_COMMENT_BLOCK })}\n`,
        ],
      },
    ])

    const driver = createCodexDriver({ spawn })
    const probe = await driver.probe()
    expect(probe).toEqual({
      kind: 'codex',
      id: 'codex',
      ready: true,
      detail: 'Logged in using ChatGPT',
    })
    expect(calls[0]!.args).toEqual(['login', 'status'])

    const { ctx, events, pids } = makeContext({
      trustTier: 'untrusted',
      sandbox: {
        workspaceDir: '/tmp/ws',
        agentConfigDir: '/tmp/cfg',
        mcps: { site: { command: 'node', args: ['mcp.js'] } },
      },
    })

    const runResult = await driver.run(ctx)
    expect(runResult._tag).toBe('Ok')
    if (runResult._tag !== 'Ok')
      return

    expect(runResult.value.sessionId).toBe('thread-abc')
    expect(runResult.value.usage).toEqual({ inputTokens: 210, cachedInputTokens: 50, outputTokens: 80, costUsd: null })
    expect(runResult.value.proposals).toHaveLength(1)
    expect(pids).toEqual([22001])
    expect(events.map(e => e.type === 'agent.log' ? e.stream : null)).toEqual(['thought', 'tool', 'text'])

    const untrustedCall = calls[1]!
    expect(untrustedCall.options.detached).toBe(true)
    expect(untrustedCall.args).toEqual([
      'exec',
      '-s',
      'read-only',
      '--ephemeral',
      '--json',
      '--skip-git-repo-check',
      '-C',
      '/tmp/ws',
      '-',
    ])
    expect(untrustedCall.args).not.toContain('-c')

    const resumeResult = await driver.resume(ctx, 'thread-abc', VERIFY_FEEDBACK)
    expect(resumeResult._tag).toBe('Ok')
    const resumeCall = calls[2]!
    expect(resumeCall.args).toEqual(['exec', 'resume', 'thread-abc', '--json', '-'])
    expect(resumeCall.stdinText).toContain('FAIL test/foo.test.ts: expected 2 to equal 3')

    const { ctx: trustedCtx } = makeContext({
      trustTier: 'trusted',
      model: 'o3',
      sandbox: {
        workspaceDir: '/tmp/ws',
        agentConfigDir: '/tmp/cfg',
        mcps: { docs: { command: 'npx', args: ['docs-mcp'] } },
      },
    })
    const trustedRes = await driver.run(trustedCtx)
    expect(trustedRes._tag).toBe('Ok')
    const trustedCall = calls[3]!
    expect(trustedCall.args).toContain('workspace-write')
    expect(trustedCall.args).toContain('--model')
    expect(trustedCall.args).toContain('o3')
    const configFlagIndex = trustedCall.args.indexOf('-c')
    expect(configFlagIndex).toBeGreaterThan(-1)
    expect(trustedCall.args[configFlagIndex + 1]).toContain('mcp_servers=')
  })
})

describe('agy driver', () => {
  it('probes with --version, enforces --mode plan on untrusted, passes --settings on trusted, streams step_update, and resumes with --conversation', async () => {
    const { spawn, calls } = createMockSpawn([
      { stdoutChunks: ['agy 0.9.1\n'], exitCode: 0 },
      {
        pid: 33001,
        stdoutChunks: [
          `${JSON.stringify({ type: 'step_update', thought: 'Reading changed files.' })}\n`,
          `${JSON.stringify({ type: 'step_update', tool: { name: 'view_file', input: { path: 'src/app.ts' } } })}\n`,
          `${JSON.stringify({
            type: 'result',
            conversation_id: 'conv-agy-99',
            response: VALID_COMMENT_BLOCK,
            usage: { input_tokens: 300, output_tokens: 75, cost_usd: 0.005 },
          })}\n`,
        ],
      },
      {
        pid: 33002,
        stdoutChunks: [
          `${JSON.stringify({ type: 'result', conversation_id: 'conv-agy-99', response: VALID_COMMENT_BLOCK })}\n`,
        ],
      },
      {
        pid: 33003,
        stdoutChunks: [
          `${JSON.stringify({ type: 'result', session_id: 'conv-trusted', response: VALID_COMMENT_BLOCK })}\n`,
        ],
      },
    ])

    const driver = createAgyDriver({ spawn })
    expect(await driver.probe()).toEqual({
      kind: 'agy',
      id: 'agy',
      ready: true,
      detail: 'agy 0.9.1',
    })

    const { ctx, events, pids } = makeContext({
      trustTier: 'untrusted',
      sandbox: {
        workspaceDir: '/tmp/ws',
        agentConfigDir: '/tmp/cfg',
        mcps: { site: { url: 'http://127.0.0.1:4000/mcp' } },
      },
    })

    const runResult = await driver.run(ctx)
    expect(runResult._tag).toBe('Ok')
    if (runResult._tag !== 'Ok')
      return

    expect(runResult.value.sessionId).toBe('conv-agy-99')
    expect(runResult.value.usage).toEqual({ inputTokens: 300, outputTokens: 75, costUsd: 0.005 })
    expect(runResult.value.proposals).toHaveLength(1)
    expect(pids).toEqual([33001])
    expect(events).toEqual([
      { type: 'agent.log', stream: 'thought', summary: 'Reading changed files.' },
      { type: 'agent.log', stream: 'tool', summary: 'view_file: src/app.ts' },
    ])

    const untrustedCall = calls[1]!
    expect(untrustedCall.options.detached).toBe(true)
    expect(untrustedCall.args).toContain('--mode')
    expect(untrustedCall.args).toContain('plan')
    expect(untrustedCall.args).toContain('--disable-slash-commands')
    expect(untrustedCall.args).toContain('--dangerously-skip-permissions')
    expect(untrustedCall.args).not.toContain('--settings')

    const resumeResult = await driver.resume(ctx, 'conv-agy-99', VERIFY_FEEDBACK)
    expect(resumeResult._tag).toBe('Ok')
    const resumeCall = calls[2]!
    expect(resumeCall.args).toContain('--conversation')
    expect(resumeCall.args).toContain('conv-agy-99')
    expect(resumeCall.stdinText).toContain('FAIL test/foo.test.ts: expected 2 to equal 3')

    const { ctx: trustedCtx } = makeContext({
      trustTier: 'trusted',
      model: 'gemini-2.5-pro',
      sandbox: {
        workspaceDir: '/tmp/ws',
        agentConfigDir: '/tmp/cfg',
        mcps: { site: { url: 'http://127.0.0.1:4000/mcp' } },
      },
    })
    const trustedResult = await driver.run(trustedCtx)
    expect(trustedResult._tag).toBe('Ok')
    const trustedCall = calls[3]!
    expect(trustedCall.args).not.toContain('--mode')
    expect(trustedCall.args).toContain('--model')
    expect(trustedCall.args).toContain('gemini-2.5-pro')
    const settingsIdx = trustedCall.args.indexOf('--settings')
    expect(settingsIdx).toBeGreaterThan(-1)
    const parsedSettings = JSON.parse(trustedCall.args[settingsIdx + 1]!) as { mcpServers: Record<string, unknown> }
    expect(parsedSettings.mcpServers).toEqual({ site: { url: 'http://127.0.0.1:4000/mcp' } })
  })
})

describe('opencode driver', () => {
  it('sets OPENCODE_FILEWATCHER_DISABLE and OPENCODE_CONFIG_CONTENT per trustTier, streams NDJSON, and resumes with --session', async () => {
    const { spawn, calls } = createMockSpawn([
      { stdoutChunks: ['opencode 1.2.3\n'], exitCode: 0 },
      {
        pid: 44001,
        stdoutChunks: [
          `${JSON.stringify({ type: 'reasoning', sessionID: 'oc-sess-7', part: { text: 'Analyzing diff hunks.' } })}\n`,
          `${JSON.stringify({ type: 'tool_use', sessionID: 'oc-sess-7', part: { tool: 'read', state: { input: { filePath: 'src/protocol.ts' } } } })}\n`,
          `${JSON.stringify({ type: 'text', sessionID: 'oc-sess-7', part: { text: VALID_COMMENT_BLOCK } })}\n`,
          `${JSON.stringify({ type: 'step_finish', sessionID: 'oc-sess-7', part: { cost: 0.004, tokens: { input: 150, output: 60, cache: { read: 20 } } } })}\n`,
        ],
      },
      {
        pid: 44002,
        stdoutChunks: [
          `${JSON.stringify({ type: 'text', sessionID: 'oc-sess-7', part: { text: VALID_COMMENT_BLOCK } })}\n`,
        ],
      },
      {
        pid: 44003,
        stdoutChunks: [
          `${JSON.stringify({ type: 'text', sessionID: 'oc-sess-8', part: { text: VALID_COMMENT_BLOCK } })}\n`,
        ],
      },
    ])

    const driver = createOpenCodeDriver({ spawn })
    expect(await driver.probe()).toEqual({
      kind: 'opencode',
      id: 'opencode',
      ready: true,
      detail: 'opencode 1.2.3',
    })

    const { ctx, events, pids } = makeContext({
      trustTier: 'untrusted',
      sandbox: {
        workspaceDir: '/tmp/ws',
        agentConfigDir: '/tmp/cfg',
        mcps: { site: { command: 'node', args: ['mcp.js'] } },
      },
    })

    const runResult = await driver.run(ctx)
    expect(runResult._tag).toBe('Ok')
    if (runResult._tag !== 'Ok')
      return

    expect(runResult.value.sessionId).toBe('oc-sess-7')
    expect(runResult.value.usage).toEqual({
      inputTokens: 150,
      outputTokens: 60,
      cachedInputTokens: 20,
      costUsd: 0.004,
    })
    expect(runResult.value.proposals).toHaveLength(1)
    expect(pids).toEqual([44001])
    expect(events).toEqual([
      { type: 'agent.log', stream: 'thought', summary: 'Analyzing diff hunks.' },
      { type: 'agent.log', stream: 'tool', summary: 'read: src/protocol.ts' },
      { type: 'agent.log', stream: 'text', summary: VALID_COMMENT_BLOCK },
    ])

    const untrustedCall = calls[1]!
    expect(untrustedCall.options.detached).toBe(true)
    expect(untrustedCall.args).toEqual(['run', '--format', 'json'])
    expect(untrustedCall.options.env?.OPENCODE_FILEWATCHER_DISABLE).toBe('true')
    const untrustedConfig = JSON.parse(untrustedCall.options.env!.OPENCODE_CONFIG_CONTENT!) as {
      instructions: string[]
      skills: string[]
      mcp: Record<string, unknown>
      permission: Record<string, string>
    }
    expect(untrustedConfig.mcp).toEqual({})
    expect(untrustedConfig.instructions[0]).toContain('/tmp/cfg')
    expect(untrustedConfig.skills[0]).toContain('/tmp/cfg/skills')
    expect(untrustedConfig.permission.bash).toBe('deny')

    const resumeResult = await driver.resume(ctx, 'oc-sess-7', VERIFY_FEEDBACK)
    expect(resumeResult._tag).toBe('Ok')
    const resumeCall = calls[2]!
    expect(resumeCall.args).toEqual(['run', '--format', 'json', '--session', 'oc-sess-7'])
    expect(resumeCall.stdinText).toContain('FAIL test/foo.test.ts: expected 2 to equal 3')

    const { ctx: trustedCtx } = makeContext({
      trustTier: 'trusted',
      model: 'anthropic/claude-sonnet-4-6',
      sandbox: {
        workspaceDir: '/tmp/ws',
        agentConfigDir: '/tmp/cfg',
        mcps: { site: { command: 'node', args: ['mcp.js'] } },
      },
    })
    const trustedResult = await driver.run(trustedCtx)
    expect(trustedResult._tag).toBe('Ok')
    const trustedCall = calls[3]!
    expect(trustedCall.args).toEqual(['run', '--format', 'json', '--model', 'anthropic/claude-sonnet-4-6'])
    const trustedConfig = JSON.parse(trustedCall.options.env!.OPENCODE_CONFIG_CONTENT!) as {
      mcp: Record<string, { type: string, command?: string[] }>
      permission: Record<string, string>
    }
    expect(trustedConfig.mcp.site).toEqual({
      type: 'local',
      command: ['node', 'mcp.js'],
      enabled: true,
    })
    expect(trustedConfig.permission.bash).toBe('allow')
  })
})

describe('driver registry & failover selection', () => {
  it('selects drivers in configured failover order and honors explicit requests', () => {
    const drivers = [
      createClaudeDriver(),
      createCodexDriver(),
      createAgyDriver(),
      createOpenCodeDriver(),
    ]
    const statuses: DaemonDriverStatus[] = [
      { kind: 'claude', id: 'claude', ready: false, detail: 'Not logged in' },
      { kind: 'codex', id: 'codex', ready: true, detail: 'Ready' },
      { kind: 'agy', id: 'agy', ready: true, detail: 'Ready' },
      { kind: 'opencode', id: 'opencode', ready: false, detail: 'Missing' },
    ]

    expect(selectReadyDriver(drivers, statuses, 'auto', ['claude', 'codex', 'agy', 'opencode'])?.id).toBe('codex')
    expect(selectReadyDriver(drivers, statuses, 'auto', ['agy', 'codex'])?.id).toBe('agy')
    expect(selectReadyDriver(drivers, statuses, 'auto', ['claude', 'opencode'])).toBeNull()
    expect(selectReadyDriver(drivers, statuses, 'agy', ['claude', 'codex'])?.id).toBe('agy')
    expect(selectReadyDriver(drivers, statuses, 'claude', ['codex', 'agy'])).toBeNull()
  })

  it('probes all drivers in parallel and converts thrown errors into unready statuses', async () => {
    const failingDriver = {
      ...createAgyDriver(),
      async probe(): Promise<DaemonDriverStatus> {
        throw new Error('Unexpected spawn explosion')
      },
    }
    const okDriver = createClaudeDriver({
      checkAuth: async () => ok({ authenticated: true }),
    })

    const results = await probeAllDrivers([okDriver, failingDriver])
    expect(results).toEqual([
      { kind: 'claude', id: 'claude', ready: true, detail: 'Authenticated.' },
      { kind: 'agy', id: 'agy', ready: false, detail: 'Unexpected spawn explosion' },
    ])
  })
})
