import type { Capability, RepositoryPolicy, RepositoryRef, Result, WorkflowDefinition } from './types.ts'
import { createPrivateKey } from 'node:crypto'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { parseDocument, stringify } from 'yaml'
import { createGitHubAppAuth, createGitHubClient } from './github.ts'
import { err, ok } from './types.ts'
import { parseWorkflow } from './workflow.ts'

export type PresetName = 'adversarial-review' | 'change-summary' | 'scoped-repair' | 'conflict-resolution'
export type ProofMode = 'off' | 'node-permission' | 'bwrap'

export type WorkflowSource
  = | { _tag: 'Presets', presets: PresetName[] }
    | { _tag: 'Inline', definitions: WorkflowDefinition[] }
    | { _tag: 'Repository', path: string }

export interface RepositoryExecutionConfig {
  proofMode: ProofMode
  allowWrite: boolean
  maxRepairRounds: number
  checkCommand?: string[]
}

export interface ConfiguredRepository extends RepositoryRef {
  policy: RepositoryPolicy
  workflowSource: WorkflowSource
  checkout?: string
  execution?: RepositoryExecutionConfig
}

export type ProviderConfiguration
  = | { _tag: 'OpenAICompatible', baseUrl: string, model: string, apiKeyEnv: string, timeoutMs: number, maxResponseBytes: number, maxInputCharacters: number }
    | { _tag: 'Claude', model: string, command: string, timeoutMs: number, maxResponseBytes: number, maxInputBytes: number }
    | { _tag: 'Acp', command: string, args: string[], model?: string, timeoutMs: number, maxResponseBytes: number, maxInputBytes: number, allowTools: boolean }

export type InitialProviderConfiguration
  = | { _tag: 'OpenAICompatible', model: string, baseUrl?: string }
    | { _tag: 'Claude', model: string }
    | { _tag: 'Acp', command: string, args?: string[], model?: string }

export type InitialRepositoryIdentity
  = | { _tag: 'Discover' }
    | { _tag: 'Explicit', repositoryId: number, installationId: number }

export interface OperatorConfig {
  version: 1
  stateDir: string
  host: string
  port: number
  handle: string
  github: { appId: string, privateKeyEnv: string, webhookSecretEnv: string, apiUrl: string }
  provider: ProviderConfiguration
  repositories: ConfiguredRepository[]
  pollIntervalMs: number
  limits: { bodyBytes: number, requestsPerMinute: number, concurrency: number }
}

export interface ConfigContext {
  configDir: string
  env?: NodeJS.ProcessEnv
  home?: string
}

export interface SecretValues {
  privateKey: string
  webhookSecret: string | null
  apiKey: string | null
}

const defaultCapabilities: Capability[] = ['repository:read', 'agent:invoke', 'github:comment', 'github:review', 'github:check']
const readCapabilities = new Set<Capability>(defaultCapabilities)
const elevatedCapabilities = new Set<Capability>(['process:execute', 'repository:write', 'github:merge'])
const allSupportedPresets = ['adversarial-review', 'change-summary', 'scoped-repair', 'conflict-resolution'] as const
const invalid = (message: string): Result<never> => err({ _tag: 'Configuration', message })
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 2048
const integer = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
const envName = (value: unknown): value is string => typeof value === 'string' && /^[A-Z_][A-Z0-9_]{0,127}$/.test(value)
const keys = (input: Record<string, unknown>, allowed: string[]): string | undefined => Object.keys(input).find(key => !allowed.includes(key))
const parseUrl = (value: unknown): URL | null => typeof value === 'string' ? URL.parse(value) : null

export function resolvePaths(options: { env?: NodeJS.ProcessEnv, home?: string } = {}): { configPath: string, stateDir: string } {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const configHome = env.XDG_CONFIG_HOME || join(home, '.config')
  const stateHome = env.XDG_STATE_HOME || join(home, '.local', 'state')
  if (!isAbsolute(home) || !isAbsolute(configHome) || !isAbsolute(stateHome))
    throw new Error('Home and XDG paths must be absolute.')
  return { configPath: join(configHome, 'octorun', 'config.yaml'), stateDir: join(stateHome, 'octorun') }
}

function parseSource(value: unknown): Result<WorkflowSource> {
  if (value === undefined)
    return ok({ _tag: 'Presets', presets: ['adversarial-review'] })
  if (!record(value))
    return invalid('workflowSource must select Presets, Inline, or Repository.')
  if (value._tag === 'Presets') {
    const unknown = keys(value, ['_tag', 'presets'])
    if (unknown || !Array.isArray(value.presets) || value.presets.length < 1 || value.presets.some(item => !(allSupportedPresets as readonly string[]).includes(item)))
      return invalid('workflowSource.presets must contain supported presets.')
    return ok({ _tag: 'Presets', presets: [...new Set(value.presets)] as PresetName[] })
  }
  if (value._tag === 'Repository') {
    if (keys(value, ['_tag', 'path']) || !text(value.path) || !/^\.github\/[\w./-]+\.ya?ml$/.test(value.path) || value.path.split('/').some(part => part === '..' || part === '.'))
      return invalid('workflowSource.path must name a YAML file inside .github/.')
    return ok({ _tag: 'Repository', path: value.path })
  }
  if (value._tag === 'Inline') {
    if (keys(value, ['_tag', 'definitions']) || !Array.isArray(value.definitions) || value.definitions.length < 1 || value.definitions.length > 100)
      return invalid('workflowSource.definitions must contain one to 100 workflows.')
    const definitions: WorkflowDefinition[] = []
    for (const definition of value.definitions) {
      const parsed = parseWorkflow(definition)
      if (parsed._tag === 'Err')
        return parsed
      if (definitions.some(item => item.id === parsed.value.id))
        return invalid('workflowSource.definitions contains a duplicate workflow ID.')
      definitions.push(parsed.value)
    }
    return ok({ _tag: 'Inline', definitions })
  }
  return invalid('workflowSource must select Presets, Inline, or Repository.')
}

function parseExecution(value: unknown): Result<RepositoryExecutionConfig> {
  if (!record(value))
    return invalid('Repository execution must be an object.')
  const unknown = keys(value, ['proofMode', 'allowWrite', 'maxRepairRounds', 'checkCommand'])
  if (unknown)
    return invalid(`Unknown execution setting: ${unknown}.`)
  const proofMode = value.proofMode ?? 'off'
  if (typeof proofMode !== 'string' || !['off', 'node-permission', 'bwrap'].includes(proofMode))
    return invalid('execution.proofMode must be off, node-permission, or bwrap.')
  const allowWrite = value.allowWrite ?? false
  if (typeof allowWrite !== 'boolean')
    return invalid('execution.allowWrite must be a boolean.')
  const maxRepairRounds = value.maxRepairRounds ?? 3
  if (!integer(maxRepairRounds, 1, 3))
    return invalid('execution.maxRepairRounds must be between 1 and 3.')
  let checkCommand: string[] | undefined
  if (value.checkCommand !== undefined) {
    if (!Array.isArray(value.checkCommand) || value.checkCommand.length < 1 || value.checkCommand.length > 32
      || value.checkCommand.some(part => !text(part) || part.includes('\0'))) {
      return invalid('execution.checkCommand must be a non-empty array of command arguments.')
    }
    checkCommand = value.checkCommand as string[]
  }
  return ok({
    proofMode: proofMode as ProofMode,
    allowWrite,
    maxRepairRounds,
    ...(checkCommand === undefined ? {} : { checkCommand }),
  })
}

function parseRepository(value: unknown): Result<ConfiguredRepository> {
  if (!record(value))
    return invalid('Each repositories entry must be an object.')
  const unknown = keys(value, ['id', 'installationId', 'fullName', 'policy', 'workflowSource', 'checkout', 'execution'])
  if (unknown)
    return invalid(`Unknown repository setting: ${unknown}.`)
  if (!integer(value.id, 1, Number.MAX_SAFE_INTEGER) || !integer(value.installationId, 1, Number.MAX_SAFE_INTEGER))
    return invalid('Repository id and installationId must be positive integers.')
  if (!text(value.fullName) || !/^[\w.-]+\/[\w.-]+$/.test(value.fullName) || value.fullName.split('/').some(part => part === '.' || part === '..'))
    return invalid('Repository fullName must use owner/repository.')
  let checkout: string | undefined
  if (value.checkout !== undefined) {
    if (!text(value.checkout) || value.checkout.includes('\0') || !isAbsolute(value.checkout))
      return invalid('Repository checkout must be an absolute path.')
    checkout = resolve(value.checkout)
  }
  let execution: RepositoryExecutionConfig | undefined
  if (value.execution !== undefined) {
    const parsedExec = parseExecution(value.execution)
    if (parsedExec._tag === 'Err')
      return parsedExec
    execution = parsedExec.value
  }
  const policy = value.policy ?? { enabled: true, capabilities: defaultCapabilities, maxConcurrency: 1 }
  if (!record(policy) || keys(policy, ['enabled', 'capabilities', 'maxConcurrency']) || typeof policy.enabled !== 'boolean' || !integer(policy.maxConcurrency, 1, 100))
    return invalid('Repository policy needs enabled, capabilities, and maxConcurrency.')
  if (!Array.isArray(policy.capabilities) || policy.capabilities.some(item => typeof item !== 'string' || (!readCapabilities.has(item as Capability) && !elevatedCapabilities.has(item as Capability))))
    return invalid('Repository policy capabilities support read, agent, comment, review, check, execute, write, and merge operations only.')
  const uniqueCapabilities = [...new Set(policy.capabilities)] as Capability[]
  if (uniqueCapabilities.includes('repository:write') && (!checkout || execution?.allowWrite !== true))
    return invalid('Repository policy capabilities require a checkout and execution.allowWrite: true to enable repository:write.')
  if (uniqueCapabilities.includes('process:execute') && !checkout)
    return invalid('Repository policy capabilities require a checkout to enable process:execute.')
  const source = parseSource(value.workflowSource)
  if (source._tag === 'Err')
    return source
  return ok({
    id: value.id,
    installationId: value.installationId,
    fullName: value.fullName,
    policy: { enabled: policy.enabled, capabilities: uniqueCapabilities, maxConcurrency: policy.maxConcurrency },
    workflowSource: source.value,
    ...(checkout === undefined ? {} : { checkout }),
    ...(execution === undefined ? {} : { execution }),
  })
}

function parseProvider(provider: unknown): Result<ProviderConfiguration> {
  if (!record(provider) || typeof provider._tag !== 'string' || !['OpenAICompatible', 'Claude', 'Acp'].includes(provider._tag))
    return invalid('provider._tag must select OpenAICompatible, Claude, or Acp.')
  const shared = ['_tag', 'model', 'timeoutMs', 'maxResponseBytes']
  const extra = provider._tag === 'Claude'
    ? ['command', 'maxInputBytes']
    : provider._tag === 'Acp'
      ? ['command', 'args', 'maxInputBytes', 'allowTools']
      : ['baseUrl', 'apiKeyEnv', 'maxInputCharacters']
  const unknown = keys(provider, [...shared, ...extra])
  if (unknown)
    return invalid(`Unknown provider setting: ${unknown}. Use settings for the selected provider.`)
  const timeoutMs = provider.timeoutMs ?? (provider._tag === 'OpenAICompatible' ? 120000 : 180000)
  const maxResponseBytes = provider.maxResponseBytes ?? 2097152
  if (!integer(timeoutMs, 100, 900000) || !integer(maxResponseBytes, 1024, 4194304))
    return invalid('Provider limits exceed the supported timeout or response bounds.')
  if (provider._tag === 'Acp') {
    const command = provider.command
    if (!text(command) || command.includes('\0') || (/[/\\]/.test(command) && !isAbsolute(command)))
      return invalid('Acp needs a valid executable command.')
    const args = provider.args ?? []
    if (!Array.isArray(args) || args.length > 32 || args.some(item => !text(item) || item.includes('\0')))
      return invalid('Acp args must be an array of up to 32 command arguments.')
    const maxInputBytes = provider.maxInputBytes ?? 262144
    if (!integer(maxInputBytes, 1024, 1048576))
      return invalid('Acp input limits must be between 1024 and 1048576 bytes.')
    const allowTools = provider.allowTools ?? false
    if (typeof allowTools !== 'boolean')
      return invalid('Acp allowTools must be a boolean.')
    let model: string | undefined
    if (provider.model !== undefined) {
      if (!text(provider.model) || !provider.model.trim() || provider.model.length > 200)
        return invalid('provider.model must name a model with at most 200 characters.')
      model = provider.model.trim()
    }
    return ok({ _tag: 'Acp', command, args: args as string[], ...(model === undefined ? {} : { model }), timeoutMs, maxResponseBytes, maxInputBytes, allowTools })
  }
  const model = provider.model ?? (provider._tag === 'Claude' ? 'claude-opus-5-5' : undefined)
  if (!text(model) || !model.trim() || model.length > 200)
    return invalid('provider.model must name a model with at most 200 characters.')
  if (provider._tag === 'Claude') {
    const command = provider.command ?? 'claude'
    const maxInputBytes = provider.maxInputBytes ?? 262144
    if (!text(command) || command.includes('\0') || (/[/\\]/.test(command) && !isAbsolute(command)) || !/^\w[\w.:/-]{0,199}$/.test(model))
      return invalid('Claude needs a valid executable and model.')
    if (!integer(maxInputBytes, 1024, 1048576))
      return invalid('Claude input limits must be between 1024 and 1048576 bytes.')
    return ok({ _tag: 'Claude', model, command, timeoutMs, maxResponseBytes, maxInputBytes })
  }
  const baseUrl = parseUrl(provider.baseUrl)
  if (!baseUrl || (baseUrl.protocol !== 'https:' && !(baseUrl.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(baseUrl.hostname))) || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash)
    return invalid('provider.baseUrl must use HTTPS, or HTTP on localhost, without credentials or query parameters.')
  if (!envName(provider.apiKeyEnv))
    return invalid('provider.apiKeyEnv must name an environment variable.')
  const maxInputCharacters = provider.maxInputCharacters ?? 200000
  if (!integer(maxInputCharacters, 1024, 1048576))
    return invalid('Provider limits exceed the supported input bounds.')
  return ok({ _tag: 'OpenAICompatible', baseUrl: baseUrl.href.replace(/\/$/, ''), model, apiKeyEnv: provider.apiKeyEnv, timeoutMs, maxResponseBytes, maxInputCharacters })
}

export function parseConfig(input: unknown, context: ConfigContext): Result<OperatorConfig> {
  if (!record(input))
    return invalid('Configuration must be an object.')
  const unknown = keys(input, ['version', 'stateDir', 'host', 'port', 'handle', 'github', 'provider', 'repositories', 'pollIntervalMs', 'limits'])
  if (unknown)
    return invalid(`Unknown configuration setting: ${unknown}.`)
  if (input.version !== 1)
    return invalid('Configuration version must be 1.')
  const github = input.github
  if (!record(github))
    return invalid('github must define the App ID and secret environment names.')
  const githubUnknown = keys(github, ['appId', 'privateKeyEnv', 'webhookSecretEnv', 'apiUrl'])
  if (githubUnknown)
    return invalid(`Unknown github setting: ${githubUnknown}. Store secrets in environment variables.`)
  if (!text(github.appId) || !/^\d+$/.test(github.appId) || !integer(Number(github.appId), 1, Number.MAX_SAFE_INTEGER))
    return invalid('github.appId must be a positive safe integer written as a string.')
  if (!envName(github.privateKeyEnv) || !envName(github.webhookSecretEnv))
    return invalid('github secret references must name environment variables.')
  const apiUrl = github.apiUrl ?? 'https://api.github.com'
  const parsedApi = parseUrl(apiUrl)
  if (!parsedApi || parsedApi.protocol !== 'https:' || parsedApi.username || parsedApi.password || parsedApi.search || parsedApi.hash)
    return invalid('github.apiUrl must use HTTPS without credentials or query parameters.')
  const provider = parseProvider(input.provider)
  if (provider._tag === 'Err')
    return provider
  const host = input.host ?? '127.0.0.1'
  const port = input.port ?? 3333
  const handle = input.handle ?? 'octorun'
  const pollIntervalMs = input.pollIntervalMs ?? 60000
  if (!text(host) || /[\s/\\]/.test(host) || !integer(port, 0, 65535))
    return invalid('host and port must identify a valid HTTP address.')
  if (!text(handle) || !/^[\w-]{1,100}$/.test(handle))
    return invalid('handle must contain letters, digits, underscores, or hyphens.')
  if (!integer(pollIntervalMs, 0, 86400000) || (pollIntervalMs > 0 && pollIntervalMs < 1000))
    return invalid('pollIntervalMs must be zero or at least 1000 milliseconds.')
  const limits = input.limits ?? {}
  if (!record(limits) || keys(limits, ['bodyBytes', 'requestsPerMinute', 'concurrency']))
    return invalid('limits supports bodyBytes, requestsPerMinute, and concurrency.')
  const bodyBytes = limits.bodyBytes ?? 2097152
  const requestsPerMinute = limits.requestsPerMinute ?? 300
  const concurrency = limits.concurrency ?? 2
  if (!integer(bodyBytes, 1024, 26214400) || !integer(requestsPerMinute, 1, 100000) || !integer(concurrency, 1, 100))
    return invalid('Request and concurrency limits exceed supported bounds.')
  if (!Array.isArray(input.repositories) || input.repositories.length < 1 || input.repositories.length > 10000)
    return invalid('repositories must contain one to 10000 explicit App repository mappings.')
  const repositories: ConfiguredRepository[] = []
  for (const value of input.repositories) {
    const repository = parseRepository(value)
    if (repository._tag === 'Err')
      return repository
    if (repositories.some(item => item.id === repository.value.id || item.fullName.toLowerCase() === repository.value.fullName.toLowerCase()))
      return invalid('repositories contains a duplicate ID or fullName.')
    repositories.push(repository.value)
  }
  if (input.stateDir !== undefined && !text(input.stateDir))
    return invalid('stateDir must be an absolute or configuration-relative path.')
  const stateDir = input.stateDir === undefined
    ? resolvePaths({ env: context.env ?? process.env, home: context.home ?? homedir() }).stateDir
    : resolve(context.configDir, input.stateDir)
  if (stateDir === parse(stateDir).root || stateDir === (context.home ?? homedir()))
    return invalid('stateDir must use a dedicated directory beneath the root or home directory.')
  return ok({
    version: 1,
    stateDir,
    host,
    port,
    handle,
    github: { appId: github.appId, privateKeyEnv: github.privateKeyEnv, webhookSecretEnv: github.webhookSecretEnv, apiUrl: parsedApi.href.replace(/\/$/, '') },
    provider: provider.value,
    repositories,
    pollIntervalMs,
    limits: { bodyBytes, requestsPerMinute, concurrency },
  })
}

export async function readConfig(options: { path?: string, env?: NodeJS.ProcessEnv, home?: string } = {}): Promise<Result<OperatorConfig>> {
  const path = options.path ?? resolvePaths(options).configPath
  const contents = await readFile(path, 'utf8').then(ok).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      return invalid('Configuration was not found. Run octorun init with your App and repository IDs.')
    throw error
  })
  if (contents._tag === 'Err')
    return contents
  if (Buffer.byteLength(contents.value) > 1048576)
    return invalid('Configuration exceeds the one MiB limit.')
  const document = parseDocument(contents.value, { strict: true, uniqueKeys: true })
  if (document.errors.length > 0)
    return invalid('Configuration contains invalid YAML or duplicate keys. Check the file syntax.')
  const value = await Promise.resolve().then(() => ok(document.toJS({ maxAliasCount: 0 }) as unknown)).catch(() => invalid('Configuration cannot use YAML aliases. Replace aliases with explicit values.'))
  if (value._tag === 'Err')
    return value
  return parseConfig(value.value, { configDir: dirname(resolve(path)), env: options.env ?? process.env, home: options.home ?? homedir() })
}

export function resolveSecrets(config: OperatorConfig, env: NodeJS.ProcessEnv = process.env, options: { requireWebhook?: boolean, requireProvider?: boolean } = {}): Result<SecretValues> {
  const references = [config.github.privateKeyEnv]
  if (options.requireProvider !== false && config.provider._tag === 'OpenAICompatible')
    references.push(config.provider.apiKeyEnv)
  if (options.requireWebhook)
    references.push(config.github.webhookSecretEnv)
  for (const name of references) {
    if (!env[name]?.trim())
      return invalid(`Set ${name} before starting Octorun.`)
  }
  const webhookSecret = env[config.github.webhookSecretEnv]?.trim() || null
  if (webhookSecret !== null && webhookSecret.length < 16)
    return invalid(`Set ${config.github.webhookSecretEnv} to at least 16 characters.`)
  return ok({ privateKey: env[config.github.privateKeyEnv]!, apiKey: options.requireProvider === false || config.provider._tag !== 'OpenAICompatible' ? null : env[config.provider.apiKeyEnv]!, webhookSecret })
}

export async function initConfig(options: { path: string, repository: string, identity: InitialRepositoryIdentity, appId: string, provider: InitialProviderConfiguration }, dependencies: { env?: NodeJS.ProcessEnv, fetch?: typeof globalThis.fetch } = {}): Promise<Result<{ path: string }>> {
  const exists = await lstat(options.path).then(() => true).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      return false
    throw error
  })
  if (exists)
    return invalid('Configuration already exists. Choose another --output path.')
  const raw = {
    version: 1,
    github: { appId: options.appId, privateKeyEnv: 'OCTORUN_GITHUB_PRIVATE_KEY', webhookSecretEnv: 'OCTORUN_WEBHOOK_SECRET' },
    provider: options.provider._tag === 'Claude' || options.provider._tag === 'Acp'
      ? options.provider
      : { _tag: 'OpenAICompatible', baseUrl: options.provider.baseUrl ?? 'https://api.openai.com/v1', model: options.provider.model, apiKeyEnv: 'OCTORUN_API_KEY' },
    repositories: [{ id: options.identity._tag === 'Explicit' ? options.identity.repositoryId : 1, fullName: options.repository, installationId: options.identity._tag === 'Explicit' ? options.identity.installationId : 1 }],
  }
  const parsed = parseConfig(raw, { configDir: dirname(resolve(options.path)) })
  if (parsed._tag === 'Err')
    return parsed
  if (options.identity._tag === 'Discover') {
    const privateKey = (dependencies.env ?? process.env).OCTORUN_GITHUB_PRIVATE_KEY
    if (!privateKey?.trim())
      return invalid('Set OCTORUN_GITHUB_PRIVATE_KEY before discovering repository IDs. For offline setup, provide both numeric IDs.')
    const key = await Promise.resolve().then(() => createPrivateKey(privateKey)).then(ok).catch(() => invalid('GitHub App authentication failed. Check --app-id and OCTORUN_GITHUB_PRIVATE_KEY.'))
    if (key._tag === 'Err')
      return key
    if (key.value.asymmetricKeyType !== 'rsa')
      return invalid('GitHub App authentication needs an RSA private key. Check OCTORUN_GITHUB_PRIVATE_KEY.')
    const fetch = dependencies.fetch ?? globalThis.fetch
    const auth = createGitHubAppAuth({ appId: Number(options.appId), privateKey, fetch })
    const identity = await auth.identity()
    if (identity._tag === 'Err')
      return identity
    const discovered = await createGitHubClient({ auth, fetch }).repository(options.repository)
    if (discovered._tag === 'Err')
      return discovered
    if (discovered.value.archived)
      return invalid('This repository is archived. Choose an active repository before running Octorun.')
    raw.repositories = [{ id: discovered.value.ref.id, fullName: discovered.value.ref.fullName, installationId: discovered.value.ref.installationId }]
  }
  await mkdir(dirname(resolve(options.path)), { recursive: true, mode: 0o700 })
  return writeFile(options.path, stringify(raw), { mode: 0o600, flag: 'wx' }).then(() => ok({ path: resolve(options.path) })).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST')
      return invalid('Configuration already exists. Choose another --output path.')
    throw error
  })
}
