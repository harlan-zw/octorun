import type { AgentBackend, ConcreteAgentBackend, DaemonDriverStatus } from '../protocol.ts'
import type { AgentDriver } from './types.ts'
import { createAgyDriver } from './agy.ts'
import { createClaudeDriver } from './claude.ts'
import { createCodexDriver } from './codex.ts'
import { createOpenCodeDriver } from './opencode.ts'

export { claudeEnvironment } from '../claude-environment.ts'
export { checkClaudeAuthentication, withClaudeReadiness } from '../claude-readiness.ts'
export type { ClaudeAuthenticationOptions } from '../claude-readiness.ts'
export { createAgyDriver } from './agy.ts'
export type { AgyDriverOptions } from './agy.ts'
export { createClaudeDriver } from './claude.ts'
export type { ClaudeDriverOptions } from './claude.ts'
export { createCodexDriver } from './codex.ts'
export type { CodexDriverOptions } from './codex.ts'
export { createOpenCodeDriver } from './opencode.ts'
export type { OpenCodeDriverOptions } from './opencode.ts'
export {
  buildDriverSystemPrompt,
  extractProposalsFromText,
  formatVerifyFeedbackPrompt,
} from './proposals.ts'
export type {
  AgentDriver,
  DriverRunContext,
  DriverSandboxPaths,
  DriverTurnResult,
  VerifyFeedback,
} from './types.ts'

export function createDefaultDrivers(options?: { env?: NodeJS.ProcessEnv }): AgentDriver[] {
  const driverOptions = options?.env !== undefined ? { env: options.env } : {}
  return [
    createClaudeDriver(driverOptions),
    createCodexDriver(driverOptions),
    createAgyDriver(driverOptions),
    createOpenCodeDriver(driverOptions),
  ]
}

export async function probeAllDrivers(
  drivers: readonly AgentDriver[],
  signal?: AbortSignal,
): Promise<DaemonDriverStatus[]> {
  return Promise.all(
    drivers.map(driver =>
      driver.probe(signal).catch((error: unknown): DaemonDriverStatus => ({
        kind: driver.id,
        id: driver.id,
        ready: false,
        detail: error instanceof Error ? error.message : 'Driver probe failed.',
      })),
    ),
  )
}

export function selectReadyDriver(
  drivers: readonly AgentDriver[],
  statuses: readonly DaemonDriverStatus[],
  requested: AgentBackend,
  order: readonly ConcreteAgentBackend[],
): AgentDriver | null {
  const driverById = new Map<ConcreteAgentBackend, AgentDriver>()
  for (const driver of drivers)
    driverById.set(driver.id, driver)

  const readyKinds = new Set<ConcreteAgentBackend>()
  for (const status of statuses) {
    if (status.ready)
      readyKinds.add(status.kind)
  }

  if (requested !== 'auto') {
    if (!readyKinds.has(requested))
      return null
    return driverById.get(requested) ?? null
  }

  for (const kind of order) {
    if (!readyKinds.has(kind))
      continue
    const driver = driverById.get(kind)
    if (driver)
      return driver
  }

  return null
}
