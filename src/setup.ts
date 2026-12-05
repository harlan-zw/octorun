import type { BridgeProviderKind, BridgeProviderStatus } from './bridge-protocol.ts'
import type { DetectLocalAgentsOptions, LocalAgentProbe, LoginCapableAgentKind } from './local-agents.ts'
import type { ModelTier } from './model-tier.ts'
import type { Result } from './types.ts'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { detectLocalAgents, nativeLoginCommand, toBridgeProviderStatuses } from './local-agents.ts'
import { DEFAULT_MODEL_TIER, parseModelTier } from './model-tier.ts'
import { err, ok } from './types.ts'

export type GitHubActionWorkflowMode = 'bridge' | 'action-claude' | 'action-api'

export interface BridgeSecrets {
  bridgeSecret: string
  clientToken: string
}

export interface BridgeEnvFileInput {
  relayUrl: string
  bridgeSecret: string
  clientToken: string
  providers?: readonly BridgeProviderKind[]
  modelTier?: ModelTier
}

export interface RenderGitHubActionWorkflowOptions {
  mode: GitHubActionWorkflowMode
  actionRef?: string
  checkoutRef?: string
  model?: string
  modelTier?: ModelTier
  baseUrl?: string
  proofMode?: 'off' | 'node-permission' | 'bwrap'
  workflowName?: string
}

export interface MissingLoginItem {
  kind: LoginCapableAgentKind
  installed: boolean
  command: string[]
  detail: string
}

export interface RunSetupPlanOptions {
  mode?: GitHubActionWorkflowMode
  relayUrl?: string
  repository?: string
  model?: string
  modelTier?: ModelTier
  baseUrl?: string
  proofMode?: 'off' | 'node-permission' | 'bwrap'
  actionRef?: string
  envFilePath?: string
  writeEnvFile?: boolean
  workflowFilePath?: string
  writeWorkflowFile?: boolean
  detectOptions?: DetectLocalAgentsOptions
  probes?: readonly LocalAgentProbe[]
}

export interface SetupPlanReport {
  mode: GitHubActionWorkflowMode
  probes: LocalAgentProbe[]
  bridgeProviders: BridgeProviderStatus[]
  readyProviders: BridgeProviderKind[]
  missingLogins: MissingLoginItem[]
  relayUrl: string | null
  envFilePath: string | null
  workflowFilePath: string | null
  workflowContent: string
  nextSteps: string[]
  summaryText: string
}

export const DEFAULT_CHECKOUT_REF = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1'
export const DEFAULT_ACTION_REF = 'harlan-zw/octorun@v0.2.0'
export const DEFAULT_BRIDGE_ENV_RELATIVE_PATH = join('.config', 'octorun', 'bridge.env')

const SINGLE_LINE_VALUE_RE = /^[^\r\n\0]+$/
const REPOSITORY_RE = /^[\w.-]+\/[\w.-]+$/

function isSingleLineValue(value: string): boolean {
  return value.trim().length > 0 && SINGLE_LINE_VALUE_RE.test(value)
}

function defaultBridgeEnvPath(home = homedir()): string {
  return join(home, DEFAULT_BRIDGE_ENV_RELATIVE_PATH)
}

function isLoginCapable(kind: LocalAgentProbe['kind']): kind is LoginCapableAgentKind {
  return kind === 'claude' || kind === 'codex' || kind === 'agy'
}

function ghExpr(expression: string): string {
  return ['$', '{{ ', expression, ' }}'].join('')
}

function quoteYamlScalar(value: string): string {
  if (/^[\w./:@-]+$/.test(value))
    return value
  return `'${value.replace(/'/g, '\'\'')}'`
}

function quoteShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Generates cryptographically random 32-byte hex credentials for bridge worker and client authentication.
 */
export function generateBridgeSecrets(bytesGenerator: (size: number) => Buffer = randomBytes): BridgeSecrets {
  return {
    bridgeSecret: bytesGenerator(32).toString('hex'),
    clientToken: bytesGenerator(32).toString('hex'),
  }
}

/**
 * Writes bridge relay credentials to a `0o600` env file inside a `0o700` parent directory.
 */
export async function writeBridgeEnvFile(
  filePath: string,
  input: BridgeEnvFileInput,
): Promise<Result<{ path: string }>> {
  if (!isSingleLineValue(filePath))
    return err({ _tag: 'Configuration', message: 'Bridge env file path must be a non-empty single-line path.' })
  if (!isSingleLineValue(input.relayUrl) || !isSingleLineValue(input.bridgeSecret) || !isSingleLineValue(input.clientToken))
    return err({ _tag: 'Configuration', message: 'Bridge env file requires non-empty single-line relayUrl, bridgeSecret, and clientToken.' })

  let parsedUrl: URL
  try {
    parsedUrl = new URL(input.relayUrl)
  }
  catch {
    return err({ _tag: 'Configuration', message: 'Bridge relayUrl must be a valid URL.' })
  }
  const isLoopback = parsedUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsedUrl.hostname)
  if (parsedUrl.protocol !== 'https:' && !isLoopback)
    return err({ _tag: 'Configuration', message: 'Bridge relayUrl must use HTTPS or a loopback HTTP URL.' })

  let validatedTier: ModelTier | undefined
  if (input.modelTier !== undefined) {
    const parsedTier = parseModelTier(input.modelTier)
    if (parsedTier._tag === 'Err')
      return parsedTier
    validatedTier = parsedTier.value
  }

  const resolvedPath = resolve(filePath)
  const parentDir = dirname(resolvedPath)
  const lines = [
    '# Octorun bridge credentials (generated by octorun setup)',
    `OCTORUN_RELAY_URL=${quoteShell(input.relayUrl.trim())}`,
    `OCTORUN_BRIDGE_SECRET=${quoteShell(input.bridgeSecret.trim())}`,
    `OCTORUN_CLIENT_TOKEN=${quoteShell(input.clientToken.trim())}`,
  ]
  if (input.providers && input.providers.length > 0)
    lines.push(`OCTORUN_BRIDGE_PROVIDERS=${input.providers.join(',')}`)
  if (validatedTier && validatedTier !== DEFAULT_MODEL_TIER)
    lines.push(`OCTORUN_MODEL_TIER=${validatedTier}`)

  const content = `${lines.join('\n')}\n`

  return (async () => {
    await mkdir(parentDir, { recursive: true, mode: 0o700 })
    const resolvedTmp = resolve(tmpdir())
    const resolvedHome = resolve(homedir())
    if (parentDir !== resolvedTmp && parentDir !== resolvedHome && parentDir !== '/')
      await chmod(parentDir, 0o700)
    await writeFile(resolvedPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await chmod(resolvedPath, 0o600)
    return ok({ path: resolvedPath })
  })().catch((cause: unknown) =>
    err({
      _tag: 'Configuration',
      message: `Could not write bridge env file at ${resolvedPath}: ${cause instanceof Error ? cause.message : 'filesystem error'}.`,
    }),
  )
}

/**
 * Renders a pinned `.github/workflows/octorun-review.yml` GitHub Actions workflow for bridge, action-claude, or action-api mode.
 */
export function renderGitHubActionWorkflow(options: RenderGitHubActionWorkflowOptions): string {
  const workflowName = options.workflowName && isSingleLineValue(options.workflowName)
    ? options.workflowName.trim()
    : 'Octorun Review'
  const checkoutRef = options.checkoutRef && isSingleLineValue(options.checkoutRef)
    ? options.checkoutRef.trim()
    : DEFAULT_CHECKOUT_REF
  const actionRef = options.actionRef && isSingleLineValue(options.actionRef)
    ? options.actionRef.trim()
    : DEFAULT_ACTION_REF
  const proofMode = options.proofMode ?? 'node-permission'
  const model = options.model && isSingleLineValue(options.model) ? options.model.trim() : undefined
  const parsedModelTier = options.modelTier !== undefined ? parseModelTier(options.modelTier) : undefined
  const modelTier = parsedModelTier && parsedModelTier._tag === 'Ok' && parsedModelTier.value !== DEFAULT_MODEL_TIER ? parsedModelTier.value : undefined
  const baseUrl = options.baseUrl && isSingleLineValue(options.baseUrl) ? options.baseUrl.trim() : undefined

  const withLines: string[] = []
  const envLines: string[] = []

  if (options.mode === 'bridge') {
    if (model)
      withLines.push(`          model: ${quoteYamlScalar(model)}`)
    withLines.push(`          relay-url: ${ghExpr('vars.OCTORUN_RELAY_URL')}`)
    withLines.push('          relay-mode: job')
    withLines.push(`          proof-mode: ${proofMode}`)
    withLines.push(`          github-token: ${ghExpr('secrets.GITHUB_TOKEN')}`)
    envLines.push(`          OCTORUN_CLIENT_TOKEN: ${ghExpr('secrets.OCTORUN_CLIENT_TOKEN')}`)
  }
  else if (options.mode === 'action-claude') {
    withLines.push('          provider: claude')
    if (model)
      withLines.push(`          model: ${quoteYamlScalar(model)}`)
    else if (modelTier)
      withLines.push(`          model-tier: ${modelTier}`)
    withLines.push(`          proof-mode: ${proofMode}`)
    withLines.push(`          github-token: ${ghExpr('secrets.GITHUB_TOKEN')}`)
    envLines.push(`          CLAUDE_CODE_OAUTH_TOKEN: ${ghExpr('secrets.CLAUDE_CODE_OAUTH_TOKEN')}`)
  }
  else {
    withLines.push('          provider: http')
    if (model)
      withLines.push(`          model: ${quoteYamlScalar(model)}`)
    else if (modelTier)
      withLines.push(`          model-tier: ${modelTier}`)
    if (baseUrl)
      withLines.push(`          base-url: ${quoteYamlScalar(baseUrl)}`)
    withLines.push(`          api-key: ${ghExpr('secrets.OCTORUN_API_KEY')}`)
    withLines.push(`          proof-mode: ${proofMode}`)
    withLines.push(`          github-token: ${ghExpr('secrets.GITHUB_TOKEN')}`)
  }

  const lines = [
    `name: ${quoteYamlScalar(workflowName)}`,
    '',
    'on:',
    '  pull_request:',
    '    types: [opened, synchronize, reopened, ready_for_review]',
    '',
    'concurrency:',
    `  group: octorun-review-${ghExpr('github.event.pull_request.number')}`,
    '  cancel-in-progress: true',
    '',
    'permissions:',
    '  contents: read',
    '  pull-requests: write',
    '  issues: write',
    '',
    'jobs:',
    '  review:',
    '    if: github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft',
    '    runs-on: ubuntu-24.04',
    '    timeout-minutes: 15',
    '    steps:',
    '      - name: Checkout pull request',
    `        uses: ${checkoutRef}`,
    '        with:',
    `          ref: ${ghExpr('github.event.pull_request.head.sha')}`,
    '          fetch-depth: 0',
    '          persist-credentials: false',
    '',
    ...(options.mode === 'action-claude'
      ? [
          '      - name: Install Claude CLI',
          '        shell: bash',
          '        run: |',
          '          set -euo pipefail',
          '          curl -fsSL https://claude.ai/install.sh | bash',
          '          echo "$HOME/.local/bin" >> "$GITHUB_PATH"',
          '',
        ]
      : []),
    '      - name: Run Octorun review',
    `        uses: ${actionRef}`,
    '        with:',
    ...withLines,
  ]

  if (envLines.length > 0) {
    lines.push('        env:')
    lines.push(...envLines)
  }

  return `${lines.join('\n')}\n`
}

function buildNextSteps(params: {
  mode: GitHubActionWorkflowMode
  relayUrl: string | null
  repository: string | undefined
  readyProviders: readonly BridgeProviderKind[]
  missingLogins: readonly MissingLoginItem[]
  envFilePath: string | null
  workflowFilePath: string | null
  modelTier?: ModelTier
}): string[] {
  const steps: string[] = []
  const repoFlag = params.repository && REPOSITORY_RE.test(params.repository) ? ` --repo ${params.repository}` : ''

  for (const item of params.missingLogins) {
    if (item.installed)
      steps.push(`${item.command.join(' ')}`)
  }

  if (params.mode === 'bridge') {
    const relayTarget = params.relayUrl ?? 'https://<your-relay>.workers.dev'
    steps.push(`gh variable set OCTORUN_RELAY_URL --body "${relayTarget}"${repoFlag}`)
    if (params.envFilePath) {
      steps.push(`gh secret set OCTORUN_CLIENT_TOKEN${repoFlag} # copy OCTORUN_CLIENT_TOKEN from ${params.envFilePath}`)
    }
    else {
      steps.push(`gh secret set OCTORUN_CLIENT_TOKEN${repoFlag}`)
    }
    const providerList = params.readyProviders.length > 0 ? params.readyProviders.join(',') : 'claude,codex'
    const envPath = params.envFilePath ?? defaultBridgeEnvPath()
    const tierFlag = params.modelTier && params.modelTier !== DEFAULT_MODEL_TIER ? ` --model-tier ${params.modelTier}` : ''
    if (!params.envFilePath)
      steps.push(`octorun setup --mode bridge --relay ${quoteShell(relayTarget)}${tierFlag} --write-env`)
    steps.push(`set -a; . ${quoteShell(envPath)} && set +a && octorun bridge --relay "$OCTORUN_RELAY_URL" --providers ${providerList} --no-chat-proxy`)
  }
  else if (params.mode === 'action-claude') {
    steps.push('claude setup-token')
    steps.push(`gh secret set CLAUDE_CODE_OAUTH_TOKEN${repoFlag}`)
  }
  else {
    steps.push(`gh secret set OCTORUN_API_KEY${repoFlag}`)
  }

  if (!params.workflowFilePath)
    steps.push('Write the rendered GitHub Actions workflow to .github/workflows/octorun-review.yml')

  return steps
}

function formatSetupSummary(report: Omit<SetupPlanReport, 'summaryText'>): string {
  const lines: string[] = [
    `Octorun setup (${report.mode})`,
    '',
    'Local agent providers:',
  ]
  for (const probe of report.probes) {
    const status = probe.ready ? 'ready' : probe.authenticated ? 'unavailable' : probe.installed ? 'needs-auth' : 'missing'
    lines.push(`  - ${probe.kind}: ${status} (${probe.detail})`)
  }
  if (report.envFilePath) {
    lines.push('')
    lines.push(`Bridge env file written (0600): ${report.envFilePath}`)
  }
  if (report.workflowFilePath) {
    lines.push('')
    lines.push(`GitHub Actions workflow written: ${report.workflowFilePath}`)
  }
  if (report.nextSteps.length > 0) {
    lines.push('')
    lines.push('Next steps:')
    for (const step of report.nextSteps)
      lines.push(`  - ${step}`)
  }
  return `${lines.join('\n')}\n`
}

/**
 * Runs a non-interactive, scriptable setup plan: probes local agents, optionally generates `bridge.env`
 * and `.github/workflows/octorun-review.yml`, and returns both structured JSON and concise text output.
 */
export async function runSetupPlan(options: RunSetupPlanOptions = {}): Promise<Result<SetupPlanReport>> {
  const probes = options.probes ? [...options.probes] : await detectLocalAgents(options.detectOptions)
  const bridgeProviders = toBridgeProviderStatuses(probes)
  const readyProviders = probes.filter(probe => probe.ready).map(probe => probe.kind)
  const missingLogins: MissingLoginItem[] = probes
    .filter((probe): probe is LocalAgentProbe & { kind: LoginCapableAgentKind } => isLoginCapable(probe.kind) && !probe.authenticated)
    .map(probe => ({
      kind: probe.kind,
      installed: probe.installed,
      command: nativeLoginCommand(probe.kind),
      detail: probe.detail,
    }))

  const mode: GitHubActionWorkflowMode = options.mode ?? (readyProviders.length > 0 ? 'bridge' : 'action-api')
  const relayUrl = mode === 'bridge' ? (options.relayUrl ?? 'https://octorun-relay.example.workers.dev') : null

  let envFilePath: string | null = null
  if (options.writeEnvFile) {
    const targetEnvPath = options.envFilePath ?? defaultBridgeEnvPath(options.detectOptions?.homeDir)
    const secrets = generateBridgeSecrets()
    const written = await writeBridgeEnvFile(targetEnvPath, {
      relayUrl: relayUrl ?? 'https://octorun-relay.example.workers.dev',
      bridgeSecret: secrets.bridgeSecret,
      clientToken: secrets.clientToken,
      ...(readyProviders.length > 0 ? { providers: readyProviders } : {}),
      ...(options.modelTier !== undefined ? { modelTier: options.modelTier } : {}),
    })
    if (written._tag === 'Err')
      return written
    envFilePath = written.value.path
  }

  const workflowContent = renderGitHubActionWorkflow({
    mode,
    ...(options.actionRef !== undefined ? { actionRef: options.actionRef } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.modelTier !== undefined ? { modelTier: options.modelTier } : {}),
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.proofMode !== undefined ? { proofMode: options.proofMode } : {}),
  })

  let workflowFilePath: string | null = null
  if (options.writeWorkflowFile) {
    const targetWorkflowPath = resolve(options.workflowFilePath ?? join('.github', 'workflows', 'octorun-review.yml'))
    const writtenWorkflow = await (async () => {
      await mkdir(dirname(targetWorkflowPath), { recursive: true })
      await writeFile(targetWorkflowPath, workflowContent, 'utf8')
      return ok(targetWorkflowPath)
    })().catch((cause: unknown) =>
      err({
        _tag: 'Configuration',
        message: `Could not write GitHub Actions workflow at ${targetWorkflowPath}: ${cause instanceof Error ? cause.message : 'filesystem error'}.`,
      }),
    )
    if (writtenWorkflow._tag === 'Err')
      return writtenWorkflow
    workflowFilePath = writtenWorkflow.value
  }

  const nextSteps = buildNextSteps({
    mode,
    relayUrl,
    repository: options.repository,
    readyProviders,
    missingLogins,
    envFilePath,
    workflowFilePath,
    ...(options.modelTier !== undefined ? { modelTier: options.modelTier } : {}),
  })

  const baseReport: Omit<SetupPlanReport, 'summaryText'> = {
    mode,
    probes,
    bridgeProviders,
    readyProviders,
    missingLogins,
    relayUrl,
    envFilePath,
    workflowFilePath,
    workflowContent,
    nextSteps,
  }

  return ok({
    ...baseReport,
    summaryText: formatSetupSummary(baseReport),
  })
}
