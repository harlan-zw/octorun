# Pulld

Self-hosted, zero-API-key, agent-agnostic pull request daemon for GitHub primitives.

Run coding agents on your own machine with your existing CLI logins.
Keep OAuth tokens and API keys off GitHub runners.
GitHub Actions authenticates to your Cloudflare relay with OIDC (`id-token: write`), uploads a stripped repository snapshot, runs optional in-runner verification, and publishes safe outputs.

## Architecture

- **Cloudflare Relay (`relay/`):** Stateless Durable Object hub that verifies GitHub Actions OIDC tokens and streams job events over WebSockets.
- **Self-Hosted Daemon (`pulld start`):** Connects outbound to the relay, runs local agent CLIs inside an isolated sandbox, and proposes structured GitHub outputs.
- **Safe Outputs Publisher (`pulld action`):** Validates proposals in GitHub Actions against `allowedOutputs` and protected paths before posting comments, reviews, labels, issues, or draft pull requests.
- **Warm Verify Loop:** Applies `propose_patch` diffs on the runner, executes your `verify` command, and streams failure output back to the live agent for up to `max-verify-rounds` retries.

## Quickstart

Pulld requires Node.js 24 or newer.

### 1. Start the local daemon

Install Pulld, check local agent CLIs, generate your profile, and connect to your relay:

```bash
pulld auth
pulld init --relay https://pulld-relay.<your-subdomain>.workers.dev
export PULLD_DAEMON_TOKEN="<your-daemon-token>"
pulld start --relay https://pulld-relay.<your-subdomain>.workers.dev
```

For Linux hosts, install [examples/sandbox/pulld-daemon-bwrap.service](examples/sandbox/pulld-daemon-bwrap.service) to isolate the daemon with Bubblewrap (`bwrap`).

### 2. Add a GitHub Actions workflow

Set `PULLD_RELAY_URL` as a repository variable. No static relay secret is required.

```yaml
name: Pulld Review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
  id-token: write
  contents: write
  pull-requests: write
  issues: write

jobs:
  review:
    uses: harlan-zw/pulld/.github/workflows/run.yml@main
    with:
      relay-url: ${{ vars.PULLD_RELAY_URL }}
      prompt: Review this pull request diff for bugs and regressions.
      agent: auto
      allowed-outputs: post_review,comment
      verify: pnpm test:run
```

For public fork pull requests, call `.github/workflows/run-fork-review.yml` (zero checkout, `trust-tier: untrusted`, clamped to `post_review,comment`).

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

## Agent Drivers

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
  authorizeJob: job => ok(undefined),
})
```

Focused package entry points: `pulld`, `pulld/protocol`, `pulld/profile`, `pulld/daemon`, `pulld/drivers`, `pulld/publisher`, and `pulld/github`.

## License

[MIT](LICENSE.md).
