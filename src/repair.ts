import type { AgentProvider, JsonValue, Result, TaskContext, TaskOutcome, TaskType, Usage, WorkflowDefinition } from './types.ts'
import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { err, isJsonValue, ok } from './types.ts'
import { prepareGitWorktree } from './workspace.ts'

const execute = promisify(execFile)
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i
const invalid = (message: string): Result<never> => err({ _tag: 'Configuration', message })

export interface RepairPatchEdit {
  path: string
  search: string
  replace: string
}

export interface RepairPlan {
  headSha: string
  findingId: string
  round: number
  regressionTestPath: string
  commitMessage: string
  edits: RepairPatchEdit[]
}

export interface RepairDependencies {
  provider: AgentProvider
  /** Resolves the configured local checkout path and execution settings for a repository. */
  resolveCheckout: (repository: string) => { checkout: string, maxRepairRounds: number, checkCommand?: string[] } | null
  /** Pushes a verified local commit only if the remote pull request head still matches `expectedHeadSha`. */
  pushFencedCommit?: (input: { repository: string, workspace: string, expectedHeadSha: string, commitSha: string, branch: string, signal: AbortSignal }) => Promise<Result<{ pushedSha: string }>>
  /** Runs the configured verification command inside the repair worktree. */
  runCheck?: (workspace: string, command: readonly string[], signal: AbortSignal) => Promise<Result<{ exitCode: number, output: string }>>
}

const zeroUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, costUsd: 0 })

function json(value: unknown): JsonValue {
  if (!isJsonValue(value))
    throw new Error('Repair task output must be valid JSON.')
  return value
}

function safeWorkspacePath(workspace: string, relPath: string): Result<string> {
  if (!relPath || isAbsolute(relPath) || relPath.includes('\0') || relPath.split(/[\\/]/).some(part => part === '..' || part === '.git'))
    return err({ _tag: 'Authorization', message: `Repair edit path escapes workspace: ${relPath}.` })
  const target = resolve(workspace, relPath)
  const rel = relative(workspace, target)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    return err({ _tag: 'Authorization', message: `Repair edit path leaves workspace: ${relPath}.` })
  return ok(target)
}

/** Applies exact search-and-replace edits inside a worktree. Every target must match unambiguously once. */
export async function applyRepairEdits(workspace: string, edits: readonly RepairPatchEdit[]): Promise<Result<string[]>> {
  const touched: string[] = []
  for (const edit of edits) {
    const resolved = safeWorkspacePath(workspace, edit.path)
    if (resolved._tag === 'Err')
      return resolved
    const current = await readFile(resolved.value, 'utf8').then(ok, () => err({ _tag: 'Configuration', message: `Cannot read file for repair edit: ${edit.path}.` }))
    if (current._tag === 'Err')
      return current
    const first = current.value.indexOf(edit.search)
    if (first === -1)
      return err({ _tag: 'Permanent', message: `Repair search block did not match ${edit.path}.` })
    if (current.value.includes(edit.search, first + 1))
      return err({ _tag: 'Permanent', message: `Repair search block matched multiple locations in ${edit.path}.` })
    const updated = current.value.slice(0, first) + edit.replace + current.value.slice(first + edit.search.length)
    await writeFile(resolved.value, updated, 'utf8')
    if (!touched.includes(edit.path))
      touched.push(edit.path)
  }
  return ok(touched)
}

async function defaultRunCheck(workspace: string, command: readonly string[], signal: AbortSignal): Promise<Result<{ exitCode: number, output: string }>> {
  const [bin, ...args] = command
  if (!bin)
    return invalid('Check command cannot be empty.')
  return execute(bin, args, { cwd: workspace, signal, timeout: 180_000, maxBuffer: 2 * 1024 * 1024 })
    .then(result => ok({ exitCode: 0, output: `${result.stdout}\n${result.stderr}`.trim().slice(-8000) }))
    .catch((error: { code?: number, stdout?: string, stderr?: string, message?: string }) => {
      if (signal.aborted)
        return err({ _tag: 'Permanent', message: 'Verification check was cancelled.' })
      return ok({ exitCode: typeof error.code === 'number' ? error.code : 1, output: `${error.stdout ?? ''}\n${error.stderr ?? ''}\n${error.message ?? ''}`.trim().slice(-8000) })
    })
}

async function defaultPushFencedCommit(input: { repository: string, workspace: string, expectedHeadSha: string, commitSha: string, branch: string, signal: AbortSignal }): Promise<Result<{ pushedSha: string }>> {
  // Never use --force; --force-with-lease pins the exact expected head SHA so concurrent pushes abort safely.
  const lease = `--force-with-lease=${input.branch}:${input.expectedHeadSha}`
  return execute('git', ['-C', input.workspace, 'push', lease, 'origin', `${input.commitSha}:refs/heads/${input.branch}`], { signal: input.signal, timeout: 60_000 })
    .then(() => ok({ pushedSha: input.commitSha }))
    .catch((error: unknown) => err({ _tag: 'Authorization', message: `Fenced push rejected (head may have moved): ${error instanceof Error ? error.message : String(error)}` }))
}

const CONFLICT_MARKER = /^(?:<{7}|={7}|>{7})(?:\s|$)/m

/** Checks whether any file in a list still contains Git merge conflict markers. */
export async function findRemainingConflictMarkers(workspace: string, paths: readonly string[]): Promise<Result<string[]>> {
  const remaining: string[] = []
  for (const relPath of paths) {
    const resolved = safeWorkspacePath(workspace, relPath)
    if (resolved._tag === 'Err')
      return resolved
    const content = await readFile(resolved.value, 'utf8').catch(() => null)
    if (content !== null && CONFLICT_MARKER.test(content))
      remaining.push(relPath)
  }
  return ok(remaining)
}

function parseJsonObject(text: string): unknown {
  let source = text.trim()
  if ((source.startsWith('```json\n') || source.startsWith('```\n')) && source.endsWith('\n```'))
    source = source.slice(source.indexOf('\n') + 1, -4)
  try {
    return JSON.parse(source)
  }
  catch {
    return null
  }
}

function parseRepairInput(value: unknown): Result<{ findingId: string, findingSummary: string, branch: string, round: number, premiseVerdict: 'sound' | 'wrong' }> {
  if (!isRecord(value) || typeof value.findingId !== 'string' || !value.findingId.trim()
    || typeof value.findingSummary !== 'string' || !value.findingSummary.trim()
    || typeof value.branch !== 'string' || !value.branch.trim()
    || (value.round !== undefined && (typeof value.round !== 'number' || !Number.isSafeInteger(value.round) || value.round < 1 || value.round > 10))
    || (value.premiseVerdict !== undefined && value.premiseVerdict !== 'sound' && value.premiseVerdict !== 'wrong')) {
    return invalid('Scoped repair requires findingId, findingSummary, and branch.')
  }
  return ok({
    findingId: value.findingId.trim(),
    findingSummary: value.findingSummary.trim().slice(0, 8000),
    branch: value.branch.trim(),
    round: (value.round as number | undefined) ?? 1,
    premiseVerdict: (value.premiseVerdict as 'sound' | 'wrong' | undefined) ?? 'sound',
  })
}

function parseConflictInput(value: unknown): Result<{ branch: string, baseBranch: string }> {
  if (!isRecord(value) || typeof value.branch !== 'string' || !value.branch.trim() || typeof value.baseBranch !== 'string' || !value.baseBranch.trim())
    return invalid('Conflict resolution requires branch and baseBranch.')
  return ok({ branch: value.branch.trim(), baseBranch: value.baseBranch.trim() })
}

function parsePlanEdits(raw: unknown): Result<{ commitMessage: string, regressionTestPath: string, edits: RepairPatchEdit[] }> {
  if (!isRecord(raw) || typeof raw.commitMessage !== 'string' || !raw.commitMessage.trim() || raw.commitMessage.length > 200
    || typeof raw.regressionTestPath !== 'string' || !raw.regressionTestPath.trim()
    || !Array.isArray(raw.edits) || raw.edits.length === 0 || raw.edits.length > 25) {
    return invalid('Repair response must include commitMessage, regressionTestPath, and 1 to 25 edits.')
  }
  const edits: RepairPatchEdit[] = []
  for (const item of raw.edits) {
    if (!isRecord(item) || typeof item.path !== 'string' || typeof item.search !== 'string' || typeof item.replace !== 'string' || !item.search)
      return invalid('Each repair edit requires path, non-empty search, and replace strings.')
    edits.push({ path: item.path, search: item.search, replace: item.replace })
  }
  return ok({ commitMessage: raw.commitMessage.trim(), regressionTestPath: raw.regressionTestPath.trim(), edits })
}

/**
 * Registers opt-in `repair.scoped` and `conflict.resolve` task types.
 * Both require explicit `repository:write` and `process:execute` capabilities in operator policy.
 */
export function createRepairTaskTypes(dependencies: RepairDependencies): TaskType[] {
  const runCheck = dependencies.runCheck ?? defaultRunCheck
  const pushCommit = dependencies.pushFencedCommit ?? defaultPushFencedCommit

  const scopedRepair: TaskType = {
    id: 'repair.scoped',
    version: '1.0.0',
    capabilities: ['repository:read', 'repository:write', 'process:execute', 'agent:invoke', 'github:comment'],
    input: (value) => {
      const parsed = parseRepairInput(value)
      return parsed._tag === 'Err' ? parsed : ok(json(parsed.value))
    },
    output: (value) => {
      if (!isRecord(value) || typeof value.commitSha !== 'string' || !shaPattern.test(value.commitSha) || typeof value.round !== 'number')
        return invalid('Scoped repair output requires commitSha and round.')
      return ok(json(value))
    },
    async execute(context: TaskContext, rawInput: JsonValue): Promise<TaskOutcome> {
      const parsed = parseRepairInput(rawInput)
      if (parsed._tag === 'Err')
        return { _tag: 'Failed', error: parsed.error }
      const input = parsed.value
      if (context.event.target._tag !== 'PullRequest')
        return { _tag: 'Failed', error: { _tag: 'Configuration', message: 'Scoped repair requires a pull request target.' } }
      if (input.premiseVerdict === 'wrong')
        return { _tag: 'Failed', error: { _tag: 'Authorization', message: 'Repair refuses a pull request whose premise verdict is wrong.' } }
      const repoConfig = dependencies.resolveCheckout(context.event.repository.fullName)
      if (!repoConfig)
        return { _tag: 'Failed', error: { _tag: 'Authorization', message: 'Scoped repair requires a configured local repository checkout.' } }
      if (input.round > repoConfig.maxRepairRounds)
        return { _tag: 'Failed', error: { _tag: 'Authorization', message: `Repair round ${input.round} exceeds the configured limit of ${repoConfig.maxRepairRounds}.` } }

      const headSha = context.event.target.headSha
      const workspace = await prepareGitWorktree({ repositoryPath: repoConfig.checkout, commitSha: headSha, readOnly: false, prefix: 'octorun-repair-' })
      if (workspace._tag === 'Err')
        return { _tag: 'Failed', error: workspace.error }

      try {
        const prompt = `Fix exactly one verified review finding on commit ${headSha}.\nInclude a failing-first regression test and the minimal code fix.\nReturn JSON {"commitMessage":"fix(scope): summary","regressionTestPath":"test/example.test.ts","edits":[{"path":"...","search":"exact existing lines","replace":"updated lines"}]}.\nFinding ID: ${input.findingId}\nFinding details:\n${input.findingSummary}`
        const reservation = await context.reserveUsage({ inputTokens: Buffer.byteLength(prompt, 'utf8') + 512, outputTokens: 4096, costUsd: null })
        if (reservation._tag === 'Err')
          return { _tag: 'Failed', error: reservation.error }
        const response = await dependencies.provider.generate({
          messages: [
            { role: 'system', content: 'You are a fresh Repair agent. Write a regression test and minimal fix for the stated finding only. Return valid JSON.' },
            { role: 'user', content: prompt },
          ],
          maxOutputTokens: 4096,
          signal: context.signal,
          workspace: workspace.value.path,
        })
        const usage = response._tag === 'Ok' ? response.value.usage : (response.error.usage ?? zeroUsage())
        await context.settleUsage(reservation.value, usage)
        if (response._tag === 'Err')
          return { _tag: 'Failed', error: response.error, usage }

        const plan = parsePlanEdits(parseJsonObject(response.value.text))
        if (plan._tag === 'Err')
          return { _tag: 'Failed', error: { _tag: 'Permanent', message: plan.error.message }, usage }
        if (!plan.value.edits.some(edit => edit.path === plan.value.regressionTestPath))
          return { _tag: 'Failed', error: { _tag: 'Permanent', message: 'Scoped repair must modify or add the declared regression test file.' }, usage }

        const applied = await applyRepairEdits(workspace.value.path, plan.value.edits)
        if (applied._tag === 'Err')
          return { _tag: 'Failed', error: applied.error, usage }

        if (repoConfig.checkCommand) {
          const check = await runCheck(workspace.value.path, repoConfig.checkCommand, context.signal)
          if (check._tag === 'Err')
            return { _tag: 'Failed', error: check.error, usage }
          if (check.value.exitCode !== 0)
            return { _tag: 'Failed', error: { _tag: 'Permanent', message: `Repair verification checks failed (exit ${check.value.exitCode}).` }, usage }
        }

        const commitSha = await (async (): Promise<Result<string>> => {
          await execute('git', ['-C', workspace.value.path, 'add', '--', ...applied.value], { signal: context.signal, timeout: 30_000 })
          await execute('git', ['-C', workspace.value.path, 'commit', '-m', plan.value.commitMessage], { signal: context.signal, timeout: 30_000 })
          const rev = await execute('git', ['-C', workspace.value.path, 'rev-parse', 'HEAD'], { signal: context.signal, timeout: 15_000 })
          return ok(rev.stdout.trim())
        })().catch((error: unknown) => err({ _tag: 'Transient', message: `Failed to commit repair: ${error instanceof Error ? error.message : String(error)}` }))
        if (commitSha._tag === 'Err')
          return { _tag: 'Failed', error: commitSha.error, usage }

        const pushed = await pushCommit({
          repository: context.event.repository.fullName,
          workspace: workspace.value.path,
          expectedHeadSha: headSha,
          commitSha: commitSha.value,
          branch: input.branch,
          signal: context.signal,
        })
        if (pushed._tag === 'Err')
          return { _tag: 'Failed', error: pushed.error, usage }

        await context.publish(`repair-${input.findingId}-r${input.round}`, {
          _tag: 'Comment',
          repository: context.event.repository.fullName,
          number: context.event.target.number,
          namespace: `repair:${input.findingId}`,
          body: `Scoped repair round ${input.round} pushed commit \`${pushed.value.pushedSha.slice(0, 12)}\` for finding \`${input.findingId}\`.\nA fresh Review will verify the updated head.`,
        })
        return { _tag: 'Succeeded', output: json({ commitSha: pushed.value.pushedSha, round: input.round, files: applied.value }), usage }
      }
      finally {
        await workspace.value.cleanup()
      }
    },
  }

  const conflictResolve: TaskType = {
    id: 'conflict.resolve',
    version: '1.0.0',
    capabilities: ['repository:read', 'repository:write', 'process:execute', 'agent:invoke', 'github:comment'],
    input: (value) => {
      const parsed = parseConflictInput(value)
      return parsed._tag === 'Err' ? parsed : ok(json(parsed.value))
    },
    output: (value) => {
      if (!isRecord(value) || typeof value.commitSha !== 'string' || !shaPattern.test(value.commitSha))
        return invalid('Conflict resolution output requires commitSha.')
      return ok(json(value))
    },
    async execute(context: TaskContext, rawInput: JsonValue): Promise<TaskOutcome> {
      const parsed = parseConflictInput(rawInput)
      if (parsed._tag === 'Err')
        return { _tag: 'Failed', error: parsed.error }
      if (context.event.target._tag !== 'PullRequest')
        return { _tag: 'Failed', error: { _tag: 'Configuration', message: 'Conflict resolution requires a pull request target.' } }
      const repoConfig = dependencies.resolveCheckout(context.event.repository.fullName)
      if (!repoConfig)
        return { _tag: 'Failed', error: { _tag: 'Authorization', message: 'Conflict resolution requires a configured local repository checkout.' } }

      const { headSha, baseSha } = context.event.target
      const workspace = await prepareGitWorktree({ repositoryPath: repoConfig.checkout, commitSha: headSha, readOnly: false, prefix: 'octorun-conflict-' })
      if (workspace._tag === 'Err')
        return { _tag: 'Failed', error: workspace.error }

      try {
        const mergeOutcome = await execute('git', ['-C', workspace.value.path, 'merge', '--no-commit', '--no-ff', baseSha], { signal: context.signal, timeout: 30_000 })
          .then(() => ({ conflicted: false }))
          .catch(() => ({ conflicted: true }))
        const unmerged = await execute('git', ['-C', workspace.value.path, 'diff', '--name-only', '--diff-filter=U'], { signal: context.signal, timeout: 15_000 })
          .then(result => result.stdout.split('\n').map(line => line.trim()).filter(Boolean))
          .catch(() => [])

        let usage = zeroUsage()
        if (mergeOutcome.conflicted && unmerged.length > 0) {
          const excerpts: Record<string, string> = {}
          for (const relPath of unmerged.slice(0, 10)) {
            const safe = safeWorkspacePath(workspace.value.path, relPath)
            if (safe._tag === 'Ok')
              excerpts[relPath] = (await readFile(safe.value, 'utf8').catch(() => '')).slice(0, 16_000)
          }
          const prompt = `Resolve Git merge conflicts between ${headSha} and ${baseSha}.\nReturn JSON {"commitMessage":"chore: merge ${parsed.value.baseBranch} and resolve conflicts","regressionTestPath":"${unmerged[0]}","edits":[{"path":"...","search":"exact conflict block","replace":"resolved code"}]}.\nConflicted files:\n${JSON.stringify(excerpts)}`
          const reservation = await context.reserveUsage({ inputTokens: Buffer.byteLength(prompt, 'utf8') + 512, outputTokens: 4096, costUsd: null })
          if (reservation._tag === 'Err')
            return { _tag: 'Failed', error: reservation.error }
          const response = await dependencies.provider.generate({
            messages: [
              { role: 'system', content: 'Resolve all Git conflict markers cleanly without dropping intent from either side. Return valid JSON.' },
              { role: 'user', content: prompt },
            ],
            maxOutputTokens: 4096,
            signal: context.signal,
            workspace: workspace.value.path,
          })
          usage = response._tag === 'Ok' ? response.value.usage : (response.error.usage ?? zeroUsage())
          await context.settleUsage(reservation.value, usage)
          if (response._tag === 'Err')
            return { _tag: 'Failed', error: response.error, usage }
          const plan = parsePlanEdits(parseJsonObject(response.value.text))
          if (plan._tag === 'Err')
            return { _tag: 'Failed', error: { _tag: 'Permanent', message: plan.error.message }, usage }
          const applied = await applyRepairEdits(workspace.value.path, plan.value.edits)
          if (applied._tag === 'Err')
            return { _tag: 'Failed', error: applied.error, usage }
        }

        const leftover = await findRemainingConflictMarkers(workspace.value.path, unmerged)
        if (leftover._tag === 'Err')
          return { _tag: 'Failed', error: leftover.error, usage }
        if (leftover.value.length > 0)
          return { _tag: 'Failed', error: { _tag: 'Permanent', message: `Unresolved conflict markers remain in: ${leftover.value.join(', ')}.` }, usage }

        if (repoConfig.checkCommand) {
          const check = await runCheck(workspace.value.path, repoConfig.checkCommand, context.signal)
          if (check._tag === 'Err')
            return { _tag: 'Failed', error: check.error, usage }
          if (check.value.exitCode !== 0)
            return { _tag: 'Failed', error: { _tag: 'Permanent', message: `Conflict resolution checks failed (exit ${check.value.exitCode}).` }, usage }
        }

        const commitSha = await (async (): Promise<Result<string>> => {
          await execute('git', ['-C', workspace.value.path, 'add', '-A'], { signal: context.signal, timeout: 30_000 })
          await execute('git', ['-C', workspace.value.path, 'commit', '-m', `chore: merge ${parsed.value.baseBranch} into ${parsed.value.branch}`], { signal: context.signal, timeout: 30_000 })
          const rev = await execute('git', ['-C', workspace.value.path, 'rev-parse', 'HEAD'], { signal: context.signal, timeout: 15_000 })
          return ok(rev.stdout.trim())
        })().catch((error: unknown) => err({ _tag: 'Transient', message: `Failed to commit conflict resolution: ${error instanceof Error ? error.message : String(error)}` }))
        if (commitSha._tag === 'Err')
          return { _tag: 'Failed', error: commitSha.error, usage }

        const pushed = await pushCommit({
          repository: context.event.repository.fullName,
          workspace: workspace.value.path,
          expectedHeadSha: headSha,
          commitSha: commitSha.value,
          branch: parsed.value.branch,
          signal: context.signal,
        })
        if (pushed._tag === 'Err')
          return { _tag: 'Failed', error: pushed.error, usage }

        return { _tag: 'Succeeded', output: json({ commitSha: pushed.value.pushedSha, resolvedFiles: unmerged }), usage }
      }
      finally {
        await workspace.value.cleanup()
      }
    },
  }

  return [scopedRepair, conflictResolve]
}

export function scopedRepairPreset(): WorkflowDefinition {
  return {
    version: 1,
    id: 'scoped-repair',
    name: 'Scoped repair',
    on: [],
    tasks: [{ id: 'repair', uses: 'repair.scoped', with: { findingId: { $ref: 'event.data.findingId' }, findingSummary: { $ref: 'event.data.findingSummary' }, branch: { $ref: 'event.data.branch' } } }],
    concurrency: { mode: 'queue', group: 'target' },
    limits: { maxAttempts: 1, timeoutMs: 300_000, maxTokens: 120_000, maxCostUsd: null, maxDurationMs: 600_000 },
  }
}

export function conflictResolutionPreset(): WorkflowDefinition {
  return {
    version: 1,
    id: 'conflict-resolution',
    name: 'Conflict resolution',
    on: [],
    tasks: [{ id: 'resolve', uses: 'conflict.resolve', with: { branch: { $ref: 'event.data.branch' }, baseBranch: { $ref: 'event.data.baseBranch' } } }],
    concurrency: { mode: 'replace', group: 'target' },
    limits: { maxAttempts: 1, timeoutMs: 300_000, maxTokens: 100_000, maxCostUsd: null, maxDurationMs: 600_000 },
  }
}
