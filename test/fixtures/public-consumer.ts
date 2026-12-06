import type { PulldDaemonOptions } from 'pulld/daemon'
import type { ClaudeAuthenticationOptions } from 'pulld/drivers'
import type { GitHubClient } from 'pulld/github'
import type { ReviewPolicy } from 'pulld/presets'
import type { PulldPlugin } from 'pulld/profile'
import type { JobSpec } from 'pulld/protocol'
import type { SafePublisherOptions } from 'pulld/publisher'
import { definePulldPlugin, ok } from 'pulld'
import { startPulldDaemon } from 'pulld/daemon'
import { checkClaudeAuthentication, createDefaultDrivers } from 'pulld/drivers'
import { createGitHubClient } from 'pulld/github'
import { assessPullRequest, evaluateMergeRiskFloor, parseReviewPolicyYaml, selectEffectiveModelTier } from 'pulld/presets'
import { parseJobSpec } from 'pulld/protocol'
import { createSafeOutputsPublisher } from 'pulld/publisher'

const plugin: PulldPlugin = definePulldPlugin({
  name: 'public-type-consumer',
  identity: {
    actorLogin: 'consumer[bot]',
    gitName: 'consumer[bot]',
    gitEmail: 'consumer[bot]@users.noreply.github.com',
  },
  authorizeJob: () => ok(undefined),
})

// @ts-expect-error Plugin names require strings.
const invalidPlugin: PulldPlugin = definePulldPlugin({ name: 123 })

export function daemon(options: Omit<PulldDaemonOptions, 'drivers' | 'plugin'>) {
  return startPulldDaemon({
    ...options,
    drivers: createDefaultDrivers(),
    plugin,
  })
}

export function publisher(options: SafePublisherOptions) {
  return createSafeOutputsPublisher(options)
}

export function parseJob(raw: unknown) {
  return parseJobSpec(raw)
}

export function github(auth: GitHubClient['auth']) {
  return createGitHubClient({ auth })
}

export function claudeAuthentication(config: ClaudeAuthenticationOptions) {
  return checkClaudeAuthentication(config)
}

export function inspectJob(job: JobSpec) {
  return ok(job.id)
}

export function evaluatePreset(yamlText: string): ReviewPolicy | null {
  const parsed = parseReviewPolicyYaml(yamlText)
  if (parsed._tag === 'Err')
    return null
  const policy: ReviewPolicy = parsed.value
  const floor = evaluateMergeRiskFloor([], policy.mergeRisk)
  void assessPullRequest({ worth: 3, floor, ciStatus: 'passing', policy })
  void selectEffectiveModelTier(policy, {
    ease: floor.easeFloor,
    worth: 3,
    hasProtectedPaths: floor.hasProtectedPaths,
    hasSensitivePaths: floor.hasSensitivePaths,
    isTrivial: floor.isProseOnly,
  })
  return policy
}

void invalidPlugin
