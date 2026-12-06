# Run your first review

Set up Pulld in five steps with zero API keys on GitHub runners.
You need Node.js 24 or newer, one local agent CLI login, a Cloudflare account for the relay, and one GitHub repository.

## 1. Authenticate a local agent CLI

Install and sign in to at least one supported CLI (`claude`, `codex`, `agy`, or `opencode`).
Check that Pulld detects your local driver:

```bash
pulld auth
```

Pulld invokes your local CLI directly and never reads or uploads your OAuth tokens.

## 2. Deploy the Cloudflare relay

Deploy the Durable Object relay from `relay/` (see [relay/README.md](../../relay/README.md)).
Note the deployed Worker URL, such as `https://pulld-relay.<your-subdomain>.workers.dev`.

Configure two relay settings on the Worker:

- `PULLD_DAEMON_TOKEN`: Shared token used by your local daemon over outbound WebSocket.
- `PULLD_OIDC_ALLOWED_REPOS` or `PULLD_OIDC_ALLOWED_OWNERS`: GitHub Actions OIDC allowlist so workflows authenticate with short-lived OIDC JWTs and zero repository secrets.

## 3. Start the local daemon

Generate `~/.config/pulld/profile.yaml` and connect your daemon to the relay:

```bash
pulld init --relay https://pulld-relay.<your-subdomain>.workers.dev
export PULLD_DAEMON_TOKEN="<your-daemon-token>"
pulld start --relay https://pulld-relay.<your-subdomain>.workers.dev
```

Confirm your daemon is online from another terminal:

```bash
pulld ps --relay https://pulld-relay.<your-subdomain>.workers.dev
```

For production Linux hosts, run `pulld start` inside Bubblewrap using [Sandbox the Pulld Daemon](sandbox.md).

## 4. Add the zero-touch GitHub Actions workflow

1. In GitHub Settings, add the organization or repository variable `PULLD_RELAY_URL` with your relay Worker URL.
2. Add `.github/workflows/pulld.yml` to your repository (see [examples/workflows/pulld.yml](../../examples/workflows/pulld.yml)):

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

3. Optionally add `.pulld.yaml` on your default branch to choose review roles, ignored paths, and merge gates.

## 5. Trigger and inspect your first review

Open a non-draft pull request from a branch in the repository, or comment `@pulld review` on an open pull request.

1. GitHub Actions mints a short-lived OIDC token and dispatches the job to `PULLD_RELAY_URL`.
2. Pulld posts a live `Reviewing` status comment on the pull request while the daemon runs.
3. Your local daemon inspects the stripped snapshot, evaluates the diff, and sends structured proposals back to the runner.
4. Safe Outputs Publisher validates the proposals against `allowed-outputs` and replaces the placeholder with the final review.

Monitor or manage jobs from your terminal at any time:

```bash
pulld ps --relay https://pulld-relay.<your-subdomain>.workers.dev
pulld watch <jobId> --relay https://pulld-relay.<your-subdomain>.workers.dev
pulld cancel <jobId> --relay https://pulld-relay.<your-subdomain>.workers.dev
```

## Next steps

- [Configure workflows](workflows.md) for `.pulld.yaml`, presets, fork reviews, and plugins.
- [Run Pulld in GitHub Actions](github-ci-bridge.md) for reusable workflows and fleet helpers.
- [Sandbox the Pulld Daemon](sandbox.md) to isolate `pulld start` with Bubblewrap or Docker.
