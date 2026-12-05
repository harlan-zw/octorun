#!/usr/bin/env node
import type { BridgeProviderKind, BridgeProviderStatus } from './bridge-protocol.ts'
import type { CliCommand } from './cli-arguments.ts'
import type { AgentProvider, JsonObject, JsonValue, Result } from './types.ts'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { runActionFromEnv } from './action.ts'
import { formatBenchMarkdown, loadBenchSuite, runBenchSuite } from './bench.ts'
import { startBridgeRelay } from './bridge-relay.ts'
import { startLocalBridge } from './bridge.ts'
import { parseCliArguments } from './cli-arguments.ts'
import { initConfig, readConfig, resolvePaths, resolveSecrets } from './config.ts'
import { requestControl, startControlServer } from './control.ts'
import { createAgyCliProvider, createCodexCliProvider, createFailoverProvider, createOllamaProvider, detectLocalAgents, runNativeAgentLogin, toBridgeProviderStatuses } from './local-agents.ts'
import { startManifestSetupServer } from './manifest-init.ts'
import { checkAcpReadiness, checkClaudeAuthentication, createAcpProvider, createClaudeProvider, createOpenAICompatibleProvider, findModelSpec, loadModelCatalog, parseModelTier, resolveProviderModel, withClaudeReadiness } from './providers.ts'
import { startServer } from './server.ts'
import { createOctorun } from './service.ts'
import { runSetupPlan } from './setup.ts'
import { restoreStoreBackup } from './store.ts'
import { err, ok } from './types.ts'

const help = `Octorun runs reactive workflows for your GitHub repositories.

Usage: octorun [--config FILE] [--json] COMMAND

  init --repository OWNER/REPO --app-id ID [--provider http|claude|acp] [--model MODEL]
       [--command ACP_BIN] [--repository-id ID --installation-id ID]
       [--base-url URL] [--output FILE]
  init --manifest [--app-name NAME] [--org ORG] [--webhook-url URL] [--enable-write]
  validate                          Check configuration without credentials
  config [validate]                 Show effective configuration or validate it
  doctor [--online]                 Check setup and optional GitHub access
  serve                             Accept webhooks and process workflow runs
  poll [--backfill existing]         Recover observations and process work
  run --repository OWNER/REPO --pr N [--workflow ID] [--request-id ID]
  plan --repository OWNER/REPO --pr N [--workflow ID]
  setup [--mode bridge|action-claude|action-api] [--relay URL] [--repository OWNER/REPO]
        [--write-env] [--write-workflow] [--env-file FILE] [--workflow-file FILE]
  auth [claude|codex|agy|ollama]    Check local agent logins or launch native CLI login
  action [--dry-run] [--fail-on-actionable] [--proof-mode off|node-permission|bwrap]
         [--relay-url URL] [--relay-mode job|chat] [--output-file FILE | --publish-file FILE]
  bridge --relay URL [--provider claude|agy|codex|ollama|acp|http]
         [--providers claude,agy,codex,ollama] [--no-chat-proxy] [--model MODEL]
         [--command BIN] [--base-url URL] [--worker-id ID] [--concurrency N]
  relay [--host HOST] [--port PORT] [--wait-ms MS]
        [--fallback-url URL] [--fallback-model MODEL]
  bench --suite DIR [--provider http|claude|acp] [--model MODEL] [--markdown]
  models [QUERY]                    Inspect models.dev pricing and limits
  status                            Show controller and queue state
  inspect [RUN_ID]                  Show a workflow run or recent runs
  logs [RUN_ID] [--limit N]          Read correlated controller logs
  cancel RUN_ID                     Cancel one workflow run
  pause [--repository OWNER/REPO] [--pr N | --target TARGET_KEY]
  resume [--repository OWNER/REPO] [--pr N | --target TARGET_KEY]
  drain                             Pause admission and finish active attempts
  backup FILE                       Back up durable state
  restore FILE                      Restore state while the controller is stopped
  prune --before ISO_DATE           Remove completed evidence before this date
  version                           Show the package and Node versions

Configuration defaults to $XDG_CONFIG_HOME/octorun/config.yaml.
Secrets come from the environment variables named in that file.
Existing pull requests require explicit --backfill existing selection.
`

function commandRequest(command: CliCommand): { command: string, args: JsonObject } | null {
  switch (command._tag) {
    case 'Run':
    case 'Plan':
      return { command: command._tag.toLowerCase(), args: { repository: command.repository, number: command.number, ...(command.workflow ? { workflow: command.workflow } : {}), ...(command.requestId ? { requestId: command.requestId } : {}) } }
    case 'Poll':
      return { command: 'poll', args: { backfill: command.backfill } }
    case 'Inspect':
      return { command: 'inspect', args: command.runId ? { runId: command.runId } : {} }
    case 'Logs':
      return { command: 'logs', args: { limit: command.limit, ...(command.runId ? { runId: command.runId } : {}) } }
    case 'Cancel':
      return { command: 'cancel', args: { runId: command.runId } }
    case 'Pause':
    case 'Resume':
      return { command: command._tag.toLowerCase(), args: command.scope._tag === 'Controller' ? {} : { repository: command.scope.repository, targetKey: command.scope.targetKey, ...(command.scope.number ? { number: command.scope.number } : {}) } }
    case 'Backup':
      return { command: 'backup', args: { destination: resolve(command.destination) } }
    case 'Restore':
      return { command: 'restore', args: { source: resolve(command.source) } }
    case 'Prune':
      return { command: 'prune', args: { before: command.before } }
    case 'Doctor':
      return command.online ? { command: 'doctor', args: { online: true } } : null
    case 'Status':
    case 'Drain':
      return { command: command._tag.toLowerCase(), args: {} }
    case 'Configuration':
      return { command: 'configuration', args: {} }
    default:
      return null
  }
}

function writeResult(result: Result<JsonValue>, json: boolean, outcome: 'Operation' | 'Run' | 'Doctor' = 'Operation'): number {
  if (result._tag === 'Err') {
    const text = json ? JSON.stringify(result) : result.error.message
    process.stderr.write(`${text}\n`)
    return 1
  }
  process.stdout.write(`${json ? JSON.stringify(result.value) : JSON.stringify(result.value, null, 2)}\n`)
  const value = typeof result.value === 'object' && result.value !== null && !Array.isArray(result.value) ? result.value : null
  if (outcome === 'Doctor' && value?.ready === false)
    return 1
  return outcome === 'Run' && typeof value?.state === 'string' && ['Failed', 'Cancelled', 'Superseded'].includes(value.state) ? 1 : 0
}

function restoreFailure(error: unknown): Result<never> {
  const message = error instanceof Error ? error.message : ''
  if (message === 'Another controller holds the state lock, or its lock database is unavailable.')
    return err({ _tag: 'Configuration', message: 'Restore could not acquire the state lock. Stop the controller and check state directory access before restoring.' })
  if (message === 'The backup is corrupt or uses an incompatible state schema.')
    return err({ _tag: 'Configuration', message: 'Restore failed. Check backup integrity and schema compatibility. Choose a backup created by this Octorun version.' })
  return err({ _tag: 'Configuration', message: 'Restore failed. Check backup integrity, schema compatibility, and file access. Stop the controller before restoring.' })
}

async function main(args: string[]): Promise<number> {
  const parsed = parseCliArguments(args)
  if (parsed._tag === 'Err')
    return writeResult(parsed, args.includes('--json'))
  const command = parsed.value
  if (command._tag === 'Help') {
    process.stdout.write(help)
    return 0
  }
  if (command._tag === 'Version') {
    const metadata: unknown = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    const version = typeof metadata === 'object' && metadata !== null && 'version' in metadata ? String(metadata.version) : 'unknown'
    return writeResult(ok({ version, node: process.version }), command.json)
  }
  if (command._tag === 'InitManifest') {
    const setup = await startManifestSetupServer({
      ...(command.appName ? { appName: command.appName } : {}),
      ...(command.org ? { organization: command.org } : {}),
      ...(command.webhookUrl ? { webhookUrl: command.webhookUrl } : {}),
      enableWrite: command.enableWrite,
    })
    process.stderr.write(`Open ${setup.url} in your browser to create your GitHub App in one click.\n`)
    try {
      const converted = await setup.waitForApp
      if (converted._tag === 'Err')
        return writeResult(converted, command.json)
      const envOut = resolve(command.output ?? join(dirname(resolvePaths().configPath), 'app.env'))
      await mkdir(dirname(envOut), { recursive: true, mode: 0o700 })
      const pemOneLine = converted.value.pem.replace(/\n/g, '\\n')
      await writeFile(envOut, `OCTORUN_GITHUB_APP_ID=${converted.value.appId}\nOCTORUN_WEBHOOK_SECRET=${converted.value.webhookSecret}\nOCTORUN_GITHUB_PRIVATE_KEY="${pemOneLine}"\n`, { mode: 0o600 })
      return writeResult(ok({ appId: converted.value.appId, slug: converted.value.slug, installUrl: converted.value.htmlUrl, envFile: envOut, next: 'Install the App on your repository, source the env file, and run octorun init --repository owner/repo --app-id <ID>.' }), command.json)
    }
    finally {
      await setup.close()
    }
  }
  if (command._tag === 'Models') {
    const catalog = await loadModelCatalog({ cachePath: join(resolvePaths().stateDir, 'models-cache.json') })
    if (catalog._tag === 'Err')
      return writeResult(catalog, command.json)
    const q = command.query?.toLowerCase()
    const matches = Object.entries(catalog.value.models)
      .filter(([key, spec]) => !q || key.toLowerCase().includes(q) || spec.name.toLowerCase().includes(q))
      .slice(0, 50)
      .map(([key, spec]) => ({ id: key, name: spec.name, toolCall: spec.toolCall, reasoning: spec.reasoning, cost: spec.cost, limit: spec.limit }))
    return writeResult(ok({ source: catalog.value.source, fetchedAt: catalog.value.fetchedAt, count: matches.length, models: matches } as unknown as JsonValue), command.json)
  }
  if (command._tag === 'Setup') {
    const resolvedTier = command.modelTier !== undefined
      ? ok(command.modelTier)
      : process.env.OCTORUN_MODEL_TIER?.trim()
        ? parseModelTier(process.env.OCTORUN_MODEL_TIER)
        : ok(undefined)
    if (resolvedTier._tag === 'Err')
      return writeResult(resolvedTier, command.json)
    const plan = await runSetupPlan({
      ...(command.mode ? { mode: command.mode } : {}),
      ...(command.relayUrl ? { relayUrl: command.relayUrl } : {}),
      ...(command.repository ? { repository: command.repository } : {}),
      ...(command.model ? { model: command.model } : {}),
      ...(resolvedTier.value ? { modelTier: resolvedTier.value } : {}),
      ...(command.baseUrl ? { baseUrl: command.baseUrl } : {}),
      ...(command.proofMode ? { proofMode: command.proofMode } : {}),
      ...(command.envFile ? { envFilePath: command.envFile } : {}),
      ...(command.workflowFile ? { workflowFilePath: command.workflowFile } : {}),
      writeEnvFile: command.writeEnv,
      writeWorkflowFile: command.writeWorkflow,
    })
    if (plan._tag === 'Err')
      return writeResult(plan, command.json)
    if (!command.json) {
      process.stdout.write(`${plan.value.summaryText}\n`)
      return 0
    }
    return writeResult(ok(plan.value as unknown as JsonValue), true)
  }
  if (command._tag === 'Auth') {
    if (!command.agent) {
      const probes = await detectLocalAgents()
      if (!command.json) {
        for (const probe of probes)
          process.stdout.write(`${probe.ready ? 'READY' : probe.installed ? 'LOGIN' : 'MISS '}  ${probe.kind.padEnd(7)}  ${probe.detail}\n`)
        return probes.some(probe => probe.ready) ? 0 : 1
      }
      return writeResult(ok({ agents: probes } as unknown as JsonValue), true)
    }
    if (command.agent === 'ollama') {
      const probes = await detectLocalAgents()
      const ollama = probes.find(probe => probe.kind === 'ollama')
      return writeResult(ok((ollama ?? { kind: 'ollama', ready: false, detail: 'Ollama not detected.' }) as unknown as JsonValue), command.json)
    }
    const loggedIn = await runNativeAgentLogin(command.agent)
    return writeResult(loggedIn, command.json)
  }
  if (command._tag === 'Action') {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(command.relayUrl ? { INPUT_RELAY_URL: command.relayUrl } : {}),
      ...(command.relayMode ? { INPUT_RELAY_MODE: command.relayMode } : {}),
    }
    const outcome = await runActionFromEnv(env, {
      dryRun: command.dryRun,
      failOnActionable: command.failOnActionable,
      proofMode: command.proofMode,
      ...(command.outputFile ? { outputFile: command.outputFile } : {}),
      ...(command.publishFile ? { publishFile: command.publishFile } : {}),
      ...(command.relayUrl ? { relayUrl: command.relayUrl } : {}),
      ...(command.relayMode ? { relayMode: command.relayMode } : {}),
    })
    if (outcome._tag === 'Err')
      return writeResult(outcome, command.json)
    const code = writeResult(ok(outcome.value as unknown as JsonValue), command.json)
    return outcome.value.shouldFail ? 1 : code
  }
  if (command._tag === 'Bridge') {
    const token = process.env.OCTORUN_BRIDGE_SECRET?.trim()
    if (!token)
      return writeResult(err({ _tag: 'Configuration', message: 'octorun bridge requires OCTORUN_BRIDGE_SECRET.' }), command.json)
    const stateDir = resolvePaths().stateDir
    const allowedBridgeProviders: readonly BridgeProviderKind[] = ['http', 'claude', 'codex', 'agy', 'ollama', 'acp']
    let envProviders: BridgeProviderKind[] | undefined
    if (!command.providers && !command.provider && process.env.OCTORUN_BRIDGE_PROVIDERS?.trim()) {
      const parsed = process.env.OCTORUN_BRIDGE_PROVIDERS.split(',').map(item => item.trim().toLowerCase()).filter(Boolean)
      if (parsed.length === 0 || parsed.some(item => !allowedBridgeProviders.includes(item as BridgeProviderKind)))
        return writeResult(err({ _tag: 'Configuration', message: 'OCTORUN_BRIDGE_PROVIDERS must be a comma-separated list of claude, agy, codex, ollama, acp, or http.' }), command.json)
      envProviders = parsed as BridgeProviderKind[]
    }
    const kinds: BridgeProviderKind[] = command.providers ?? (command.provider ? [command.provider] : envProviders ?? ['claude'])
    if (kinds.length > 1 && command.model)
      return writeResult(err({ _tag: 'Configuration', message: 'bridge --model cannot be combined with multiple providers. Use --model-tier / OCTORUN_MODEL_TIER or per-provider OCTORUN_<PROVIDER>_MODEL overrides.' }), command.json)
    const allowGlobalModelEnv = kinds.length === 1
    const buildBridgeProvider = (kind: BridgeProviderKind): Result<AgentProvider> => {
      const resolvedModel = resolveProviderModel(kind, {
        ...(command.model ? { model: command.model } : {}),
        ...(command.modelTier ? { tier: command.modelTier } : {}),
        env: process.env,
        allowGlobalModelEnv,
      })
      if (resolvedModel._tag === 'Err')
        return resolvedModel
      const model = resolvedModel.value
      if (kind === 'claude')
        return ok(createClaudeProvider({ command: command.command ?? 'claude', ...(model ? { model } : {}), stateDir }))
      if (kind === 'codex')
        return ok(createCodexCliProvider({ ...(command.command ? { command: command.command } : {}), ...(model ? { model } : {}), stateDir }))
      if (kind === 'agy')
        return ok(createAgyCliProvider({ ...(command.command ? { command: command.command } : {}), ...(model ? { model } : {}), stateDir }))
      if (kind === 'ollama')
        return createOllamaProvider({ ...(command.baseUrl ? { baseUrl: command.baseUrl } : {}), model: model ?? 'qwen2.5-coder:32b' })
      if (kind === 'acp') {
        if (!command.command)
          return err({ _tag: 'Configuration', message: 'bridge --provider acp requires --command.' })
        return ok(createAcpProvider({ command: command.command, ...(model ? { model } : {}), allowTools: true, readOnly: true }))
      }
      return createOpenAICompatibleProvider({ baseUrl: command.baseUrl ?? process.env.OCTORUN_BASE_URL ?? 'https://api.openai.com/v1', model: model ?? '', apiKey: process.env.OCTORUN_API_KEY ?? process.env.OPENAI_API_KEY ?? '' })
    }
    const builtEntries: Array<{ kind: BridgeProviderKind, provider: AgentProvider }> = []
    for (const kind of kinds) {
      const built = buildBridgeProvider(kind)
      if (built._tag === 'Err')
        return writeResult(built, command.json)
      builtEntries.push({ kind, provider: built.value })
    }
    const provider: AgentProvider = builtEntries.length === 1
      ? builtEntries[0]!.provider
      : createFailoverProvider(builtEntries, {
          onFallback(event) {
            if (!command.json)
              process.stderr.write(`${JSON.stringify({ _tag: 'ProviderFallback', ...event })}\n`)
          },
        })
    const detectedProbes = await detectLocalAgents()
    const probeByKind = new Map(toBridgeProviderStatuses(detectedProbes).map(item => [item.kind, item]))
    const providerStatuses: BridgeProviderStatus[] = builtEntries.map(({ kind, provider: item }) => {
      const probed = probeByKind.get(kind)
      return probed ?? { kind, id: item.id, ready: true }
    })
    const capabilities = command.noChatProxy ? (['review-job'] as const) : (['chat', 'review-job'] as const)
    let authRejectedMessage: string | null = null
    let resolveBridgeStop: (() => void) | null = null
    const bridge = startLocalBridge({
      relayUrl: command.relayUrl,
      token,
      provider,
      capabilities: [...capabilities],
      providers: providerStatuses,
      allowChatProxy: !command.noChatProxy,
      ...(command.workerId ? { workerId: command.workerId } : {}),
      ...(command.concurrency ? { maxConcurrency: command.concurrency } : {}),
      onEvent(event) {
        if (!command.json)
          process.stderr.write(`${JSON.stringify(event)}\n`)
        if (event._tag === 'AuthRejected') {
          authRejectedMessage = event.message
          resolveBridgeStop?.()
        }
      },
    })
    try {
      await bridge.waitUntilConnected(15_000)
    }
    catch (error: unknown) {
      await bridge.close({ force: true })
      const message = error instanceof Error ? error.message : 'Failed to connect to bridge relay.'
      return writeResult(err({ _tag: 'Transient', message }), command.json)
    }
    writeResult(ok({ connected: true, workerId: bridge.workerId, relayUrl: command.relayUrl, provider: provider.id, providers: providerStatuses as unknown as JsonValue, capabilities: [...capabilities] }), command.json)
    if (authRejectedMessage === null) {
      await new Promise<void>((resolveStop) => {
        const stop = () => {
          resolveBridgeStop = null
          process.off('SIGINT', stop)
          process.off('SIGTERM', stop)
          resolveStop()
        }
        resolveBridgeStop = stop
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
      })
    }
    await bridge.close()
    if (authRejectedMessage !== null)
      return writeResult(err({ _tag: 'Authorization', message: authRejectedMessage }), command.json)
    return 0
  }
  if (command._tag === 'Relay') {
    const workerToken = process.env.OCTORUN_BRIDGE_SECRET?.trim()
    const clientToken = process.env.OCTORUN_CLIENT_TOKEN?.trim()
    if (!workerToken || !clientToken)
      return writeResult(err({ _tag: 'Configuration', message: 'octorun relay requires OCTORUN_BRIDGE_SECRET and OCTORUN_CLIENT_TOKEN.' }), command.json)
    const fallbackApiKey = process.env.OCTORUN_FALLBACK_API_KEY?.trim()
    if (command.fallbackUrl && !fallbackApiKey)
      return writeResult(err({ _tag: 'Configuration', message: 'relay --fallback-url requires OCTORUN_FALLBACK_API_KEY.' }), command.json)
    const relay = await startBridgeRelay({
      workerToken,
      clientToken,
      ...(command.host ? { host: command.host } : {}),
      ...(command.port !== undefined ? { port: command.port } : {}),
      ...(command.waitMs !== undefined ? { waitForWorkerMs: command.waitMs } : {}),
      ...(command.fallbackUrl && fallbackApiKey ? { fallback: { baseUrl: command.fallbackUrl, apiKey: fallbackApiKey, ...(command.fallbackModel ? { model: command.fallbackModel } : {}) } } : {}),
      onError: () => process.stderr.write('Bridge relay encountered a transport error.\n'),
    })
    writeResult(ok({ listening: relay.url, wsUrl: relay.wsUrl, fallback: Boolean(command.fallbackUrl) }), command.json)
    await new Promise<void>((resolveStop) => {
      const stop = () => {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
        resolveStop()
      }
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
    })
    await relay.close()
    return 0
  }
  if (command._tag === 'Bench') {
    const cases = await loadBenchSuite(resolve(command.suite))
    if (cases._tag === 'Err')
      return writeResult(cases, command.json)
    const resolvedModel = resolveProviderModel(command.provider, {
      ...(command.model ? { model: command.model } : {}),
      ...(command.modelTier ? { tier: command.modelTier } : {}),
      env: process.env,
    })
    if (resolvedModel._tag === 'Err')
      return writeResult(resolvedModel, command.json)
    const model = resolvedModel.value ?? ''
    const provider = command.provider === 'claude'
      ? ok(createClaudeProvider({ command: command.command ?? 'claude', ...(model ? { model } : {}), stateDir: resolvePaths().stateDir }))
      : command.provider === 'acp'
        ? command.command
          ? ok(createAcpProvider({ command: command.command, ...(model ? { model } : {}) }))
          : err({ _tag: 'Configuration', message: 'bench --provider acp requires --command.' })
        : createOpenAICompatibleProvider({ baseUrl: command.baseUrl ?? process.env.OCTORUN_BASE_URL ?? 'https://api.openai.com/v1', model, apiKey: process.env.OCTORUN_API_KEY ?? process.env.OPENAI_API_KEY ?? '' })
    if (provider._tag === 'Err')
      return writeResult(provider, command.json)
    const catalog = await loadModelCatalog({ cachePath: join(resolvePaths().stateDir, 'models-cache.json') })
    const modelSpec = catalog._tag === 'Ok' && model ? findModelSpec(catalog.value, model) : null
    const summary = await runBenchSuite({ cases: cases.value, provider: provider.value, model: model || provider.value.id, modelSpec })
    if (command.markdown && !command.json) {
      process.stdout.write(formatBenchMarkdown(summary))
      return summary.falseNegatives > 0 ? 1 : 0
    }
    return writeResult(ok(summary as unknown as JsonValue), command.json)
  }
  if (command._tag === 'Init') {
    const result = await initConfig({
      path: command.output ?? command.configPath ?? resolvePaths().configPath,
      repository: command.repository,
      identity: command.identity,
      appId: command.appId,
      provider: command.provider,
    })
    return writeResult(result._tag === 'Ok' ? ok({ ...result.value, next: 'Set the referenced environment variables, then run octorun doctor.' }) : result, command.json)
  }
  const loaded = await readConfig(command.configPath ? { path: command.configPath } : {})
  if (loaded._tag === 'Err')
    return writeResult(loaded, command.json)
  const config = loaded.value
  if (command._tag === 'Configuration')
    return writeResult(ok(config as unknown as JsonValue), command.json)
  if (command._tag === 'Restore') {
    const existing = await requestControl({ path: join(config.stateDir, 'control.sock'), command: 'status', args: {} })
    if (existing !== null)
      return writeResult(existing._tag === 'Err' ? existing : err({ _tag: 'Configuration', message: 'Stop the Octorun controller before restoring a backup.' }), command.json)
    const restored = await restoreStoreBackup({ source: resolve(command.source), destination: join(config.stateDir, 'state.sqlite') })
      .then(() => ok({ restored: true, stateDir: config.stateDir }))
      .catch(restoreFailure)
    return writeResult(restored, command.json)
  }
  if (command._tag === 'Validate')
    return writeResult(ok({ valid: true, repositories: config.repositories.map(repository => repository.fullName), stateDir: config.stateDir }), command.json)
  if (command._tag === 'Doctor' && !command.online) {
    const secrets = resolveSecrets(config)
    if (secrets._tag === 'Err')
      return writeResult(secrets, command.json)
    const diagnosticValue = { ready: true, scope: 'local', configuration: 'valid', node: process.version, repositories: config.repositories.map(repository => repository.fullName), provider: { kind: config.provider._tag, model: config.provider.model ?? null, configured: true, authentication: 'not-checked' }, webhook: secrets.value.webhookSecret ? 'configured' : 'disabled', next: 'Run doctor --online to check GitHub access, then serve or poll.' }
    const diagnostic = ok(diagnosticValue)
    if (config.provider._tag === 'Claude')
      return writeResult(withClaudeReadiness(diagnostic, await checkClaudeAuthentication({ command: config.provider.command })), command.json, 'Doctor')
    if (config.provider._tag === 'Acp') {
      const acp = await checkAcpReadiness({ command: config.provider.command, args: config.provider.args })
      return writeResult(ok({ ...diagnosticValue, ready: acp.ready, provider: { ...diagnosticValue.provider, authentication: acp.ready ? 'ready' : 'unavailable', agentName: acp.agentName, agentVersion: acp.agentVersion, message: acp.message } }), command.json, 'Doctor')
    }
    return writeResult(diagnostic, command.json, 'Doctor')
  }
  const request = commandRequest(command)
  if (request) {
    const existing = await requestControl({ path: join(config.stateDir, 'control.sock'), ...request })
    if (existing !== null)
      return writeResult(existing, command.json, command._tag === 'Run' ? 'Run' : command._tag === 'Doctor' ? 'Doctor' : 'Operation')
  }
  const created = await createOctorun({ config })
  if (created._tag === 'Err')
    return writeResult(created, command.json)
  const service = created.value
  if (command._tag !== 'Serve') {
    if (!request) {
      await service.close()
      return writeResult(err({ _tag: 'Configuration', message: 'This command does not operate on the controller.' }), command.json)
    }
    const result = await service.command(request.command, request.args).finally(() => service.close())
    return writeResult(result, command.json, command._tag === 'Run' ? 'Run' : command._tag === 'Doctor' ? 'Doctor' : 'Operation')
  }
  const secrets = resolveSecrets(config)
  if (secrets._tag === 'Err') {
    await service.close()
    return writeResult(secrets, command.json)
  }
  const control = await startControlServer({ path: join(config.stateDir, 'control.sock'), handle: service.command }).catch(async (error: unknown) => {
    await service.close()
    throw error
  })
  const server = await startServer({
    host: config.host,
    port: config.port,
    webhookSecret: secrets.value.webhookSecret,
    bodyBytes: config.limits.bodyBytes,
    requestsPerMinute: config.limits.requestsPerMinute,
    readiness: async () => {
      const status = await service.command('status', {})
      return status._tag === 'Ok' && !(typeof status.value === 'object' && status.value !== null && 'ready' in status.value && status.value.ready === false)
    },
    handleWebhook: service.handleWebhook,
    onError: () => process.stderr.write('Webhook ingestion failed. Inspect Octorun logs.\n'),
  }).catch(async (error: unknown) => {
    await control.close()
    await service.close()
    throw error
  })
  await Promise.resolve().then(() => service.start()).catch(async (error: unknown) => {
    await Promise.all([server.close(), control.close()])
    await service.close()
    throw error
  })
  writeResult(ok({ listening: server.url, stateDir: config.stateDir, mode: secrets.value.webhookSecret ? 'webhook-and-poll' : 'poll-only' }), command.json)
  await new Promise<void>((resolve) => {
    const stop = () => {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      resolve()
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })
  await Promise.all([server.close(), control.close()])
  await service.close()
  return 0
}

void main(process.argv.slice(2)).then((code) => {
  process.exitCode = code
}).catch((error: unknown) => {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'OPERATION_FAILED'
  const message = `Octorun operation failed (${code}). Check configuration, file permissions, and controller logs.`
  process.stderr.write(`${process.argv.includes('--json') ? JSON.stringify({ _tag: 'Err', error: { _tag: 'Permanent', message } }) : message}\n`)
  process.exitCode = 1
})
