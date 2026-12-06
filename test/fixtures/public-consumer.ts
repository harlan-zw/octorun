import type { AgentProvider, WorkflowDefinition } from 'pulld'
import type { OperatorConfig } from 'pulld/config'
import type { GitHubClient } from 'pulld/github'
import type { ClaudeAuthenticationOptions, ClaudeProviderOptions, OpenAICompatibleConfiguration } from 'pulld/providers'
import type { SnapshotReader } from 'pulld/review'
import type { ServerOptions } from 'pulld/server'
import { adversarialReviewPreset, createPulld, ok } from 'pulld'
import { createGitHubClient } from 'pulld/github'
import { checkClaudeAuthentication, createClaudeProvider, createOpenAICompatibleProvider } from 'pulld/providers'
import { createReviewTaskTypes } from 'pulld/review'
import { startServer } from 'pulld/server'

const provider: AgentProvider = {
  id: 'public-type-consumer',
  inputTokenOverhead: 2048,
  generate: async request => ok({ text: String(request.maxOutputTokens), usage: { inputTokens: 1, outputTokens: 1, costUsd: null } }),
}

// @ts-expect-error Provider IDs require strings.
const invalidProvider: AgentProvider = { ...provider, id: 123 }

export function reviewTasks(snapshots: SnapshotReader) {
  const workflow: WorkflowDefinition = adversarialReviewPreset()
  return { workflow, taskTypes: createReviewTaskTypes({ snapshots, provider }) }
}

export function host(config: OperatorConfig) {
  return createPulld({ config, provider })
}

export function github(auth: GitHubClient['auth']) {
  return createGitHubClient({ auth })
}

export function httpProvider(config: OpenAICompatibleConfiguration) {
  return createOpenAICompatibleProvider(config)
}

export function claudeProvider(config: ClaudeProviderOptions) {
  return createClaudeProvider(config)
}

export function claudeAuthentication(config: ClaudeAuthenticationOptions) {
  return checkClaudeAuthentication(config)
}

export function webhook(options: ServerOptions) {
  return startServer(options)
}

void invalidProvider
