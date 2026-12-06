# Run Pulld in GitHub Actions

Use Pulld in GitHub Actions with zero API keys on GitHub runners.
GitHub Actions authenticates to your Cloudflare relay with short-lived OIDC tokens (`id-token: write`).
Your local daemon runs coding agents with your existing CLI logins and proposes structured safe outputs.
Read [COMPLIANCE.md](../../COMPLIANCE.md) before connecting a personal subscription to CI.

## Architecture

```mermaid
flowchart LR
  GH["GitHub Actions VM<br/>pulld.yml@v0 + OIDC JWT + GITHUB_TOKEN"] -->|"OIDC + stripped snapshot"| DO["Cloudflare Durable Object Relay<br/>PULLD_RELAY_URL"]
  LOCAL["Your Machine<br/>pulld start"] -->|"Outbound WebSocket + PULLD_DAEMON_TOKEN"| DO
  LOCAL --> AGENT["Local Agent CLIs<br/>claude, codex, agy, opencode"]
  DO -->|"Safe output proposals"| GH
```

- **GitHub Actions VM:** Authenticates with OIDC, uploads a stripped repository snapshot, runs optional in-runner verification, and publishes safe outputs.
- **Cloudflare Relay:** Verifies GitHub Actions OIDC claims against your allowlist and streams job events over WebSockets.
- **Self-Hosted Daemon:** Connects outbound to the relay, runs local CLI drivers inside a sandbox, and returns typed proposals.

## Zero-touch setup

Pulld requires Node.js 24 or newer on your daemon host.

1. Authenticate your local CLI (`claude auth login`, `codex login`, `agy`, or `opencode`) and check driver readiness:

```bash
pulld auth
```

2. Deploy the Cloudflare Durable Object relay in `relay/` (see [relay/README.md](../../relay/README.md)).
   Configure `PULLD_OIDC_ALLOWED_REPOS` or `PULLD_OIDC_ALLOWED_OWNERS` and `PULLD_DAEMON_TOKEN` on the Worker.
3. Generate `~/.config/pulld/profile.yaml` and start the local daemon:

```bash
pulld init --relay https://pulld-relay.<your-subdomain>.workers.dev
export PULLD_DAEMON_TOKEN="<your-daemon-token>"
pulld start --relay https://pulld-relay.<your-subdomain>.workers.dev
```

4. Set `PULLD_RELAY_URL` once as a GitHub organization or repository variable.
   No static relay client secret is required on GitHub.
5. Copy [examples/workflows/pulld.yml](../../examples/workflows/pulld.yml) to `.github/workflows/pulld.yml`:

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

Pulld reads `vars.PULLD_RELAY_URL` automatically.
If `PULLD_RELAY_URL` is unset or no daemon is online, the job exits neutrally.
Customize review roles, ignored paths, and merge gates in `.pulld.yaml` without editing the GitHub Actions workflow.

## Reusable GitHub Actions workflows

Pin every reusable GitHub Actions workflow to `@v0`.

| Reusable workflow | Purpose | Example |
| --- | --- | --- |
| `harlan-zw/pulld/.github/workflows/pulld.yml@v0` | Zero-touch pull request reviews, commands, review thread replies, and issue triage. | [pulld.yml](../../examples/workflows/pulld.yml) |
| `harlan-zw/pulld/.github/workflows/run.yml@v0` | Custom trusted jobs with `verify`, queue `priority`, and optional `allow-push-to-pr-branch`. | [pulld-review.yml](../../examples/workflows/pulld-review.yml), [pulld-repair.yml](../../examples/workflows/pulld-repair.yml) |
| `harlan-zw/pulld/.github/workflows/run-fork-review.yml@v0` | Zero-checkout fork pull request review clamped to `trust-tier: untrusted` and `post_review,comment`. | [pulld-commands.yml](../../examples/workflows/pulld-commands.yml) |
| `harlan-zw/pulld/.github/workflows/automations.yml@v0` | Repository automations with built-in routines, codemode scripts, and cross-run GitHub issue state. | [pulld-automations.yml](../../examples/workflows/pulld-automations.yml) |
| `harlan-zw/pulld/.github/workflows/verify-release.yml@v0` | Post-release smoke checks that dispatch the daemon when a live check fails. | [pulld-verify-release.yml](../../examples/workflows/pulld-verify-release.yml) |

## Fork pull requests

Never check out untrusted fork code in a job that holds write permissions or OIDC access.

- **Automatic `pull_request` events:** Both the caller job in [pulld.yml](../../examples/workflows/pulld.yml) and the reusable `pulld.yml@v0` workflow skip fork and draft pull requests.
- **Maintainer comments on fork pull requests:** When a maintainer comments on a fork pull request, `pulld.yml@v0` checks out only the trusted base branch with `fetch-depth: 1` to load `.pulld.yaml`.
  It sets `skip-snapshot: 'true'` and `trust-tier: 'untrusted'`, so fork code never enters the runner or daemon.
- **Opt-in label reviews on fork pull requests:** Copy [examples/workflows/pulld-commands.yml](../../examples/workflows/pulld-commands.yml) into `.github/workflows/pulld-commands.yml`.
  When a maintainer applies the `pulld:review` label, `pull_request_target` calls `run-fork-review.yml@v0` with zero checkout and outputs clamped to `post_review,comment`.
  Because `pulld-commands.yml` listens only to `pull_request_target`, it never overlaps with `pulld.yml`.

## Automations and fleet workflows

Copy [pulld-automations.yml](../../examples/workflows/pulld-automations.yml) into `.github/workflows/` to run automated checks on `schedule` and `workflow_dispatch`.
GitHub Actions pauses cron triggers after 60 days without commits.
Use these companion zero-LLM workflows to keep multi-repository fleets healthy:

- [pulld-fleet-automations.yml](../../examples/workflows/pulld-fleet-automations.yml): Dispatches `workflow_dispatch` from a central clock so automation workflows stay active.
- [pulld-fleet-digest.yml](../../examples/workflows/pulld-fleet-digest.yml): Updates one pinned GitHub issue (`<!-- pulld:state:fleet-digest -->`) with pull requests and state issues that need human attention.
- [pulld-stack-retarget.yml](../../examples/workflows/pulld-stack-retarget.yml): Retargets open stacked pull requests when their parent pull request merges.
