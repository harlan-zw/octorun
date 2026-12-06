# Pulld

Self-hosted, zero-API-key, agent-agnostic pull request daemon for GitHub primitives.

Run coding agents on your own machine with your existing CLI logins.
Keep OAuth tokens and API keys off GitHub runners.
GitHub Actions authenticates to your Cloudflare relay with OIDC (`id-token: write`), uploads a stripped repository snapshot, runs optional in-runner verification, and publishes safe outputs.

## Zero-Touch Setup

Pulld requires Node.js 24 or newer.

Set `PULLD_RELAY_URL` once as an organization or repository variable.
No static relay secret is required.

Add `.github/workflows/pulld.yml` to any repository (see [examples/workflows/pulld.yml](examples/workflows/pulld.yml)):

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
    uses: harlan-zw/pulld/.github/workflows/pulld.yml@v0
```

You never need to edit this GitHub Actions workflow again.
Pulld reads `vars.PULLD_RELAY_URL` automatically and exits neutrally when `PULLD_RELAY_URL` is unset or no daemon is online.
Pulld resolves prompts, triggers, and safe output defaults from `.pulld.yaml` and the GitHub event.

### Customize in `.pulld.yaml`

Keep repository policy and review configuration declarative in `.pulld.yaml` on your default branch:

```yaml
version: 1

review:
  roles:
    - correctness
    - security
  ignorePaths:
    - '**/dist/**'

gate:
  enabled: true
  skipProseOnly: true
  directionMode: live
```

### Start the Local Daemon

Check local agent CLIs, generate your profile, and connect to your relay:

```bash
pulld auth
pulld init --relay https://pulld-relay.<your-subdomain>.workers.dev
export PULLD_DAEMON_TOKEN="<your-daemon-token>"
pulld start --relay https://pulld-relay.<your-subdomain>.workers.dev
```

For Linux hosts, install [examples/sandbox/pulld-daemon-bwrap.service](examples/sandbox/pulld-daemon-bwrap.service) to isolate the daemon with Bubblewrap (`bwrap`).

## Key Capabilities

- **Zero-touch event routing:** Handles pull request reviews (`pull_request`), `@pulld` commands and checkboxes (`issue_comment`), in-thread replies (`pull_request_review_comment`), and issue triage or implementation (`issues`) from one workflow.
- **Live review status:** Posts a `Reviewing` placeholder while a pull request review runs (`post-working-comment: true` by default) and replaces it with the final summary.
- **Merge-safe follow-ups:** Keeps non-blocking follow-ups out of inline code threads by default (`inline-follow-ups: false`) so required thread resolution never blocks merges.
- **In-thread replies and auto-merge:** Supports `reply_review_comment` for direct review thread replies and opt-in `enable_auto_merge` for verified pull requests.
- **Opt-in branch repair:** Allows `propose_patch` with `targetPrNumber` to push verified commits directly to same-repo pull request head branches when `allow-push-to-pr-branch: true` is set.
- **Warm verify loop:** Applies `propose_patch` diffs in-runner, executes your `verify` command inside Bubblewrap, and streams failure output back to the live agent for up to `max-verify-rounds` retries.

## Architecture

- **Cloudflare Relay (`relay/`):** Stateless Durable Object hub that verifies GitHub Actions OIDC tokens and streams job events over WebSockets.
- **Self-Hosted Daemon (`pulld start`):** Connects outbound to the relay, runs local agent CLIs inside an isolated sandbox, and proposes structured GitHub outputs.
- **Safe Outputs Publisher (`pulld action`):** Validates proposals in GitHub Actions against `allowedOutputs` and protected paths before posting comments, reviews, replies, labels, GitHub issues, auto-merge requests, or patches.

## Reusable GitHub Actions Workflows

Call any reusable GitHub Actions workflow pinned to `@v0`.
Every reusable workflow treats `relay-url` as optional and falls back to `vars.PULLD_RELAY_URL`.

| Reusable workflow | Purpose | Example |
| --- | --- | --- |
| `harlan-zw/pulld/.github/workflows/pulld.yml@v0` | Universal zero-touch workflow for pull request reviews, commands, review threads, and issues. | [pulld.yml](examples/workflows/pulld.yml) |
| `harlan-zw/pulld/.github/workflows/run.yml@v0` | Same-repo pull request reviews, commands, and verified patch jobs with queue `priority` and optional `allow-push-to-pr-branch`. | [pulld-review.yml](examples/workflows/pulld-review.yml), [pulld-repair.yml](examples/workflows/pulld-repair.yml) |
| `harlan-zw/pulld/.github/workflows/run-fork-review.yml@v0` | Zero-checkout fork pull request review clamped to `trust-tier: untrusted` and `post_review,comment`. | [pulld-commands.yml](examples/workflows/pulld-commands.yml) |
| `harlan-zw/pulld/.github/workflows/automations.yml@v0` | Repository automations (`routine`, codemode `script`, `verify`, low `priority`) on `schedule` and `workflow_dispatch`. | [pulld-automations.yml](examples/workflows/pulld-automations.yml) |
| `harlan-zw/pulld/.github/workflows/verify-release.yml@v0` | Post-release smoke checks on published releases. Wakes the daemon to diagnose failures or propose verified hotfixes. | [pulld-verify-release.yml](examples/workflows/pulld-verify-release.yml) |

### Companion Fleet Workflows

Copy these zero-LLM helper workflows into a central control repository or any individual repository:

| Example workflow | Purpose |
| --- | --- |
| [pulld-fleet-automations.yml](examples/workflows/pulld-fleet-automations.yml) | Central clock that dispatches `workflow_dispatch` across repositories so GitHub never pauses automation runs after 60 days of inactivity. |
| [pulld-fleet-digest.yml](examples/workflows/pulld-fleet-digest.yml) | Daily cross-repo "Needs you" digest written to one pinned GitHub state issue (`<!-- pulld:state:fleet-digest -->`). |
| [pulld-stack-retarget.yml](examples/workflows/pulld-stack-retarget.yml) | Retargets open stacked pull requests back to the parent base branch when their parent pull request merges. |
| [pulld-repair.yml](examples/workflows/pulld-repair.yml) | Opt-in pull request branch repair workflow using `allow-push-to-pr-branch: true` and in-runner `verify`. |

### GitHub Issue State (`state-key` and `upsert_issue`)

Pass `state-key` to persist cross-run state in a single open GitHub issue instead of opening duplicate issues.
Before a run starts, Pulld finds the open issue marked with `<!-- pulld:state:<key> -->` and loads its body and recent comments into `.pulld-context.json` (`stateIssue`).
Trusted jobs with `upsert_issue` in `allowed-outputs` update that issue in place, create it only when actionable findings remain, or close it with `state: "closed"` once findings clear.
Automation runs in `automations.yml` default `state-key` to the `script` basename (without extension) or the `routine` input value. Set `state-key: none` to disable issue state loading.

### Codemode Automations

Pass a repository-relative TypeScript or JavaScript file via `script` (for example `script: examples/automations/ci-watch.ts`) to run deterministic checks in GitHub Actions before waking an agent:

- Return `null` to exit neutrally and spend zero tokens.
- Return `{ closeStateIssue: true }` to close the open tracking issue with zero tokens.
- Return `{ prompt, context }` to dispatch the daemon with a focused prompt and structured context.

## Presets (`pulld/presets`)

Import `pulld/presets` to resolve typed review policies and merge-risk gates from four built-in presets:

| Preset | Focus | Reviewers | Default model tier | Post-merge check |
| --- | --- | --- | --- | --- |
| `strict` | Maximum safety | `correctness`, `security`, `regression` | `flagship` | `release-and-smoke` |
| `balanced` | Speed and safety | `correctness` | `flagship` (`standard` stage 1) | `deploy-and-smoke` |
| `frugal` | Minimum token cost | `correctness` | `standard` (`fast` stage 1) | `ci-only` |
| `rapid` | Maximum ship speed | `correctness` | `fast` | `light-smoke` |

High-risk changes (sensitive paths, external forks, or low ease scores) always elevate to the `flagship` model tier across every preset.

```ts
import { createPresetPlugin, resolveReviewPolicy } from 'pulld/presets'

const resolved = resolveReviewPolicy({ preset: 'strict' })
if (resolved._tag === 'Ok') {
  const plugin = createPresetPlugin({ policy: resolved.value })
  console.log(plugin.name)
}
```

## CLI Commands

| Command | Purpose |
| --- | --- |
| `pulld init` | Probe local CLIs and scaffold `~/.config/pulld/profile.yaml` |
| `pulld start` | Connect the daemon to the relay and claim jobs |
| `pulld ps` | List connected daemons and active jobs on the relay |
| `pulld submit` | Enqueue a manual job from your terminal |
| `pulld watch <jobId>` | Stream live job events with reconnect replay |
| `pulld cancel <jobId>` | Cancel a queued or running job |
| `pulld action` | Run the GitHub Actions job dispatcher and Safe Outputs Publisher |
| `pulld auth` | Check local CLI driver readiness |

## Agent Providers

Pulld discovers installed local CLIs and fails over in `driverOrder` when `agent: auto`:

- `claude`: Claude Code CLI (`claude`)
- `codex`: OpenAI Codex CLI (`codex`)
- `agy`: Antigravity CLI (`agy`)
- `opencode`: OpenCode CLI (`opencode`)

## Two-Tier Daemon Profile

Configure host policy in `~/.config/pulld/profile.yaml`:

- **Tier 1 (All jobs):** `globalRules` and `skills` mount read-only into every sandbox. `protectedPaths` blocks patches to sensitive files. `privateDetails` scrubs host paths from outbound logs.
- **Tier 2 (`trusted` jobs only):** `mcps` and `repoMcps` project named MCP servers only for matching trusted repositories. Untrusted jobs and fork pull requests never receive MCP servers or `propose_patch` rights.

## Plugins and Custom Bot Identity

Use `definePulldPlugin` to set a custom GitHub App bot identity, inspect `job.metadata`, or filter proposals before publication:

```ts
import { definePulldPlugin, ok } from 'pulld'

export const myBotPlugin = definePulldPlugin({
  name: 'my-org-bot',
  identity: {
    actorLogin: 'my-org-agent[bot]',
    gitName: 'my-org-agent[bot]',
    gitEmail: 'my-org-agent[bot]@users.noreply.github.com',
  },
  authorizeJob: () => ok(undefined),
})
```

Focused package entry points: `pulld`, `pulld/protocol`, `pulld/profile`, `pulld/daemon`, `pulld/drivers`, `pulld/publisher`, `pulld/github`, and `pulld/presets`.

## License

[MIT](LICENSE.md).
