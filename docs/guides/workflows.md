# Configure workflows

Pulld separates GitHub Actions plumbing from repository policy.
Install one zero-touch GitHub Actions workflow, then configure review roles, presets, and gates in `.pulld.yaml` on your default branch.

## Zero-touch GitHub Actions workflow

Set `PULLD_RELAY_URL` once as an organization or repository variable.
Add [examples/workflows/pulld.yml](../../examples/workflows/pulld.yml) as `.github/workflows/pulld.yml`:

```yaml
name: Pulld

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  issue_comment:
    types: [created, edited]
  pull_request_review_comment:
    types: [created]
  issues:
    types: [opened, labeled]

permissions:
  id-token: write
  contents: write
  pull-requests: write
  issues: write

jobs:
  pulld:
    if: ${{ github.event_name != 'pull_request' || (github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft) }}
    uses: harlan-zw/pulld/.github/workflows/pulld.yml@v0
```

This single caller handles four event groups:

| Event | Trigger | Default behavior |
| --- | --- | --- |
| `pull_request` | `pr_review` | Reviews same-repo non-draft pull requests and posts a live `Reviewing` placeholder. |
| `issue_comment` | `issue_comment` | Responds to `@pulld` commands and checkbox edits from authorized users. |
| `pull_request_review_comment` | `review_comment` | Replies inline inside review threads via `reply_review_comment`. |
| `issues` | `issue_opened` | Runs issue triage or implementation when configured. |

## Configure `.pulld.yaml` on the default branch

Keep repository review rules declarative in `.pulld.yaml` at the repository root.
Pulld loads `.pulld.yaml` from the trusted base or default branch so a pull request cannot weaken its own review policy.
Even on fork pull request comments, `pulld.yml@v0` checks out only the trusted base branch with `fetch-depth: 1`, `skip-snapshot: 'true'`, and `trust-tier: 'untrusted'` to load `.pulld.yaml` safely.

```yaml
version: 1

review:
  roles:
    - correctness
    - security
  ignorePaths:
    - '**/dist/**'
    - '**/*.snap'

gate:
  enabled: true
  skipProseOnly: true
  sanityMaxFiles: 3
  sanityMaxLines: 40
  directionMode: live
```

See [examples/pulld-mdream.yaml](../../examples/pulld-mdream.yaml) for an example with path-scoped checks.

## Select a preset (`pulld/presets`)

Use one of four built-in presets in `.pulld.yaml` or programmatically through `pulld/presets`:

| Preset | Focus | Reviewers | Default model tier | Post-merge check |
| --- | --- | --- | --- | --- |
| `strict` | Maximum safety | `correctness`, `security`, `regression` | `flagship` | `release-and-smoke` |
| `balanced` | Speed and safety | `correctness` | `flagship` (`standard` stage 1) | `deploy-and-smoke` |
| `frugal` | Minimum token cost | `correctness` | `standard` (`fast` stage 1) | `ci-only` |
| `rapid` | Maximum ship speed | `correctness` | `fast` | `light-smoke` |

High-risk changes (sensitive paths, external forks, or low ease scores) always elevate to the `flagship` model tier.
See [examples/presets/](../../examples/presets/) for complete YAML examples.

```ts
import { createPresetPlugin, resolveReviewPolicy } from 'pulld/presets'

const resolved = resolveReviewPolicy({ preset: 'strict' })
if (resolved._tag === 'Ok') {
  const plugin = createPresetPlugin({ policy: resolved.value })
  console.log(plugin.name)
}
```

## Opt-in fork pull request reviews

If you want label-triggered reviews on external fork pull requests, add [examples/workflows/pulld-commands.yml](../../examples/workflows/pulld-commands.yml) to `.github/workflows/pulld-commands.yml`.
It listens only to `pull_request_target` (`types: [labeled]`) for the `pulld:review` label and calls `harlan-zw/pulld/.github/workflows/run-fork-review.yml@v0` with zero checkout and `trust-tier: untrusted`.
Comment commands and thread replies stay in `pulld.yml`, so the two workflows never double-run.

## Automations and post-release verification

- **Repository automations:** Call `harlan-zw/pulld/.github/workflows/automations.yml@v0` with a built-in `routine` (`ci-review`, `dependency-updates`, `stale-prs`), a custom prompt, or a codemode `script` (see [pulld-automations.yml](../../examples/workflows/pulld-automations.yml)).
  Cross-run state persists in a single open GitHub issue marked with `<!-- pulld:state:<key> -->`.
  By default, `state-key` uses the `script` basename without extension or the `routine` name.
- **Codemode automations:** Pass `script: examples/automations/ci-watch.ts` to run a local TypeScript or JavaScript gate before waking the daemon.
  Return `null` to skip with zero tokens, `{ closeStateIssue: true }` to close the state issue with zero tokens, or `{ prompt, context }` to wake the agent with targeted evidence.
- **Post-release checks:** Call `harlan-zw/pulld/.github/workflows/verify-release.yml@v0` on `release: [published]` to run a live `smoke-command` and wake the daemon only if verification fails (see [pulld-verify-release.yml](../../examples/workflows/pulld-verify-release.yml)).
- **Branch repair:** Call `harlan-zw/pulld/.github/workflows/run.yml@v0` with `allow-push-to-pr-branch: true` and a `verify` command to push verified repair commits directly to same-repo pull request branches (see [pulld-repair.yml](../../examples/workflows/pulld-repair.yml)).

## Extend Pulld with a plugin

Use `definePulldPlugin` to set a custom GitHub App bot identity, authorize jobs from `job.metadata`, or filter safe output proposals before publication.
See [examples/custom-task.ts](../../examples/custom-task.ts) for the full example:

```ts
import { definePulldPlugin, err, ok } from 'pulld'

export const customIdentityPlugin = definePulldPlugin({
  name: 'example-custom-bot',
  identity: {
    actorLogin: 'example-agent[bot]',
    gitName: 'example-agent[bot]',
    gitEmail: 'example-agent[bot]@users.noreply.github.com',
    disclosure: 'Published by example-agent.',
  },
  profileOverride: {
    protectedPaths: ['deploy/**'],
  },
  authorizeJob(job) {
    if (job.metadata?.riskTier === 'blocked')
      return err({ _tag: 'Authorization', message: 'Blocked by custom risk policy.' })
    return ok(undefined)
  },
  filterProposal(proposal) {
    return ok(proposal)
  },
})
```
