import type { McpServerConfig } from '../profile.ts'
import type {
  ConcreteAgentBackend,
  DaemonDriverStatus,
  JobEventPayload,
  JobSpec,
  SafeOutputProposal,
  TrustTier,
} from '../protocol.ts'
import type { Result, TaskFailure, Usage } from '../types.ts'

export interface DriverSandboxPaths {
  /** Writable workspace directory containing the unpacked stripped snapshot. */
  workspaceDir: string
  /** Read-only directory containing projected global rules and skills. */
  agentConfigDir: string
  /** Optional path to a generated PreToolUse / path-guard hook or settings JSON. */
  guardScriptPath?: string
  /** Optional path to strict MCP JSON config (populated only for trusted jobs with allowlisted MCPs). */
  mcpConfigPath?: string
  /** Effective allowlisted MCP servers for this job (empty for untrusted jobs). */
  mcps: Record<string, McpServerConfig>
  /** Optional wrapper function that wraps [binary, ...args] inside bwrap for OS-level isolation. */
  wrapCommand?: (command: string, args: string[], env: Record<string, string>) => {
    command: string
    args: string[]
    env: Record<string, string>
  }
}

export interface DriverRunContext {
  job: JobSpec
  trustTier: TrustTier
  round: number
  model?: string
  systemPrompt: string
  userPrompt: string
  sandbox: DriverSandboxPaths
  signal: AbortSignal
  onEvent: (event: JobEventPayload) => void
  onProcess?: (pid: number) => void
}

export interface DriverTurnResult {
  sessionId?: string
  proposals: SafeOutputProposal[]
  finalText: string
  usage?: Usage
}

export interface VerifyFeedback {
  round: number
  passed: boolean
  outputTail: string
}

export interface AgentDriver {
  readonly id: ConcreteAgentBackend
  probe: (signal?: AbortSignal) => Promise<DaemonDriverStatus>
  run: (ctx: DriverRunContext) => Promise<Result<DriverTurnResult, TaskFailure>>
  resume: (
    ctx: DriverRunContext,
    sessionId: string,
    feedback: VerifyFeedback,
  ) => Promise<Result<DriverTurnResult, TaskFailure>>
}
