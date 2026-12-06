import type { AgentBackend, JobTrigger, SafeOutputType, TrustTier } from './protocol.ts'
import type { Result, TaskFailure } from './types.ts'
import { VALID_BACKENDS, VALID_SAFE_OUTPUTS, VALID_TRIGGERS, VALID_TRUST_TIERS } from './protocol.ts'
import { err, ok } from './types.ts'

export type CliCommand
  = | {
    _tag: 'Init'
    profilePath?: string
    workflowPath?: string
    relayUrl?: string
    force: boolean
    json: boolean
  }
  | {
    _tag: 'Start'
    relayUrl?: string
    token?: string
    profilePath?: string
    concurrency?: number
    daemonId?: string
    pool?: string
    json: boolean
  }
  | {
    _tag: 'Ps'
    relayUrl?: string
    token?: string
    json: boolean
  }
  | {
    _tag: 'Action'
    relayUrl?: string
    token?: string
    prompt?: string
    promptFile?: string
    agent?: AgentBackend
    model?: string
    allowedOutputs?: SafeOutputType[]
    verifyCommand?: string
    maxVerifyRounds?: number
    trustTier?: TrustTier
    waitForDaemonSec?: number
    skipSnapshot: boolean
    dryRun: boolean
    json: boolean
  }
  | {
    _tag: 'Submit'
    repo: string
    prompt?: string
    promptFile?: string
    trigger: JobTrigger
    trustTier: TrustTier
    agent: AgentBackend
    model?: string
    allowedOutputs: SafeOutputType[]
    headSha?: string
    baseRef?: string
    prNumber?: number
    issueNumber?: number
    timeoutSec?: number
    watch: boolean
    relayUrl?: string
    token?: string
    json: boolean
  }
  | {
    _tag: 'Watch'
    jobId: string
    afterSeq: number
    relayUrl?: string
    token?: string
    json: boolean
  }
  | {
    _tag: 'Cancel'
    jobId: string
    reason: string
    relayUrl?: string
    token?: string
    json: boolean
  }
  | {
    _tag: 'Auth'
    json: boolean
  }
  | {
    _tag: 'Version'
    json: boolean
  }
  | {
    _tag: 'Help'
  }

interface TokenizedFlags {
  positionals: string[]
  values: Map<string, string>
  booleans: Set<string>
}

function tokenizeArgs(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  booleanFlags: ReadonlySet<string>,
): Result<TokenizedFlags, TaskFailure> {
  const positionals: string[] = []
  const values = new Map<string, string>()
  const booleans = new Set<string>()

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') {
      positionals.push(...args.slice(i + 1))
      break
    }
    if (!arg.startsWith('-')) {
      positionals.push(arg)
      continue
    }
    if (arg === '-h' || arg === '--help') {
      booleans.add('--help')
      continue
    }
    const eqIndex = arg.indexOf('=')
    if (eqIndex !== -1) {
      const flag = arg.slice(0, eqIndex)
      const val = arg.slice(eqIndex + 1)
      if (!valueFlags.has(flag))
        return err({ _tag: 'Configuration', message: `Unknown option: ${flag}.` })
      values.set(flag, val)
      continue
    }
    if (booleanFlags.has(arg)) {
      booleans.add(arg)
      continue
    }
    if (valueFlags.has(arg)) {
      const next = args[i + 1]
      if (next === undefined)
        return err({ _tag: 'Configuration', message: `Option ${arg} requires a value.` })
      values.set(arg, next)
      i++
      continue
    }
    return err({ _tag: 'Configuration', message: `Unknown option: ${arg}.` })
  }

  return ok({ positionals, values, booleans })
}

function parseIntFlag(raw: string | undefined, name: string, min: number, max: number): Result<number | undefined, TaskFailure> {
  if (raw === undefined)
    return ok(undefined)
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max)
    return err({ _tag: 'Configuration', message: `${name} must be an integer between ${min} and ${max}.` })
  return ok(parsed)
}

function parseOutputsCsv(raw: string): Result<SafeOutputType[], TaskFailure> {
  const outputs: SafeOutputType[] = []
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (!trimmed)
      continue
    if (!VALID_SAFE_OUTPUTS.has(trimmed as SafeOutputType))
      return err({ _tag: 'Configuration', message: `Unsupported output type: "${trimmed}".` })
    if (!outputs.includes(trimmed as SafeOutputType))
      outputs.push(trimmed as SafeOutputType)
  }
  if (outputs.length === 0)
    return err({ _tag: 'Configuration', message: '--outputs requires at least one output type.' })
  return ok(outputs)
}

export function parseCliArguments(argv: readonly string[]): Result<CliCommand, TaskFailure> {
  const first = argv[0]
  if (!first || first === 'help' || first === '--help' || first === '-h')
    return ok({ _tag: 'Help' })
  if (first === '--version' || first === '-v' || first === 'version') {
    return ok({ _tag: 'Version', json: argv.includes('--json') })
  }

  const rest = argv.slice(1)

  switch (first) {
    case 'init': {
      const tokens = tokenizeArgs(
        rest,
        new Set(['--profile', '--workflow', '--relay']),
        new Set(['--force', '--json']),
      )
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      const profilePath = tokens.value.values.get('--profile')
      const workflowPath = tokens.value.values.get('--workflow')
      const relayUrl = tokens.value.values.get('--relay')
      return ok({
        _tag: 'Init',
        ...(profilePath ? { profilePath } : {}),
        ...(workflowPath ? { workflowPath } : {}),
        ...(relayUrl ? { relayUrl } : {}),
        force: tokens.value.booleans.has('--force'),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'start': {
      const tokens = tokenizeArgs(
        rest,
        new Set(['--relay', '--token', '--profile', '--concurrency', '--daemon-id', '--pool']),
        new Set(['--json']),
      )
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      const concurrency = parseIntFlag(tokens.value.values.get('--concurrency'), '--concurrency', 1, 32)
      if (concurrency._tag === 'Err')
        return concurrency
      const relayUrl = tokens.value.values.get('--relay')
      const token = tokens.value.values.get('--token')
      const profilePath = tokens.value.values.get('--profile')
      const daemonId = tokens.value.values.get('--daemon-id')
      const pool = tokens.value.values.get('--pool')
      return ok({
        _tag: 'Start',
        ...(relayUrl ? { relayUrl } : {}),
        ...(token ? { token } : {}),
        ...(profilePath ? { profilePath } : {}),
        ...(concurrency.value !== undefined ? { concurrency: concurrency.value } : {}),
        ...(daemonId ? { daemonId } : {}),
        ...(pool ? { pool } : {}),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'ps': {
      const tokens = tokenizeArgs(rest, new Set(['--relay', '--token']), new Set(['--json']))
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      const relayUrl = tokens.value.values.get('--relay')
      const token = tokens.value.values.get('--token')
      return ok({
        _tag: 'Ps',
        ...(relayUrl ? { relayUrl } : {}),
        ...(token ? { token } : {}),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'action': {
      const tokens = tokenizeArgs(
        rest,
        new Set([
          '--relay',
          '--token',
          '--prompt',
          '--prompt-file',
          '--agent',
          '--model',
          '--outputs',
          '--verify',
          '--max-verify-rounds',
          '--trust-tier',
          '--wait-for-daemon',
        ]),
        new Set(['--skip-snapshot', '--dry-run', '--json']),
      )
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })

      const rawAgent = tokens.value.values.get('--agent')
      if (rawAgent !== undefined && !VALID_BACKENDS.has(rawAgent as AgentBackend))
        return err({ _tag: 'Configuration', message: `Unsupported agent: "${rawAgent}".` })

      const rawTier = tokens.value.values.get('--trust-tier')
      if (rawTier !== undefined && !VALID_TRUST_TIERS.has(rawTier as TrustTier))
        return err({ _tag: 'Configuration', message: `Unsupported trust-tier: "${rawTier}".` })

      const rawOutputs = tokens.value.values.get('--outputs')
      let allowedOutputs: SafeOutputType[] | undefined
      if (rawOutputs !== undefined) {
        const parsed = parseOutputsCsv(rawOutputs)
        if (parsed._tag === 'Err')
          return parsed
        allowedOutputs = parsed.value
      }

      const maxVerifyRounds = parseIntFlag(tokens.value.values.get('--max-verify-rounds'), '--max-verify-rounds', 0, 5)
      if (maxVerifyRounds._tag === 'Err')
        return maxVerifyRounds

      const waitForDaemonSec = parseIntFlag(tokens.value.values.get('--wait-for-daemon'), '--wait-for-daemon', 1, 600)
      if (waitForDaemonSec._tag === 'Err')
        return waitForDaemonSec

      const relayUrl = tokens.value.values.get('--relay')
      const token = tokens.value.values.get('--token')
      const prompt = tokens.value.values.get('--prompt')
      const promptFile = tokens.value.values.get('--prompt-file')
      const model = tokens.value.values.get('--model')
      const verifyCommand = tokens.value.values.get('--verify')

      return ok({
        _tag: 'Action',
        ...(relayUrl ? { relayUrl } : {}),
        ...(token ? { token } : {}),
        ...(prompt ? { prompt } : {}),
        ...(promptFile ? { promptFile } : {}),
        ...(rawAgent ? { agent: rawAgent as AgentBackend } : {}),
        ...(model ? { model } : {}),
        ...(allowedOutputs ? { allowedOutputs } : {}),
        ...(verifyCommand ? { verifyCommand } : {}),
        ...(maxVerifyRounds.value !== undefined ? { maxVerifyRounds: maxVerifyRounds.value } : {}),
        ...(rawTier ? { trustTier: rawTier as TrustTier } : {}),
        ...(waitForDaemonSec.value !== undefined ? { waitForDaemonSec: waitForDaemonSec.value } : {}),
        skipSnapshot: tokens.value.booleans.has('--skip-snapshot'),
        dryRun: tokens.value.booleans.has('--dry-run'),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'submit': {
      const tokens = tokenizeArgs(
        rest,
        new Set([
          '--repo',
          '--prompt',
          '--prompt-file',
          '--trigger',
          '--trust-tier',
          '--agent',
          '--model',
          '--outputs',
          '--head-sha',
          '--base-ref',
          '--pr',
          '--issue',
          '--timeout-sec',
          '--relay',
          '--token',
        ]),
        new Set(['--watch', '--json']),
      )
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })

      const repo = tokens.value.values.get('--repo')?.trim()
      if (!repo)
        return err({ _tag: 'Configuration', message: 'submit requires --repo owner/name.' })

      const prompt = tokens.value.values.get('--prompt')
      const promptFile = tokens.value.values.get('--prompt-file')
      if (!prompt && !promptFile)
        return err({ _tag: 'Configuration', message: 'submit requires --prompt or --prompt-file.' })

      const trigger = (tokens.value.values.get('--trigger') ?? 'manual') as JobTrigger
      if (!VALID_TRIGGERS.has(trigger))
        return err({ _tag: 'Configuration', message: `Unsupported trigger: "${trigger}".` })

      const trustTier = (tokens.value.values.get('--trust-tier') ?? 'trusted') as TrustTier
      if (!VALID_TRUST_TIERS.has(trustTier))
        return err({ _tag: 'Configuration', message: `Unsupported trust-tier: "${trustTier}".` })

      const agent = (tokens.value.values.get('--agent') ?? 'auto') as AgentBackend
      if (!VALID_BACKENDS.has(agent))
        return err({ _tag: 'Configuration', message: `Unsupported agent: "${agent}".` })

      const rawOutputs = tokens.value.values.get('--outputs') ?? 'comment'
      const parsedOutputs = parseOutputsCsv(rawOutputs)
      if (parsedOutputs._tag === 'Err')
        return parsedOutputs

      const prNumber = parseIntFlag(tokens.value.values.get('--pr'), '--pr', 1, 1_000_000_000)
      if (prNumber._tag === 'Err')
        return prNumber
      const issueNumber = parseIntFlag(tokens.value.values.get('--issue'), '--issue', 1, 1_000_000_000)
      if (issueNumber._tag === 'Err')
        return issueNumber
      const timeoutSec = parseIntFlag(tokens.value.values.get('--timeout-sec'), '--timeout-sec', 1, 7200)
      if (timeoutSec._tag === 'Err')
        return timeoutSec

      const model = tokens.value.values.get('--model')
      const headSha = tokens.value.values.get('--head-sha')
      const baseRef = tokens.value.values.get('--base-ref')
      const relayUrl = tokens.value.values.get('--relay')
      const token = tokens.value.values.get('--token')

      return ok({
        _tag: 'Submit',
        repo,
        ...(prompt ? { prompt } : {}),
        ...(promptFile ? { promptFile } : {}),
        trigger,
        trustTier,
        agent,
        ...(model ? { model } : {}),
        allowedOutputs: parsedOutputs.value,
        ...(headSha ? { headSha } : {}),
        ...(baseRef ? { baseRef } : {}),
        ...(prNumber.value !== undefined ? { prNumber: prNumber.value } : {}),
        ...(issueNumber.value !== undefined ? { issueNumber: issueNumber.value } : {}),
        ...(timeoutSec.value !== undefined ? { timeoutSec: timeoutSec.value } : {}),
        watch: tokens.value.booleans.has('--watch'),
        ...(relayUrl ? { relayUrl } : {}),
        ...(token ? { token } : {}),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'watch': {
      const tokens = tokenizeArgs(rest, new Set(['--after-seq', '--relay', '--token']), new Set(['--json']))
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      const jobId = tokens.value.positionals[0]?.trim()
      if (!jobId)
        return err({ _tag: 'Configuration', message: 'watch requires a <job-id> argument.' })
      const afterSeq = parseIntFlag(tokens.value.values.get('--after-seq'), '--after-seq', 0, 1_000_000_000)
      if (afterSeq._tag === 'Err')
        return afterSeq
      const relayUrl = tokens.value.values.get('--relay')
      const token = tokens.value.values.get('--token')
      return ok({
        _tag: 'Watch',
        jobId,
        afterSeq: afterSeq.value ?? 0,
        ...(relayUrl ? { relayUrl } : {}),
        ...(token ? { token } : {}),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'cancel': {
      const tokens = tokenizeArgs(rest, new Set(['--reason', '--relay', '--token']), new Set(['--json']))
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      const jobId = tokens.value.positionals[0]?.trim()
      if (!jobId)
        return err({ _tag: 'Configuration', message: 'cancel requires a <job-id> argument.' })
      const relayUrl = tokens.value.values.get('--relay')
      const token = tokens.value.values.get('--token')
      return ok({
        _tag: 'Cancel',
        jobId,
        reason: tokens.value.values.get('--reason')?.trim() || 'Cancelled by operator.',
        ...(relayUrl ? { relayUrl } : {}),
        ...(token ? { token } : {}),
        json: tokens.value.booleans.has('--json'),
      })
    }

    case 'auth': {
      const tokens = tokenizeArgs(rest, new Set(), new Set(['--json']))
      if (tokens._tag === 'Err')
        return tokens
      if (tokens.value.booleans.has('--help'))
        return ok({ _tag: 'Help' })
      return ok({ _tag: 'Auth', json: tokens.value.booleans.has('--json') })
    }

    default:
      return err({ _tag: 'Configuration', message: `Unknown command: ${first}. Run "pulld help" for usage.` })
  }
}

export const CLI_HELP_TEXT = `pulld — Headless AI Daemon for GitHub Actions

Usage:
  pulld init [--profile PATH] [--workflow PATH] [--relay URL] [--force]
  pulld onboard <owner/repo> --relay-url URL [--app-id ID] [--app-private-key-file PATH] [--github-token-file PATH] [--ai-policy-url URL] [--preset NAME] [--pr-conformance] [--vars-only] [--dir PATH] [--dry-run] [--json]
  pulld digest [--repos owner/repo,...] [--digest-repo owner/repo] [--dry-run] [--json]
  pulld start [--relay URL] [--token TOKEN] [--profile PATH] [--concurrency N] [--daemon-id ID]
  pulld ps [--relay URL] [--token TOKEN] [--json]
  pulld action [--relay URL] [--prompt TEXT] [--agent auto] [--outputs LIST] [--verify CMD]
  pulld submit --repo owner/name --prompt TEXT [--trigger manual] [--trust-tier trusted] [--agent auto] [--outputs LIST] [--watch]
  pulld watch <job-id> [--after-seq N] [--relay URL] [--token TOKEN]
  pulld cancel <job-id> [--reason TEXT] [--relay URL] [--token TOKEN]
  pulld auth [--json]
  pulld version [--json]
`
