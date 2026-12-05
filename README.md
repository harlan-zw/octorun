# Octorun

Run reactive GitHub workflows with your own agent provider.
Review pull requests from GitHub Actions or a self-hosted controller.
Follow results through overview comments, grouped findings, thread replies, and check runs.

## Why Octorun

Hosted code review bots lock you into one vendor's model billing and opaque prompts.
Ad-hoc scripts inside GitHub Actions lack diff scoping, thread replies, and credential isolation.
Octorun runs structured task chains with your chosen API key, local CLI subscription, or Ollama model.
Use it directly in GitHub Actions for fast setup.
Run the standalone controller when you need webhooks and SQLite state.

## Features

- ⚡ **GitHub Actions review and command workflows:** Trigger reviews on `pull_request`, `@octorun review`, finding thread replies, `octorun:review` labels, or schedules.
- 🌉 **Job-Dispatch Relay with OIDC:** Run `octorun bridge --no-chat-proxy` with a Cloudflare Durable Object or Node relay. The Cloudflare Durable Object relay supports GitHub Actions OIDC (`id-token: write`, zero static secrets), while the Node relay uses `OCTORUN_CLIENT_TOKEN`. Local CLIs (`claude`, `codex`, `ollama`) review diff JSON without uploading OAuth tokens or running PR code locally.
- 🔁 **Local setup and provider failover:** Verify logins with `octorun auth` and generate secrets or GitHub Actions workflows with `octorun setup`. Fail over across local agent providers on capacity or transient errors.
- 🛡️ **Gated reviews and sandboxed proofs:** Score changes with a Direction check and pre-review gate. Inspect code with read-only workspace tools and run `node-permission` or `bwrap` proofs.
- 💾 **Durable standalone controller:** Run `octorun serve` with SQLite state, GitHub App webhooks, polling, repository policy limits, and restart recovery.

## Setup

Octorun requires Node.js 24 or newer.
`@harlan-zw/octorun` is currently distributed through GitHub Releases (`v0.3.0`) and source checkouts, with no npm registry package yet.
Each release includes a pre-bundled `dist/action.mjs` with zero runtime `npm install` overhead in GitHub Actions.

### Option 1: GitHub Actions with an API key (fastest)

Use this path when you have an OpenAI-compatible API key and want zero local infrastructure.

1. Add your provider key as the repository secret `OCTORUN_API_KEY`.
2. Create `.github/workflows/octorun-review.yml` in your repository:

```yaml
name: Octorun Review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

concurrency:
  group: octorun-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true

permissions:
  contents: read
  pull-requests: write
  issues: write

jobs:
  review:
    if: github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft
    runs-on: ubuntu-24.04
    steps:
      - name: Checkout pull request
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false

      - name: Run Octorun review
        uses: harlan-zw/octorun@v0.3.0 # Pin to the full release commit SHA in production
        with:
          provider: http
          api-key: ${{ secrets.OCTORUN_API_KEY }}
          proof-mode: node-permission
          github-token: ${{ secrets.GITHUB_TOKEN }}
```

3. Open a pull request to trigger your first review.
4. For public repositories that accept fork pull requests, use the two-workflow pattern in [GitHub Actions and Bridge](docs/guides/github-ci-bridge.md).

### Option 2: GitHub Actions with Job-Dispatch Relay (local CLIs)

Use this path to review pull requests with your local `claude`, `codex`, or `ollama` setup.
Read [COMPLIANCE.md](COMPLIANCE.md) before connecting a personal subscription to CI.

Install the `octorun` CLI globally from the `v0.3.0` GitHub tag:

```bash
pnpm add --global github:harlan-zw/octorun#v0.3.0
octorun version
```

If you prefer a local checkout tarball, run these commands from the repository root:

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm pack --out /tmp/octorun.tgz
pnpm add --global /tmp/octorun.tgz
```

If pnpm reports a missing global binary directory, run `pnpm setup` and open a new shell first.

Then authenticate your local CLI, generate relay files, and connect the bridge:

```bash
# 1. Check local CLI readiness or launch native login (octorun auth claude / octorun auth codex)
octorun auth

# 2. Deploy the Cloudflare relay in relay/ (or run octorun relay on a reachable host)
# 3. Generate ~/.config/octorun/bridge.env and .github/workflows/octorun-review.yml
octorun setup --mode bridge \
  --relay https://octorun-relay.<your-subdomain>.workers.dev \
  --write-env \
  --write-workflow

# 4. Load bridge.env and start the local bridge in review-job-only mode
set -a; . ~/.config/octorun/bridge.env; set +a
octorun bridge \
  --relay "$OCTORUN_RELAY_URL" \
  --providers claude,codex \
  --no-chat-proxy
```

Set `OCTORUN_RELAY_URL` as a GitHub repository variable and `OCTORUN_CLIENT_TOKEN` as a repository secret.
To isolate the local bridge from `~/.ssh`, `~/.config/gh`, and local repositories, follow the [Bridge Sandbox Guide](docs/guides/sandbox.md).

### Option 3: Standalone GitHub App controller

Use this path when you want a persistent Linux service with webhooks, polling, and SQLite recovery.
Install the CLI as shown above, set `OCTORUN_GITHUB_PRIVATE_KEY`, and initialize your configuration:

```bash
octorun init --repository your-org/your-repository --app-id 123 --model your-provider-model
octorun doctor --online
octorun serve
```

Follow [First review](docs/guides/first-review.md) for App permissions, Claude login setup, webhooks, and polling.

## Guides

| Guide | Task |
| --- | --- |
| [GitHub Actions and Bridge](docs/guides/github-ci-bridge.md) | Run Octorun in GitHub Actions with API keys, Job-Dispatch Relay, or fork-safe workflows |
| [Bridge Sandbox](docs/guides/sandbox.md) | Isolate `octorun bridge` with Linux Bubblewrap (`bwrap`) or Docker |
| [Provider Compliance](COMPLIANCE.md) | Choose credential boundaries that match vendor terms |
| [First review](docs/guides/first-review.md) | Configure a standalone GitHub App controller and run a review |
| [Workflows](docs/guides/workflows.md) | Select presets, chain tasks, and load trusted workflow definitions |
| [Operations](docs/guides/operations.md) | Inspect runs, pause admission, back up, restore, and recover state |
| [GitHub Actions examples](examples/workflows/) | Copy ready-to-use review, command, fork-safe, and scheduled GitHub Actions workflows |
| [Sandbox templates](examples/sandbox/) | Copy hardened systemd `bwrap` and Docker Compose templates for `octorun bridge` |
| [Configuration example](examples/config.yaml) | Copy a complete standalone controller configuration |
| [Extraction design](docs/ideas/architecture.md) | Read the architecture design and acceptance criteria |
| [Vocabulary](GLOSSARY.md) | Look up workflow, task, event, agent provider, finding, and repository policy |

## API

The package exports the runtime, store, workflow parser, task contracts, and service factory.
Register custom task implementations with `createRunner`.
Every task capability must stay within the operator repository policy.
Repository configuration cannot register executable JavaScript.

Focused entry points include `@harlan-zw/octorun/config`, `@harlan-zw/octorun/server`, `@harlan-zw/octorun/github`, `@harlan-zw/octorun/review`, and `@harlan-zw/octorun/providers`.
See [Workflows](docs/guides/workflows.md) for a custom task example.

## License

[MIT](LICENSE.md).
