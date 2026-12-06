import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { checkClaudeAuthentication, claudeEnvironment } from '../src/drivers/index.ts'

const roots: string[] = []
const fixture = fileURLToPath(new URL('./fixtures/claude-environment.ts', import.meta.url))
const controllerVariables = [
  'PULLD_GITHUB_PRIVATE_KEY',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'APP_KEY',
  'PULLD_API_KEY',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'LC_CONTROLLER_SECRET',
]

afterEach(async () => {
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'pulld-claude-env-'))
  roots.push(root)
  const record = join(root, 'environment.json')
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    PATH: '/usr/bin:/bin',
    CLAUDE_CONFIG_DIR: join(root, 'claude-profile'),
    XDG_CONFIG_HOME: join(root, 'configuration'),
    LANG: 'en_AU.UTF-8',
    LC_CTYPE: 'en_AU.UTF-8',
    HTTPS_PROXY: 'http://proxy.example.test:8080',
    no_proxy: 'localhost',
    NODE_EXTRA_CA_CERTS: '',
    ...Object.fromEntries(controllerVariables.map(key => [key, `synthetic-${key}`])),
    NODE_OPTIONS: '--no-warnings',
    LD_PRELOAD: '',
  }
  return { root, record, env }
}

it('keeps controller credentials and backend overrides out of isolated Claude environments', async () => {
  const test = await setup()
  const isolated = claudeEnvironment(test.env)
  expect(isolated).toMatchObject({
    HOME: test.root,
    PATH: test.env.PATH,
    CLAUDE_CONFIG_DIR: test.env.CLAUDE_CONFIG_DIR,
    XDG_CONFIG_HOME: test.env.XDG_CONFIG_HOME,
    LANG: test.env.LANG,
    LC_CTYPE: test.env.LC_CTYPE,
    HTTPS_PROXY: test.env.HTTPS_PROXY,
    no_proxy: 'localhost',
  })
  for (const key of controllerVariables)
    expect(isolated[key], key).toBeUndefined()
})

it('checks stored Claude login with the same isolated environment', async () => {
  const test = await setup()
  expect(await checkClaudeAuthentication({ command: process.execPath, args: [fixture, test.record], env: test.env })).toEqual({ _tag: 'Ok', value: { authenticated: true } })
  const boundary = JSON.parse(await readFile(test.record, 'utf8'))
  expect(boundary.cwd).toBe(test.root)
  expect(boundary.env).toMatchObject({ HOME: test.root, CLAUDE_CONFIG_DIR: test.env.CLAUDE_CONFIG_DIR, HTTPS_PROXY: test.env.HTTPS_PROXY })
  for (const key of controllerVariables)
    expect(boundary.env[key], key).toBeUndefined()
})

it('returns a detached environment snapshot immune to later controller mutation', async () => {
  const test = await setup()
  const pinned = claudeEnvironment(test.env)
  test.env.HOME = '/changed/controller/home'
  test.env.HTTPS_PROXY = 'http://changed.example.test:8080'
  expect(pinned.HOME).toBe(test.root)
  expect(pinned.HTTPS_PROXY).toBe('http://proxy.example.test:8080')
})
