import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { runCli } from '../src/cli.ts'
import { FLEET_NEEDS_YOU_MARKER } from '../src/repo-policy.ts'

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
  it('writes a valid zero-touch workflow with secrets: inherit on pulld init', async () => {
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
    expect(workflowText).toContain('secrets: inherit')

    const parsed = parseYaml(workflowText) as { jobs?: { pulld?: { uses?: string, secrets?: string } } }
    expect(parsed.jobs?.pulld?.uses).toBe('harlan-zw/pulld/.github/workflows/pulld.yml@v0')
    expect(parsed.jobs?.pulld?.secrets).toBe('inherit')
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
