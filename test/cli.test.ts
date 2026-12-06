import type { OnboardExecFn, OnboardExecOptions, OnboardRepoResult } from '../src/cli.ts'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { runCli, runOnboardRepo } from '../src/cli.ts'
import { FLEET_NEEDS_YOU_MARKER, parseRepoPulldConfigYaml } from '../src/repo-policy.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('cli init and digest commands', () => {
  it('writes a valid zero-touch workflow with explicit bot identity secrets on pulld init', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-cli-test-'))
    tempDirs.push(dir)

    const exitCode = await runCli(['init', '--force'], {
      cwd: dir,
      env: { HOME: dir, XDG_CONFIG_HOME: dir },
      stdout: () => {},
      stderr: () => {},
    })

    expect(exitCode).toBe(0)
    const workflowPath = join(dir, '.github', 'workflows', 'pulld.yml')
    const workflowText = await readFile(workflowPath, 'utf8')
    expect(workflowText).toContain('uses: harlan-zw/pulld/.github/workflows/pulld.yml@v0')
    expect(workflowText).not.toContain('secrets: inherit')

    const parsed = parseYaml(workflowText) as { jobs?: { pulld?: { uses?: string, secrets?: Record<string, string> } } }
    expect(parsed.jobs?.pulld?.uses).toBe('harlan-zw/pulld/.github/workflows/pulld.yml@v0')
    expect(parsed.jobs?.pulld?.secrets).toEqual({
      PULLD_APP_PRIVATE_KEY: `\${{ secrets.PULLD_APP_PRIVATE_KEY }}`,
      PULLD_GITHUB_TOKEN: `\${{ secrets.PULLD_GITHUB_TOKEN }}`,
    })
  })

  it('runs pulld digest --dry-run from env vars without mutating GitHub issues', async () => {
    const stdout: string[] = []
    const stderr: string[] = []
    const requests: string[] = []

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      requests.push(`${method} ${url}`)

      if (url.endsWith('/user'))
        return jsonResponse({ message: 'Resource not accessible by integration' }, 403)
      if (url.endsWith('/repos/harlan-zw/pulld/contents/.pulld.yaml'))
        return jsonResponse({ message: 'Not Found' }, 404)
      if (url.includes('/repos/harlan-zw/pulld/pulls?state=open'))
        return jsonResponse([])
      if (url.includes('/repos/harlan-zw/pulld/issues?state=open'))
        return jsonResponse([])
      return jsonResponse({ message: `Unexpected ${method} ${url}` }, 500)
    }

    const code = await runCli(['digest', '--dry-run'], {
      env: {
        PULLD_FLEET_REPOS: 'harlan-zw/pulld',
        GITHUB_REPOSITORY: 'harlan-zw/pulld',
        GITHUB_TOKEN: 'ghs_test_token',
      },
      stdout: chunk => stdout.push(chunk),
      stderr: chunk => stderr.push(chunk),
      fetch: mockFetch,
    })

    expect(code).toBe(0)
    expect(stderr.join('')).toBe('')
    expect(stdout.join('')).toContain(FLEET_NEEDS_YOU_MARKER)
    expect(stdout.join('')).toContain('Queue clear')
    expect(requests.some(entry => entry.startsWith('POST ') || entry.startsWith('PATCH '))).toBe(false)
  })

  it('prints usage for pulld digest --help and rejects invalid flags or app ids', async () => {
    const helpOut: string[] = []
    const helpCode = await runCli(['digest', '--help'], {
      stdout: chunk => helpOut.push(chunk),
      stderr: () => {},
    })
    expect(helpCode).toBe(0)
    expect(helpOut.join('')).toContain('pulld digest')

    const errOut: string[] = []
    const badFlagCode = await runCli(['digest', '--unknown'], {
      stdout: () => {},
      stderr: chunk => errOut.push(chunk),
    })
    expect(badFlagCode).toBe(1)
    expect(errOut.join('')).toContain('Unknown option')

    const appErrOut: string[] = []
    const badAppIdCode = await runCli(['digest', '--dry-run'], {
      env: {
        PULLD_FLEET_REPOS: 'harlan-zw/pulld',
        PULLD_APP_ID: 'not-a-number',
      },
      stdout: () => {},
      stderr: chunk => appErrOut.push(chunk),
    })
    expect(badAppIdCode).toBe(1)
    expect(appErrOut.join('')).toContain('PULLD_APP_ID')
  })
})

interface RecordedExecCall {
  command: string
  args: readonly string[]
  options: OnboardExecOptions | undefined
}

describe('cli onboard command', () => {
  it('validates repo, relay URL, ai-policy URL, app ID, preset, and CLI arguments', async () => {
    const badRepo = await runOnboardRepo({
      repo: 'not-a-valid-repo',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      dryRun: true,
    })
    expect(badRepo._tag).toBe('Err')

    const httpRelay = await runOnboardRepo({
      repo: 'harlan-zw/pulld',
      relayUrl: 'http://pulld-relay.example.workers.dev',
      dryRun: true,
    })
    expect(httpRelay._tag).toBe('Err')

    const credRelay = await runOnboardRepo({
      repo: 'harlan-zw/pulld',
      relayUrl: 'https://user:pass@pulld-relay.example.workers.dev',
      dryRun: true,
    })
    expect(credRelay._tag).toBe('Err')

    const badPolicy = await runOnboardRepo({
      repo: 'harlan-zw/pulld',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      aiPolicyUrl: 'http://harlanzw.com/blog/ai-in-open-source',
      dryRun: true,
    })
    expect(badPolicy._tag).toBe('Err')

    const badPreset = await runOnboardRepo({
      repo: 'harlan-zw/pulld',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      preset: 'turbo',
      dryRun: true,
    })
    expect(badPreset._tag).toBe('Err')

    const badAppId = await runOnboardRepo({
      repo: 'harlan-zw/pulld',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      appId: '0',
      dryRun: true,
    })
    expect(badAppId._tag).toBe('Err')

    const helpOut: string[] = []
    const helpCode = await runCli(['onboard', '--help'], {
      stdout: chunk => helpOut.push(chunk),
      stderr: () => {},
    })
    expect(helpCode).toBe(0)
    expect(helpOut.join('')).toContain('pulld onboard')

    const missingRepoErr: string[] = []
    expect(await runCli(['onboard', '--relay-url', 'https://relay.example.com'], {
      stdout: () => {},
      stderr: chunk => missingRepoErr.push(chunk),
    })).toBe(1)
    expect(missingRepoErr.join('')).toContain('<owner/repo>')

    const missingRelayErr: string[] = []
    expect(await runCli(['onboard', 'harlan-zw/pulld'], {
      env: {},
      stdout: () => {},
      stderr: chunk => missingRelayErr.push(chunk),
    })).toBe(1)
    expect(missingRelayErr.join('')).toContain('--relay-url')

    const unknownFlagErr: string[] = []
    expect(await runCli(['onboard', 'harlan-zw/pulld', '--relay-url', 'https://relay.example.com', '--nope'], {
      stdout: () => {},
      stderr: chunk => unknownFlagErr.push(chunk),
    })).toBe(1)
    expect(unknownFlagErr.join('')).toContain('Unknown option')

    const extraPosErr: string[] = []
    expect(await runCli(['onboard', 'harlan-zw/pulld', 'extra/repo', '--relay-url', 'https://relay.example.com'], {
      stdout: () => {},
      stderr: chunk => extraPosErr.push(chunk),
    })).toBe(1)
    expect(extraPosErr.join('')).toContain('Unexpected argument')
  })

  it('plans variables, secrets, and workspace files in --dry-run without calling gh or writing files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-onboard-dry-'))
    tempDirs.push(dir)

    let execCalled = false
    let readCalled = false
    const stdout: string[] = []
    const stderr: string[] = []

    const code = await runCli([
      'onboard',
      'harlan-zw/pulld',
      '--relay-url',
      'https://pulld-relay.example.workers.dev/',
      '--app-id',
      '424242',
      '--app-private-key-file',
      '/secure/app.pem',
      '--ai-policy-url',
      'https://harlanzw.com/blog/ai-in-open-source',
      '--preset',
      'strict',
      '--pr-conformance',
      '--dir',
      dir,
      '--dry-run',
      '--json',
    ], {
      stdout: chunk => stdout.push(chunk),
      stderr: chunk => stderr.push(chunk),
      exec: async () => {
        execCalled = true
        return { exitCode: 0, stdout: '', stderr: '' }
      },
      readFile: async () => {
        readCalled = true
        return 'SHOULD_NOT_BE_READ'
      },
    })

    expect(code).toBe(0)
    expect(stderr.join('')).toBe('')
    expect(execCalled).toBe(false)
    expect(readCalled).toBe(false)
    expect(existsSync(join(dir, '.pulld.yaml'))).toBe(false)

    const parsed = JSON.parse(stdout.join('')) as OnboardRepoResult
    expect(parsed.action).toBe('dry_run')
    expect(parsed.repo).toBe('harlan-zw/pulld')
    expect(parsed.variables).toEqual([
      { name: 'PULLD_RELAY_URL', value: 'https://pulld-relay.example.workers.dev' },
      { name: 'PULLD_APP_ID', value: '424242' },
      { name: 'PULLD_AI_POLICY_URL', value: 'https://harlanzw.com/blog/ai-in-open-source' },
    ])
    expect(parsed.secrets).toEqual([
      { name: 'PULLD_APP_PRIVATE_KEY', sourceFile: '/secure/app.pem' },
    ])
    expect(parsed.plannedFiles.map(file => file.relativePath)).toEqual([
      join('.github', 'workflows', 'pulld.yml'),
      join('.github', 'workflows', 'pulld-commands.yml'),
      join('.github', 'workflows', 'pulld-automations.yml'),
      '.pulld.yaml',
    ])
    expect(parsed.writtenFiles).toEqual([])
  })

  it('sets variables via gh, pipes secrets strictly over stdin without leaking, and writes valid workflows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-onboard-apply-'))
    tempDirs.push(dir)

    const secretPem = '-----BEGIN RSA PRIVATE KEY-----\nSUPER_SECRET_PEM_PAYLOAD_987654321\n-----END RSA PRIVATE KEY-----'
    const secretToken = 'ghp_SUPER_SECRET_TOKEN_VALUE_123456789'
    const calls: RecordedExecCall[] = []
    const mockExec: OnboardExecFn = async (command, args, options) => {
      calls.push({ command, args: [...args], options })
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    const stdout: string[] = []
    const stderr: string[] = []

    const code = await runCli([
      'onboard',
      'harlan-zw/example-pkg',
      '--relay-url=https://pulld-relay.example.workers.dev/',
      '--app-id=123456',
      '--app-private-key-file',
      '/secrets/app.pem',
      '--github-token-file',
      '/secrets/token.txt',
      '--ai-policy-url',
      'https://harlanzw.com/blog/ai-in-open-source',
      '--preset',
      'strict',
      '--pr-conformance',
      '--dir',
      dir,
    ], {
      stdout: chunk => stdout.push(chunk),
      stderr: chunk => stderr.push(chunk),
      exec: mockExec,
      readFile: async (filePath) => {
        if (filePath === '/secrets/app.pem')
          return `${secretPem}\n`
        if (filePath === '/secrets/token.txt')
          return `${secretToken}\n`
        throw new Error(`Unexpected file read: ${filePath}`)
      },
    })

    expect(code).toBe(0)
    expect(stderr.join('')).toBe('')
    const combinedOutput = stdout.join('')
    expect(combinedOutput).not.toContain('SUPER_SECRET_PEM_PAYLOAD_987654321')
    expect(combinedOutput).not.toContain(secretToken)

    expect(calls.map(c => [c.command, ...c.args])).toEqual([
      ['gh', 'variable', 'set', 'PULLD_RELAY_URL', '--body', 'https://pulld-relay.example.workers.dev', '-R', 'harlan-zw/example-pkg'],
      ['gh', 'variable', 'set', 'PULLD_APP_ID', '--body', '123456', '-R', 'harlan-zw/example-pkg'],
      ['gh', 'variable', 'set', 'PULLD_AI_POLICY_URL', '--body', 'https://harlanzw.com/blog/ai-in-open-source', '-R', 'harlan-zw/example-pkg'],
      ['gh', 'secret', 'set', 'PULLD_APP_PRIVATE_KEY', '-R', 'harlan-zw/example-pkg'],
      ['gh', 'secret', 'set', 'PULLD_GITHUB_TOKEN', '-R', 'harlan-zw/example-pkg'],
    ])

    // Secrets must NEVER appear on argv and MUST be piped over stdin.
    for (const call of calls) {
      const joinedArgs = call.args.join(' ')
      expect(joinedArgs).not.toContain('SUPER_SECRET_PEM_PAYLOAD_987654321')
      expect(joinedArgs).not.toContain(secretToken)
    }
    expect(calls[3]?.options?.input).toBe(secretPem)
    expect(calls[4]?.options?.input).toBe(secretToken)

    const pulldWorkflowText = await readFile(join(dir, '.github', 'workflows', 'pulld.yml'), 'utf8')
    expect(pulldWorkflowText).not.toContain('secrets: inherit')
    const pulldWorkflow = parseYaml(pulldWorkflowText) as {
      concurrency?: { group?: string }
      jobs?: { pulld?: { if?: string, uses?: string, secrets?: Record<string, string> } }
    }
    expect(pulldWorkflow.concurrency?.group).toContain('pulld-')
    expect(pulldWorkflow.jobs?.pulld?.uses).toBe('harlan-zw/pulld/.github/workflows/pulld.yml@v0')
    expect(pulldWorkflow.jobs?.pulld?.secrets).toEqual({
      PULLD_APP_PRIVATE_KEY: `\${{ secrets.PULLD_APP_PRIVATE_KEY }}`,
      PULLD_GITHUB_TOKEN: `\${{ secrets.PULLD_GITHUB_TOKEN }}`,
    })
    expect(pulldWorkflow.jobs?.pulld?.if).toContain('!github.event.pull_request.draft')

    const commandsWorkflowText = await readFile(join(dir, '.github', 'workflows', 'pulld-commands.yml'), 'utf8')
    expect(commandsWorkflowText).not.toContain('secrets: inherit')
    const commandsWorkflow = parseYaml(commandsWorkflowText) as {
      jobs?: { command?: { uses?: string, secrets?: Record<string, string> } }
    }
    expect(commandsWorkflow.jobs?.command?.uses).toBe('harlan-zw/pulld/.github/workflows/run-fork-review.yml@v0')
    expect(commandsWorkflow.jobs?.command?.secrets).toEqual({
      PULLD_APP_PRIVATE_KEY: `\${{ secrets.PULLD_APP_PRIVATE_KEY }}`,
      PULLD_GITHUB_TOKEN: `\${{ secrets.PULLD_GITHUB_TOKEN }}`,
    })

    const automationsWorkflowText = await readFile(join(dir, '.github', 'workflows', 'pulld-automations.yml'), 'utf8')
    expect(automationsWorkflowText).not.toContain('secrets: inherit')
    const automationsWorkflow = parseYaml(automationsWorkflowText) as {
      jobs?: { automation?: { uses?: string, secrets?: Record<string, string> } }
    }
    expect(automationsWorkflow.jobs?.automation?.uses).toBe('harlan-zw/pulld/.github/workflows/automations.yml@v0')
    expect(automationsWorkflow.jobs?.automation?.secrets).toEqual({
      PULLD_APP_PRIVATE_KEY: `\${{ secrets.PULLD_APP_PRIVATE_KEY }}`,
      PULLD_GITHUB_TOKEN: `\${{ secrets.PULLD_GITHUB_TOKEN }}`,
    })

    const pulldConfigRaw = await readFile(join(dir, '.pulld.yaml'), 'utf8')
    const parsedConfig = parseRepoPulldConfigYaml(pulldConfigRaw)
    expect(parsedConfig._tag).toBe('Ok')
    if (parsedConfig._tag === 'Ok') {
      expect(parsedConfig.value.policy.preset).toBe('strict')
      expect(parsedConfig.value.prConformance).toBe(true)
    }

    // Re-running without --force skips existing files; --force overwrites them.
    await writeFile(join(dir, '.pulld.yaml'), 'preset: frugal\n', 'utf8')
    const skippedRes = await runOnboardRepo({
      repo: 'harlan-zw/example-pkg',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      preset: 'rapid',
      dir,
      exec: mockExec,
    })
    expect(skippedRes._tag).toBe('Ok')
    if (skippedRes._tag === 'Ok') {
      expect(skippedRes.value.writtenFiles).toEqual([])
      expect(skippedRes.value.skippedFiles).toHaveLength(4)
    }
    expect(await readFile(join(dir, '.pulld.yaml'), 'utf8')).toBe('preset: frugal\n')

    const forcedRes = await runOnboardRepo({
      repo: 'harlan-zw/example-pkg',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      preset: 'rapid',
      dir,
      force: true,
      exec: mockExec,
    })
    expect(forcedRes._tag).toBe('Ok')
    if (forcedRes._tag === 'Ok') {
      expect(forcedRes.value.writtenFiles).toHaveLength(4)
      expect(forcedRes.value.skippedFiles).toEqual([])
    }
    expect(await readFile(join(dir, '.pulld.yaml'), 'utf8')).toBe('preset: rapid\n')
  })

  it('skips workflow and config generation when --vars-only is set', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-onboard-vars-only-'))
    tempDirs.push(dir)

    const calls: RecordedExecCall[] = []
    const res = await runOnboardRepo({
      repo: 'harlan-zw/example-pkg',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      varsOnly: true,
      dir,
      exec: async (command, args, options) => {
        calls.push({ command, args: [...args], options })
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })

    expect(res._tag).toBe('Ok')
    if (res._tag === 'Ok') {
      expect(res.value.plannedFiles).toEqual([])
      expect(res.value.writtenFiles).toEqual([])
    }
    expect(calls).toHaveLength(1)
    expect(existsSync(join(dir, '.pulld.yaml'))).toBe(false)
    expect(existsSync(join(dir, '.github', 'workflows', 'pulld.yml'))).toBe(false)
  })

  it('fails fast on unreadable or empty secret files and redacts secrets if gh stderr echoes them', async () => {
    let execCalled = false
    const missingFileRes = await runOnboardRepo({
      repo: 'harlan-zw/example-pkg',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      githubTokenFile: '/missing/token.txt',
      readFile: async () => {
        throw new Error('ENOENT')
      },
      exec: async () => {
        execCalled = true
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })
    expect(missingFileRes._tag).toBe('Err')
    expect(execCalled).toBe(false)

    const emptyFileRes = await runOnboardRepo({
      repo: 'harlan-zw/example-pkg',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      githubTokenFile: '/empty/token.txt',
      readFile: async () => '   \n  ',
      exec: async () => {
        execCalled = true
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })
    expect(emptyFileRes._tag).toBe('Err')
    expect(execCalled).toBe(false)

    const leakedSecret = 'ghp_SENSITIVE_TOKEN_NEVER_ECHO_999'
    const ghFailRes = await runOnboardRepo({
      repo: 'harlan-zw/example-pkg',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      githubTokenFile: '/valid/token.txt',
      readFile: async () => leakedSecret,
      exec: async (_command, args) => {
        if (args[0] === 'secret')
          return { exitCode: 1, stdout: '', stderr: `invalid secret value: ${leakedSecret}` }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })
    expect(ghFailRes._tag).toBe('Err')
    if (ghFailRes._tag === 'Err') {
      expect(ghFailRes.error.message).not.toContain(leakedSecret)
      expect(ghFailRes.error.message).toContain('[REDACTED]')
    }
  })
})
