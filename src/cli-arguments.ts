import type { RelayMode } from './action.ts'
import type { BridgeProviderKind } from './bridge-protocol.ts'
import type { InitialProviderConfiguration, InitialRepositoryIdentity, ProofMode } from './config.ts'
import type { LocalAgentKind } from './local-agents.ts'
import type { ModelTier } from './model-tier.ts'
import type { GitHubActionWorkflowMode } from './setup.ts'
import type { Result } from './types.ts'
import { parseModelTier } from './model-tier.ts'
import { err, ok } from './types.ts'

interface CommonOptions { configPath?: string, json: boolean }
export type CliCommand = CommonOptions & (
  | { _tag: 'Help' | 'Version' | 'Validate' | 'Configuration' | 'Status' | 'Serve' | 'Drain' }
  | { _tag: 'Doctor', online: boolean }
  | { _tag: 'Init', output?: string, repository: string, identity: InitialRepositoryIdentity, appId: string, provider: InitialProviderConfiguration }
  | { _tag: 'InitManifest', appName?: string, org?: string, webhookUrl?: string, enableWrite: boolean, output?: string }
  | { _tag: 'Poll', backfill: boolean }
  | { _tag: 'Run' | 'Plan', repository: string, number: number, workflow?: string, requestId?: string }
  | { _tag: 'Inspect', runId?: string }
  | { _tag: 'Logs', runId?: string, limit: number }
  | { _tag: 'Cancel', runId: string }
  | { _tag: 'Pause' | 'Resume', scope: { _tag: 'Controller' } | { _tag: 'Repository', repository: string, targetKey: string | null, number?: number } }
  | { _tag: 'Backup', destination: string }
  | { _tag: 'Restore', source: string }
  | { _tag: 'Prune', before: string }
  | { _tag: 'Action', dryRun: boolean, failOnActionable: boolean, proofMode: ProofMode, outputFile?: string, publishFile?: string, relayUrl?: string, relayMode?: RelayMode }
  | { _tag: 'Bridge', relayUrl: string, provider?: BridgeProviderKind, providers?: BridgeProviderKind[], noChatProxy: boolean, model?: string, modelTier?: ModelTier, command?: string, baseUrl?: string, workerId?: string, concurrency?: number }
  | { _tag: 'Relay', host?: string, port?: number, waitMs?: number, fallbackUrl?: string, fallbackModel?: string }
  | { _tag: 'Setup', mode?: GitHubActionWorkflowMode, relayUrl?: string, repository?: string, model?: string, modelTier?: ModelTier, baseUrl?: string, proofMode?: ProofMode, envFile?: string, workflowFile?: string, writeEnv: boolean, writeWorkflow: boolean }
  | { _tag: 'Auth', agent?: LocalAgentKind }
  | { _tag: 'Bench', suite: string, provider: 'http' | 'claude' | 'acp', model?: string, modelTier?: ModelTier, command?: string, baseUrl?: string, markdown: boolean }
  | { _tag: 'Models', query?: string }
)

const failure = (message: string): Result<never> => err({ _tag: 'Configuration', message })
const valueOptions = new Set(['config', 'output', 'repository', 'repository-id', 'installation-id', 'app-id', 'provider', 'providers', 'model', 'model-tier', 'base-url', 'command', 'pr', 'workflow', 'request-id', 'backfill', 'run', 'limit', 'target', 'before', 'suite', 'query', 'app-name', 'org', 'webhook-url', 'proof-mode', 'output-file', 'publish-file', 'relay-url', 'relay-mode', 'relay', 'worker-id', 'concurrency', 'host', 'port', 'wait-ms', 'fallback-url', 'fallback-model', 'mode', 'env-file', 'workflow-file'])
const booleanOptions = new Set(['json', 'help', 'version', 'online', 'manifest', 'enable-write', 'dry-run', 'fail-on-actionable', 'markdown', 'no-chat-proxy', 'write-env', 'write-workflow'])
const number = (value: string | undefined): number | null => value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null
const nonNegativeNumber = (value: string | undefined): number | null => value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null

export function parseCliArguments(args: string[]): Result<CliCommand> {
  args = args.map(argument => argument === '-h' ? '--help' : argument === '-v' ? '--version' : argument === '-c' ? '--config' : argument)
  const values: Record<string, string> = {}
  const flags = new Set<string>()
  const positionals: string[] = []
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!
    if (!argument.startsWith('--')) {
      positionals.push(argument)
      continue
    }
    const split = argument.indexOf('=')
    const key = argument.slice(2, split < 0 ? undefined : split)
    if (flags.has(key) || values[key] !== undefined)
      return failure(`Option --${key} was repeated.`)
    if (booleanOptions.has(key)) {
      if (split >= 0)
        return failure(`Option --${key} does not take a value.`)
      flags.add(key)
      continue
    }
    if (!valueOptions.has(key))
      return failure(`Unknown option --${key}. Run octorun help for supported commands.`)
    const value = split < 0 ? args[++index] : argument.slice(split + 1)
    if (!value || value.startsWith('--'))
      return failure(`Option --${key} needs a value.`)
    values[key] = value
  }
  const common: CommonOptions = { ...(values.config ? { configPath: values.config } : {}), json: flags.has('json') }
  if (flags.has('help') || positionals[0] === 'help' || args.length === 0)
    return ok({ ...common, _tag: 'Help' })
  if (flags.has('version') || positionals[0] === 'version')
    return ok({ ...common, _tag: 'Version' })
  let command = positionals.shift()
  if (command === 'config' && positionals[0] === 'validate') {
    command = 'validate'
    positionals.shift()
  }
  const allowed: Record<string, string[]> = {
    init: ['output', 'repository', 'repository-id', 'installation-id', 'app-id', 'provider', 'model', 'base-url', 'command', 'manifest', 'app-name', 'org', 'webhook-url', 'enable-write'],
    validate: [],
    config: [],
    doctor: ['online'],
    serve: [],
    status: [],
    poll: ['backfill'],
    run: ['repository', 'pr', 'workflow', 'request-id'],
    plan: ['repository', 'pr', 'workflow', 'request-id'],
    inspect: ['run'],
    logs: ['run', 'limit'],
    cancel: ['run'],
    pause: ['repository', 'target', 'pr'],
    resume: ['repository', 'target', 'pr'],
    backup: [],
    restore: [],
    drain: [],
    prune: ['before'],
    action: ['dry-run', 'fail-on-actionable', 'proof-mode', 'output-file', 'publish-file', 'relay-url', 'relay-mode'],
    bridge: ['relay', 'provider', 'providers', 'no-chat-proxy', 'model', 'model-tier', 'command', 'base-url', 'worker-id', 'concurrency'],
    relay: ['host', 'port', 'wait-ms', 'fallback-url', 'fallback-model'],
    setup: ['mode', 'relay', 'repository', 'model', 'model-tier', 'base-url', 'proof-mode', 'env-file', 'workflow-file', 'write-env', 'write-workflow'],
    auth: [],
    bench: ['suite', 'provider', 'model', 'model-tier', 'command', 'base-url', 'markdown'],
    models: ['query'],
  }
  if (!command || !allowed[command])
    return failure('Unknown command. Run octorun help for supported commands.')
  const unexpected = [...Object.keys(values), ...flags].find(key => !['config', 'json'].includes(key) && !allowed[command]!.includes(key))
  if (unexpected)
    return failure(`Option --${unexpected} does not apply to ${command}.`)
  const positional = positionals.shift()
  if (positionals.length > 0 || (positional && !['inspect', 'logs', 'cancel', 'backup', 'restore', 'models', 'auth'].includes(command)))
    return failure(`Unexpected argument for ${command}. Run octorun help for its syntax.`)
  if (command === 'init') {
    if (flags.has('manifest')) {
      return ok({
        ...common,
        _tag: 'InitManifest',
        enableWrite: flags.has('enable-write'),
        ...(values['app-name'] ? { appName: values['app-name'] } : {}),
        ...(values.org ? { org: values.org } : {}),
        ...(values['webhook-url'] ? { webhookUrl: values['webhook-url'] } : {}),
        ...(values.output ? { output: values.output } : {}),
      })
    }
    const repositoryId = number(values['repository-id'])
    const installationId = number(values['installation-id'])
    if (!values.repository || !values['app-id'])
      return failure('init needs --repository owner/repository and --app-id (or pass --manifest for 1-click GitHub App setup).')
    if ((values['repository-id'] !== undefined || values['installation-id'] !== undefined) && (!repositoryId || !installationId))
      return failure('For offline setup, provide valid --repository-id and --installation-id values together.')
    const identity: InitialRepositoryIdentity = repositoryId && installationId ? { _tag: 'Explicit', repositoryId, installationId } : { _tag: 'Discover' }
    const selected = values.provider ?? 'http'
    if (!['http', 'claude', 'acp'].includes(selected))
      return failure('Use --provider http, --provider claude, or --provider acp.')
    if (selected === 'claude' && values['base-url'])
      return failure('Claude does not use --base-url. Remove that option.')
    if (selected === 'http' && !values.model)
      return failure('The HTTP provider needs --model.')
    if (selected === 'acp' && !values.command)
      return failure('The ACP provider needs --command (for example claude-agent-acp or codex-acp).')
    const provider: InitialProviderConfiguration = selected === 'claude'
      ? { _tag: 'Claude', model: values.model ?? 'claude-opus-5-5' }
      : selected === 'acp'
        ? { _tag: 'Acp', command: values.command!, ...(values.model ? { model: values.model } : {}) }
        : { _tag: 'OpenAICompatible', model: values.model!, ...(values['base-url'] ? { baseUrl: values['base-url'] } : {}) }
    return ok({ ...common, _tag: 'Init', repository: values.repository, identity, appId: values['app-id'], provider, ...(values.output ? { output: values.output } : {}) })
  }
  if (command === 'action') {
    const mode = values['proof-mode'] ?? 'off'
    if (!['off', 'node-permission', 'bwrap'].includes(mode))
      return failure('action --proof-mode must be off, node-permission, or bwrap.')
    if (values['output-file'] && values['publish-file'])
      return failure('Use either action --output-file or --publish-file, not both.')
    const relayMode = values['relay-mode']
    if (relayMode !== undefined && relayMode !== 'job' && relayMode !== 'chat')
      return failure('action --relay-mode must be job or chat.')
    return ok({
      ...common,
      _tag: 'Action',
      dryRun: flags.has('dry-run'),
      failOnActionable: flags.has('fail-on-actionable'),
      proofMode: mode as ProofMode,
      ...(values['output-file'] ? { outputFile: values['output-file'] } : {}),
      ...(values['publish-file'] ? { publishFile: values['publish-file'] } : {}),
      ...(values['relay-url'] ? { relayUrl: values['relay-url'] } : {}),
      ...(relayMode ? { relayMode } : {}),
    })
  }
  if (command === 'bridge') {
    if (!values.relay)
      return failure('bridge needs --relay URL pointing to an octorun bridge relay.')
    const allowedProviders: readonly BridgeProviderKind[] = ['http', 'claude', 'codex', 'agy', 'ollama', 'acp']
    let providersList: BridgeProviderKind[] | undefined
    if (values.providers) {
      const items = values.providers.split(',').map(item => item.trim().toLowerCase()).filter(Boolean)
      if (items.length === 0 || items.some(item => !allowedProviders.includes(item as BridgeProviderKind)))
        return failure('bridge --providers must be a comma-separated list of claude, agy, codex, ollama, acp, or http.')
      providersList = items as BridgeProviderKind[]
    }
    const explicitProvider = values.provider?.toLowerCase()
    if (explicitProvider !== undefined && !allowedProviders.includes(explicitProvider as BridgeProviderKind))
      return failure('bridge --provider must be claude, agy, codex, ollama, acp, or http.')
    const selected = explicitProvider ?? providersList?.[0] ?? 'claude'
    if ((selected === 'acp' || providersList?.includes('acp')) && !values.command)
      return failure('bridge --provider acp needs --command.')
    const concurrency = values.concurrency !== undefined ? number(values.concurrency) : undefined
    if (values.concurrency !== undefined && (!concurrency || concurrency > 64))
      return failure('bridge --concurrency must be an integer between 1 and 64.')
    const parsedTier = values['model-tier'] !== undefined ? parseModelTier(values['model-tier']) : undefined
    if (parsedTier && parsedTier._tag === 'Err')
      return parsedTier
    return ok({
      ...common,
      _tag: 'Bridge',
      relayUrl: values.relay,
      ...(explicitProvider ? { provider: explicitProvider as BridgeProviderKind } : {}),
      ...(providersList ? { providers: providersList } : {}),
      noChatProxy: flags.has('no-chat-proxy'),
      ...(values.model ? { model: values.model } : {}),
      ...(parsedTier && parsedTier._tag === 'Ok' ? { modelTier: parsedTier.value } : {}),
      ...(values.command ? { command: values.command } : {}),
      ...(values['base-url'] ? { baseUrl: values['base-url'] } : {}),
      ...(values['worker-id'] ? { workerId: values['worker-id'] } : {}),
      ...(concurrency !== undefined && concurrency !== null ? { concurrency } : {}),
    })
  }
  if (command === 'setup') {
    const mode = values.mode
    if (mode !== undefined && !['bridge', 'action-claude', 'action-api'].includes(mode))
      return failure('setup --mode must be bridge, action-claude, or action-api.')
    const proofMode = values['proof-mode']
    if (proofMode !== undefined && !['off', 'node-permission', 'bwrap'].includes(proofMode))
      return failure('setup --proof-mode must be off, node-permission, or bwrap.')
    const parsedTier = values['model-tier'] !== undefined ? parseModelTier(values['model-tier']) : undefined
    if (parsedTier && parsedTier._tag === 'Err')
      return parsedTier
    return ok({
      ...common,
      _tag: 'Setup',
      ...(mode ? { mode: mode as GitHubActionWorkflowMode } : {}),
      ...(values.relay ? { relayUrl: values.relay } : {}),
      ...(values.repository ? { repository: values.repository } : {}),
      ...(values.model ? { model: values.model } : {}),
      ...(parsedTier && parsedTier._tag === 'Ok' ? { modelTier: parsedTier.value } : {}),
      ...(values['base-url'] ? { baseUrl: values['base-url'] } : {}),
      ...(proofMode ? { proofMode: proofMode as ProofMode } : {}),
      ...(values['env-file'] ? { envFile: values['env-file'] } : {}),
      ...(values['workflow-file'] ? { workflowFile: values['workflow-file'] } : {}),
      writeEnv: flags.has('write-env'),
      writeWorkflow: flags.has('write-workflow'),
    })
  }
  if (command === 'auth') {
    if (positional && !['claude', 'codex', 'agy', 'ollama'].includes(positional))
      return failure('auth accepts claude, codex, agy, or ollama.')
    return ok({
      ...common,
      _tag: 'Auth',
      ...(positional ? { agent: positional as LocalAgentKind } : {}),
    })
  }
  if (command === 'relay') {
    const port = values.port !== undefined ? nonNegativeNumber(values.port) : undefined
    if (port !== undefined && (port === null || port > 65535))
      return failure('relay --port must be an integer between 0 and 65535.')
    const waitMs = values['wait-ms'] !== undefined ? nonNegativeNumber(values['wait-ms']) : undefined
    if (waitMs !== undefined && (waitMs === null || waitMs > 300_000))
      return failure('relay --wait-ms must be an integer between 0 and 300000.')
    return ok({
      ...common,
      _tag: 'Relay',
      ...(values.host ? { host: values.host } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(waitMs !== undefined ? { waitMs } : {}),
      ...(values['fallback-url'] ? { fallbackUrl: values['fallback-url'] } : {}),
      ...(values['fallback-model'] ? { fallbackModel: values['fallback-model'] } : {}),
    })
  }
  if (command === 'bench') {
    if (!values.suite)
      return failure('bench needs --suite DIRECTORY containing benchmark case JSON files.')
    const selected = values.provider ?? 'http'
    if (!['http', 'claude', 'acp'].includes(selected))
      return failure('bench --provider must be http, claude, or acp.')
    const parsedTier = values['model-tier'] !== undefined ? parseModelTier(values['model-tier']) : undefined
    if (parsedTier && parsedTier._tag === 'Err')
      return parsedTier
    return ok({
      ...common,
      _tag: 'Bench',
      suite: values.suite,
      provider: selected as 'http' | 'claude' | 'acp',
      markdown: flags.has('markdown'),
      ...(values.model ? { model: values.model } : {}),
      ...(parsedTier && parsedTier._tag === 'Ok' ? { modelTier: parsedTier.value } : {}),
      ...(values.command ? { command: values.command } : {}),
      ...(values['base-url'] ? { baseUrl: values['base-url'] } : {}),
    })
  }
  if (command === 'models') {
    const query = values.query ?? positional
    return ok({ ...common, _tag: 'Models', ...(query ? { query } : {}) })
  }
  if (command === 'doctor')
    return ok({ ...common, _tag: 'Doctor', online: flags.has('online') })
  if (command === 'poll') {
    if (values.backfill && values.backfill !== 'existing')
      return failure('Use --backfill existing to select existing pull requests explicitly.')
    return ok({ ...common, _tag: 'Poll', backfill: values.backfill === 'existing' })
  }
  if (command === 'run' || command === 'plan') {
    const pr = number(values.pr)
    if (!values.repository || !pr)
      return failure(`${command} needs --repository owner/repository and --pr number.`)
    return ok({ ...common, _tag: command === 'run' ? 'Run' : 'Plan', repository: values.repository, number: pr, ...(values.workflow ? { workflow: values.workflow } : {}), ...(values['request-id'] ? { requestId: values['request-id'] } : {}) })
  }
  if (command === 'inspect' || command === 'logs') {
    const runId = positional ?? values.run
    if (positional && values.run)
      return failure('Provide the run ID once.')
    if (command === 'inspect')
      return ok({ ...common, _tag: 'Inspect', ...(runId ? { runId } : {}) })
    const limit = values.limit ? number(values.limit) : 100
    if (!limit || limit > 1000)
      return failure('logs --limit must be between 1 and 1000.')
    return ok({ ...common, _tag: 'Logs', ...(runId ? { runId } : {}), limit })
  }
  if (command === 'cancel') {
    const runId = positional ?? values.run
    if (!runId || (positional && values.run))
      return failure('cancel needs one run ID.')
    return ok({ ...common, _tag: 'Cancel', runId })
  }
  if (command === 'pause' || command === 'resume') {
    if (!values.repository) {
      if (values.pr || values.target)
        return failure('Target controls need --repository owner/repository.')
      return ok({ ...common, _tag: command === 'pause' ? 'Pause' : 'Resume', scope: { _tag: 'Controller' } })
    }
    const pr = values.pr ? number(values.pr) : null
    if ((values.pr && !pr) || (values.pr && values.target))
      return failure('Use one valid --pr number or --target key for the pause scope.')
    return ok({ ...common, _tag: command === 'pause' ? 'Pause' : 'Resume', scope: { _tag: 'Repository', repository: values.repository, targetKey: values.target ?? null, ...(pr ? { number: pr } : {}) } })
  }
  if (command === 'backup' || command === 'restore') {
    if (!positional)
      return failure(`${command} needs a backup file path.`)
    return ok(command === 'backup' ? { ...common, _tag: 'Backup', destination: positional } : { ...common, _tag: 'Restore', source: positional })
  }
  if (command === 'prune') {
    const before = values.before
    if (!before || !Number.isFinite(Date.parse(before)))
      return failure('prune needs --before with an ISO date or timestamp.')
    return ok({ ...common, _tag: 'Prune', before: new Date(before).toISOString() })
  }
  const tags = { validate: 'Validate', config: 'Configuration', serve: 'Serve', status: 'Status', drain: 'Drain' } as const
  return ok({ ...common, _tag: tags[command as keyof typeof tags] })
}
