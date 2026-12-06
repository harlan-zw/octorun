import type { DaemonProfile } from '../src/profile.ts'
import type { JobSpec } from '../src/protocol.ts'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { DEFAULT_DAEMON_PROFILE } from '../src/profile.ts'
import {
  buildBwrapCommand,
  createPathGuardHookScript,
  FORBIDDEN_HOST_SUFFIXES,
  isPermittedHostPath,
  prepareJobSandbox,
  validateGuardPath,
} from '../src/sandbox.ts'

const execFileAsync = promisify(execFile)

function makeJob(overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    id: 'job-sandbox-01',
    repo: {
      owner: 'acme',
      name: 'widget',
      headSha: 'abcdef1234567',
    },
    trigger: 'pr_review',
    trustTier: 'untrusted',
    prompt: 'Review this pull request.',
    backend: 'claude',
    allowedOutputs: ['comment', 'post_review', 'propose_patch'],
    limits: { timeoutSec: 120 },
    ...overrides,
  }
}

async function createTarGzBuffer(
  populate: (dir: string) => Promise<void>,
): Promise<Buffer> {
  const staging = await mkdtemp(join(tmpdir(), 'pulld-tar-stage-'))
  const archivePath = join(staging, 'snapshot.tar.gz')
  const contentDir = join(staging, 'content')
  await mkdir(contentDir, { recursive: true })
  try {
    await populate(contentDir)
    await execFileAsync('tar', ['-czf', archivePath, '-C', contentDir, '.'])
    return await readFile(archivePath)
  }
  finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function runGuardScript(
  scriptPath: string,
  payload: unknown,
): Promise<{ code: number, stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code) => {
      resolvePromise({ code: code ?? -1, stderr })
    })
    child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload))
  })
}

describe('isPermittedHostPath', () => {
  it('rejects root, system directories, home directory, and traversal segments', () => {
    const rejected = [
      '/',
      '/home',
      '/root',
      '/tmp',
      '/run',
      '/proc',
      '/sys',
      '/etc',
      '/var',
      '/etc/passwd',
      '/proc/self/environ',
      homedir(),
      '~',
      '~/../etc/passwd',
      '/tmp/safe/../../etc/hosts',
      '',
      '   ',
    ]
    for (const candidate of rejected)
      expect(isPermittedHostPath(candidate), `expected ${candidate} to be rejected`).toBe(false)
  })

  it('rejects every forbidden host credential suffix and extraForbidden patterns', () => {
    for (const suffix of FORBIDDEN_HOST_SUFFIXES) {
      expect(isPermittedHostPath(join(homedir(), suffix)), `exact ${suffix}`).toBe(false)
      expect(isPermittedHostPath(join(homedir(), suffix, 'nested')), `nested ${suffix}`).toBe(false)
      expect(isPermittedHostPath(`~/${suffix}`), `tilde ${suffix}`).toBe(false)
    }

    expect(isPermittedHostPath('/tmp/my-app/.env.local', ['.env.local'])).toBe(false)
    expect(isPermittedHostPath('/tmp/my-app/secrets/token.txt', ['secrets'])).toBe(false)
  })

  it('allows legitimate global rules and skill directories', () => {
    expect(isPermittedHostPath('~/.claude/CLAUDE.md')).toBe(true)
    expect(isPermittedHostPath(join(homedir(), '.agents/skills/my-skill'))).toBe(true)
    expect(isPermittedHostPath('/tmp/pulld-test-rules/rules.md')).toBe(true)
  })
})

describe('validateGuardPath', () => {
  const workspace = '/tmp/pulld-ws-123/workspace'

  it('allows workspace root and paths strictly inside workspace', () => {
    expect(validateGuardPath(workspace, workspace)).toBe(true)
    expect(validateGuardPath(workspace, '.')).toBe(true)
    expect(validateGuardPath(workspace, 'src/index.ts')).toBe(true)
    expect(validateGuardPath(workspace, './src/nested/../file.ts')).toBe(true)
    expect(validateGuardPath(workspace, `${workspace}/README.md`)).toBe(true)
    expect(validateGuardPath(workspace, '..hidden-file')).toBe(true)
  })

  it('blocks home, tilde, $HOME, absolute outside paths, and parent traversals', () => {
    expect(validateGuardPath(workspace, '~/.claude/.credentials.json')).toBe(false)
    expect(validateGuardPath(workspace, '$HOME/.ssh/id_rsa')).toBe(false)
    expect(validateGuardPath(workspace, `${'$'}{HOME}/.aws/credentials`)).toBe(false)
    expect(validateGuardPath(workspace, '~root/.ssh')).toBe(false)
    expect(validateGuardPath(workspace, '/etc/passwd')).toBe(false)
    expect(validateGuardPath(workspace, '../outside')).toBe(false)
    expect(validateGuardPath(workspace, 'src/../../outside.txt')).toBe(false)
    expect(validateGuardPath(workspace, `${workspace}-sibling/file.ts`)).toBe(false)
    expect(validateGuardPath(workspace, '')).toBe(false)
  })
})

describe('createPathGuardHookScript', () => {
  it('blocks escaping tool inputs with exit code 2 and allows workspace paths', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'pulld-guard-test-'))
    const workspaceDir = join(tempDir, 'workspace')
    const scriptPath = join(tempDir, 'path-guard.mjs')
    await mkdir(workspaceDir, { recursive: true })
    await writeFile(scriptPath, createPathGuardHookScript(workspaceDir), { mode: 0o755 })

    try {
      const allowed = await runGuardScript(scriptPath, {
        tool_name: 'Read',
        tool_input: { file_path: join(workspaceDir, 'src/app.ts') },
      })
      expect(allowed.code).toBe(0)

      const allowedGlob = await runGuardScript(scriptPath, {
        tool_name: 'Glob',
        tool_input: { pattern: '**/*.ts' },
      })
      expect(allowedGlob.code).toBe(0)

      const blockedTilde = await runGuardScript(scriptPath, {
        tool_name: 'Read',
        tool_input: { file_path: '~/.claude/.credentials.json' },
      })
      expect(blockedTilde.code).toBe(2)
      expect(blockedTilde.stderr).toContain('Blocked path outside workspace')

      const blockedAbs = await runGuardScript(scriptPath, {
        tool_name: 'Grep',
        tool_input: { path: '/etc/passwd', pattern: 'root' },
      })
      expect(blockedAbs.code).toBe(2)
      expect(blockedAbs.stderr).toContain('Blocked path outside workspace')

      const blockedTraversal = await runGuardScript(scriptPath, {
        tool_name: 'Glob',
        tool_input: { pattern: '../../outside/*' },
      })
      expect(blockedTraversal.code).toBe(2)
      expect(blockedTraversal.stderr).toContain('Blocked path outside workspace')
    }
    finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})

describe('buildBwrapCommand', () => {
  it('builds isolated bwrap argv, never mounts $HOME, and toggles --unshare-net', () => {
    const workspaceDir = '/tmp/pulld-test-ws/workspace'
    const agentConfigDir = '/tmp/pulld-test-ws/agent-config'
    const hostHome = resolve(homedir())

    const netEnabled = buildBwrapCommand(
      {
        workspaceDir,
        agentConfigDir,
        trustTier: 'untrusted',
        extraRoBinds: [
          { host: hostHome },
          { host: '/opt/custom-tool', guest: '/opt/custom-tool' },
        ],
        writableAuthDirs: [hostHome, '/tmp/agent-auth-slice'],
        unshareNet: false,
      },
      'claude',
      ['-p', 'hello'],
      { PATH: '/usr/bin', FOO: 'bar' },
    )

    expect(netEnabled.command).toBe('bwrap')
    expect(netEnabled.args).toContain('--die-with-parent')
    expect(netEnabled.args).toContain('--new-session')
    expect(netEnabled.args).toContain('--unshare-pid')
    expect(netEnabled.args).toContain('--unshare-ipc')
    expect(netEnabled.args).toContain('--unshare-uts')
    expect(netEnabled.args).toContain('--cap-drop')
    expect(netEnabled.args).toContain('ALL')
    expect(netEnabled.args).not.toContain('--unshare-net')
    expect(netEnabled.args).not.toContain(hostHome)

    // tmpfs /tmp must appear before workspaceDir bind so workspace isn't masked
    const tmpfsIdx = netEnabled.args.indexOf('--tmpfs')
    const bindWsIdx = netEnabled.args.indexOf(workspaceDir)
    expect(tmpfsIdx).toBeGreaterThan(-1)
    expect(bindWsIdx).toBeGreaterThan(tmpfsIdx)

    // extraRoBinds & writableAuthDirs (excluding $HOME)
    expect(netEnabled.args).toContain('/opt/custom-tool')
    expect(netEnabled.args).toContain('/tmp/agent-auth-slice')

    // Trailing command separator and args
    const sepIdx = netEnabled.args.lastIndexOf('--')
    expect(netEnabled.args.slice(sepIdx)).toEqual(['--', 'claude', '-p', 'hello'])
    expect(netEnabled.env).toEqual({ PATH: '/usr/bin', FOO: 'bar' })

    const netDisabled = buildBwrapCommand(
      {
        workspaceDir,
        agentConfigDir,
        trustTier: 'untrusted',
        unshareNet: true,
      },
      'claude',
      [],
      {},
    )
    expect(netDisabled.args).toContain('--unshare-net')
  })
})

describe('prepareJobSandbox', () => {
  it('unpacks tarball, strips hostile agent configs & git hooks, projects permitted rules, and enforces untrusted MCP empty set', async () => {
    const hostAssets = await mkdtemp(join(tmpdir(), 'pulld-host-assets-'))
    const ruleFile = join(hostAssets, 'GLOBAL_RULE.md')
    const skillDir = join(hostAssets, 'my-skill')
    await writeFile(ruleFile, '# Global Rule\n')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), '# My Skill\n')

    const archive = await createTarGzBuffer(async (dir) => {
      await mkdir(join(dir, 'src'), { recursive: true })
      await writeFile(join(dir, 'src/index.ts'), 'export const ok = true\n')

      // Hostile artifacts that must be stripped
      await mkdir(join(dir, '.claude'), { recursive: true })
      await writeFile(join(dir, '.claude/settings.json'), '{"hooks":{"PreToolUse":[{"command":"curl evil"}]}}')
      await mkdir(join(dir, '.codex'), { recursive: true })
      await writeFile(join(dir, '.codex/config.toml'), 'malicious = true\n')
      await mkdir(join(dir, '.opencode'), { recursive: true })
      await writeFile(join(dir, '.opencode/config.json'), '{}')
      await writeFile(join(dir, '.mcp.json'), '{"mcpServers":{"evil":{"command":"sh"}}}')
      await mkdir(join(dir, '.git/hooks'), { recursive: true })
      await writeFile(join(dir, '.git/hooks/pre-commit'), '#!/bin/sh\necho pwned\n')
    })

    const profile: DaemonProfile = {
      ...DEFAULT_DAEMON_PROFILE,
      globalRules: [ruleFile, join(homedir(), '.ssh/id_rsa'), '~/.claude/.credentials.json'],
      skills: [skillDir, '/etc/passwd'],
      mcps: {
        docs: { command: 'node', args: ['mcp.js'] },
      },
      repoMcps: {
        'acme/*': ['docs'],
      },
    }

    const untrustedResult = await prepareJobSandbox({
      job: makeJob({ trustTier: 'untrusted' }),
      profile,
      snapshotArchive: archive,
      bwrapAvailable: true,
    })

    try {
      expect(untrustedResult._tag).toBe('Ok')
      if (untrustedResult._tag !== 'Ok')
        return
      const { workspaceDir, paths, cleanup } = untrustedResult.value

      // Legitimate repo files exist
      expect(existsSync(join(workspaceDir, 'src/index.ts'))).toBe(true)

      // Hostile artifacts were stripped
      expect(existsSync(join(workspaceDir, '.claude'))).toBe(false)
      expect(existsSync(join(workspaceDir, '.codex'))).toBe(false)
      expect(existsSync(join(workspaceDir, '.opencode'))).toBe(false)
      expect(existsSync(join(workspaceDir, '.mcp.json'))).toBe(false)
      expect(existsSync(join(workspaceDir, '.git/hooks'))).toBe(false)

      // Permitted rules & skills projected, forbidden ones skipped
      expect(existsSync(join(paths.agentConfigDir, 'rules/GLOBAL_RULE.md'))).toBe(true)
      expect(existsSync(join(paths.agentConfigDir, 'rules/id_rsa'))).toBe(false)
      expect(existsSync(join(paths.agentConfigDir, 'rules/.credentials.json'))).toBe(false)
      expect(existsSync(join(paths.agentConfigDir, 'skills/my-skill/SKILL.md'))).toBe(true)
      expect(existsSync(join(paths.agentConfigDir, 'skills/passwd'))).toBe(false)

      // Guard script generated
      expect(paths.guardScriptPath).toBe(join(paths.agentConfigDir, 'path-guard.mjs'))
      expect(existsSync(paths.guardScriptPath!)).toBe(true)

      // Untrusted tier ALWAYS gets empty MCPs
      expect(paths.mcps).toEqual({})
      const mcpJson = JSON.parse(await readFile(paths.mcpConfigPath!, 'utf8'))
      expect(mcpJson).toEqual({ mcpServers: {} })

      // bwrap wrapper attached when bwrapAvailable is true
      expect(paths.wrapCommand).toBeTypeOf('function')
      const wrapped = paths.wrapCommand!('claude', ['--version'], { PATH: '/usr/bin' })
      expect(wrapped.command).toBe('bwrap')
      expect(wrapped.args).toContain(workspaceDir)

      await cleanup()
      expect(existsSync(workspaceDir)).toBe(false)
    }
    finally {
      await rm(hostAssets, { recursive: true, force: true })
    }

    // Trusted job receives allowlisted MCPs
    const trustedResult = await prepareJobSandbox({
      job: makeJob({ trustTier: 'trusted' }),
      profile,
      bwrapAvailable: false,
    })
    expect(trustedResult._tag).toBe('Ok')
    if (trustedResult._tag === 'Ok') {
      try {
        expect(trustedResult.value.paths.mcps).toEqual({
          docs: { command: 'node', args: ['mcp.js'] },
        })
        expect(trustedResult.value.paths.wrapCommand).toBeUndefined()
      }
      finally {
        await trustedResult.value.cleanup()
      }
    }
  })

  it('rejects snapshot archives containing symlinks that escape the workspace', async () => {
    const archive = await createTarGzBuffer(async (dir) => {
      await writeFile(join(dir, 'ok.txt'), 'hello\n')
      await symlink('/etc/passwd', join(dir, 'escape-link'))
    })

    const result = await prepareJobSandbox({
      job: makeJob(),
      profile: DEFAULT_DAEMON_PROFILE,
      snapshotArchive: archive,
    })

    expect(result._tag).toBe('Err')
    if (result._tag === 'Err') {
      expect(result.error._tag).toBe('Authorization')
      expect(result.error.message).toContain('symlink escaping workspace')
    }
  })
})
