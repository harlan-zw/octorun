# Pulld

Self-hosted, zero-API-key, agent-agnostic pull request daemon for GitHub primitives.

Run coding agents on your own machine with your existing CLI logins.
Keep OAuth tokens and API keys off GitHub runners.
GitHub Actions authenticates to your Cloudflare relay with OIDC (`id-token: write`), uploads a stripped repository snapshot, runs optional in-runner verification, and publishes safe outputs.

## Zero-Touch Setup

Pulld requires Node.js 24 or newer.

Set `PULLD_RELAY_URL` once as an organization or repository variable.
No static relay secret is required.

For custom bot attribution, pass only Pulld's optional secrets explicitly and configure one credential pair:

- **GitHub App bot:** Set `PULLD_APP_ID` as a variable and `PULLD_APP_PRIVATE_KEY` as a secret.
- **User bot:** Set `PULLD_GITHUB_TOKEN` as a secret.
- **Default:** Leave both unset to publish with `GITHUB_TOKEN`.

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
    if: ${{ github.event_name != 'pull_request' || (github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft) }}
    uses: harlan-zw/pulld/.github/workflows/pulld.yml@v0
    secrets:
      PULLD_APP_PRIVATE_KEY: ${{ secrets.PULLD_APP_PRIVATE_KEY }}
      PULLD_GITHUB_TOKEN: ${{ secrets.PULLD_GITHUB_TOKEN }}
```

You never need to edit this GitHub Actions workflow again.
Pulld reads `vars.PULLD_RELAY_URL` automatically.
If `PULLD_RELAY_URL` is unset or no daemon is online, Pulld exits neutrally.
Pulld resolves prompts, triggers, and safe output defaults from `.pulld.yaml` and the GitHub event.

### Customize in `.pulld.yaml`

Keep repository policy and review settings declarative in `.pulld.yaml` on your default branch:

```yaml
preset: balanced
verify: pnpm check
autoMerge: false
prConformance: true
reviewers:
  - correctness
  - security
mergeRisk:
  ignorePaths:
    - '**/dist/**'
    - '**/*.snap'
  sensitivePaths:
    - '**/migrations/**'
    - '**/auth/**'
protectedPaths:
  - 'deploy/**'
labels:
  ready: ready
  spec: needs-spec
  needsInfo: needs-info
```

Active `.pulld.yaml` fields:

| Field | Purpose |
| --- | --- |
| `preset` | Starter review preset (`strict`, `balanced`, `frugal`, or `rapid`). Defaults to `balanced`. |
| `verify` | Shell command run in-runner inside Bubblewrap to verify agent patches. |
| `autoMerge` | Enable opt-in auto-merge for verified low-risk pull requests (`true` or `false`). |
| `prConformance` | Auto-fix owner pull request titles and descriptions to match repository conventions (`true` or `{ authors: [...] }`). |
| `reviewers` | Specialist review roles (`correctness`, `security`, `regression`, `perf`). |
| `mergeRisk.sensitivePaths` | Glob patterns that elevate review risk and model tier. |
| `mergeRisk.ignorePaths` | Glob patterns excluded from merge-risk scoring and review noise. |
| `protectedPaths` | Glob patterns that block agent patch proposals. |
| `labels` | Label names for `ready`, `spec`, and `needsInfo`. |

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
- **Live review status and agent trace:** Posts a `Reviewing` placeholder while a pull request review runs (`post-working-comment: true` by default), links `[run logs]` and optional `[AI policy]` (`PULLD_AI_POLICY_URL` or `aiPolicyUrl`) in the footer, includes a collapsible `Score breakdown`, and writes a collapsible agent trace to the Check Run and step summary.
- **Owner-only PR conformance:** Set `prConformance: true` in `.pulld.yaml` to auto-fix non-conforming pull request titles and descriptions for the repository owner or an explicit `authors` allowlist.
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
Pass `PULLD_APP_PRIVATE_KEY` and `PULLD_GITHUB_TOKEN` explicitly under `secrets:` to forward optional bot identity (`PULLD_APP_ID` + `PULLD_APP_PRIVATE_KEY`, or `PULLD_GITHUB_TOKEN`) without inheriting unrelated repository secrets.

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
| [pulld-fleet-digest.yml](examples/workflows/pulld-fleet-digest.yml) | Daily cross-repo "Needs you" digest written to one pinned GitHub state issue (`<!-- pulld:state:fleet-needs-you -->`). |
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

| Preset | Focus | Reviewers | Default model tier |
| --- | --- | --- | --- |
| `strict` | Maximum safety | `correctness`, `security`, `regression` | `flagship` |
| `balanced` | Speed and safety | `correctness` | `flagship` (`standard` stage 1) |
| `frugal` | Minimum token cost | `correctness` | `standard` (`fast` stage 1) |
| `rapid` | Maximum ship speed | `correctness` | `fast` |

High-risk changes (sensitive paths, external forks, or low ease scores) always elevate to the `flagship` model tier across every preset.

```ts
import { resolveReviewPolicy } from 'pulld/presets'

const resolved = resolveReviewPolicy({ preset: 'strict' })
if (resolved._tag === 'Ok')
  console.log(resolved.value.reviewers)
```

## CLI Commands

| Command | Purpose |
| --- | --- |
| `pulld init` | Probe local CLIs and scaffold `~/.config/pulld/profile.yaml` |
| `pulld onboard <owner/repo>` | Set GitHub Actions variables and stdin-piped secrets via `gh`, and generate workflows plus `.pulld.yaml` |
| `pulld digest` | Update the pinned cross-repo Needs You fleet digest issue |
| `pulld start` | Connect the daemon to the relay and claim jobs |
| `pulld ps` | List connected daemons and active jobs on the relay |
| `pulld submit` | Enqueue a manual job from your terminal |
| `pulld watch <jobId>` | Stream live job events with reconnect replay |
| `pulld cancel <jobId>` | Cancel a queued or running job |
| `pulld action` | Run the GitHub Actions job dispatcher and Safe Outputs Publisher |
| `pulld auth` | Check local CLI driver readiness |

Onboard a repository without exposing secrets on command-line arguments:

```bash
pulld onboard owner/repo \
  --relay-url https://pulld-relay.example.workers.dev \
  --app-id 123456 \
  --app-private-key-file ~/.config/pulld/app.pem \
  --ai-policy-url https://example.com/ai-policy \
  --preset balanced \
  --pr-conformance \
  --dir ./repo \
  --dry-run
```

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
