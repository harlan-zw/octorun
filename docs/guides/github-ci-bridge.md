# Run Octorun in GitHub Actions

Use Octorun inside GitHub Actions without running a webhook server.
Choose an execution mode based on your agent provider, provider terms, and repository trust boundary.
Read [COMPLIANCE.md](../../COMPLIANCE.md) before connecting a personal subscription to CI.

| Mode | Where PR code runs | Where the agent provider runs | Best for |
| --- | --- | --- | --- |
| 1. GitHub CI + API key | GitHub hosted VM | Cloud API (`provider: http`) | Fast team setup with zero local infrastructure |
| 2. GitHub CI + Job-Dispatch relay (default) | GitHub hosted VM | Your machine via `octorun bridge` | Personal subscriptions (`claude`, `codex`, `agy`) and local Ollama |
| 3. Single-user Claude CLI in Actions | GitHub hosted VM | GitHub hosted VM (`provider: claude`) | Single-user repositories using `claude setup-token` |
| 4. Self-hosted runner | Your runner host | Same host directly | Private repositories on trusted hardware |

## Quickstart with `octorun setup` and `octorun auth`

Run the local setup commands on your machine to check CLI logins and wire up the Job-Dispatch relay:

```bash
# 1. Authenticate directly with your official CLI (Octorun never reads or stores OAuth tokens)
claude auth login   # or: codex login, agy login

# 2. Verify installed CLIs and provider readiness
octorun auth

# 3. Generate relay secrets and configure your GitHub Actions workflow
octorun setup
```

`octorun auth` checks which local CLIs are signed in and ready.
`octorun setup` creates your relay configuration and prints the repository variable and secret values to add on GitHub.

## Mode 1: GitHub CI with an API key

Use this mode for a 60-second setup with zero server maintenance.

1. Copy [octorun-review.yml](../../examples/workflows/octorun-review.yml) to `.github/workflows/octorun-review.yml`.
2. Add your provider key as the repository secret `OCTORUN_API_KEY`.
3. Set the `model` input to your target model and leave `OCTORUN_RELAY_URL` unset.
4. Open a pull request to trigger the GitHub Actions workflow.

The GitHub Actions job checks out the pull request inside an ephemeral GitHub VM.
Octorun reads the diff, runs optional sandboxed proofs, and posts an overview comment and grouped inline review.
The `concurrency` block cancels superseded runs when new commits arrive.

## Mode 2: GitHub CI with Job-Dispatch relay (default for `relay-url`)

Job-Dispatch (`relay-mode: job`) is the default protocol whenever `relay-url` is set.
GitHub Actions gathers the pull request snapshot and trusted default-branch rules using `GITHUB_TOKEN`, then sends one authenticated `POST /v1/jobs/review` job to the relay.
Your local bridge runs the review with your unmodified local CLI (`claude`, `codex`, `agy`) or Ollama and returns only the verified `ReviewReport`.
GitHub Actions checks that `headSha` and `repository` match the live pull request before posting comments.

```mermaid
flowchart LR
  GH[GitHub Actions VM<br/>untrusted PR checkout + GITHUB_TOKEN] -->|POST /v1/jobs/review<br/>Bearer client token| DO[Cloudflare Durable Object Relay]
  LOCAL[Your Machine<br/>octorun bridge] -->|Outbound WebSocket| DO
  LOCAL --> AGENT[Unmodified Local CLI / Ollama<br/>claude, codex, agy, ollama]
  DO -->|Verified ReviewReport| GH
```

### Set up the relay and local bridge

1. Run `octorun auth` to confirm your local CLI is logged in.
2. Deploy the Cloudflare Durable Object relay in `relay/` (see [relay/README.md](../../relay/README.md)) and note its Worker URL, such as `https://octorun-relay.<your-subdomain>.workers.dev`.
3. Set `OCTORUN_CLIENT_TOKEN` and `OCTORUN_BRIDGE_SECRET` on the Cloudflare Worker (or run `octorun setup`).
4. Start `octorun bridge` on your machine so it connects outbound to the relay using `OCTORUN_BRIDGE_SECRET`.
5. Set the repository variable `OCTORUN_RELAY_URL` to your Worker URL.
6. Set the repository secret `OCTORUN_CLIENT_TOKEN` to the relay client token.
7. Copy [octorun-review.yml](../../examples/workflows/octorun-review.yml) into `.github/workflows/`.

Your machine never opens an inbound port and never checks out untrusted pull request code.
If your local bridge is briefly reconnecting, GitHub Actions automatically retries HTTP `503` responses (respecting `Retry-After`, up to 2 retries within 60 seconds).

### Optional chat proxy mode (`relay-mode: chat`)

Set `relay-mode: chat` only when proxying an OpenAI-compatible local server such as Ollama or a paid API endpoint through `/v1/chat/completions`.
Do not use `relay-mode: chat` to proxy consumer subscriptions (see [COMPLIANCE.md](../../COMPLIANCE.md)).

## Mode 3: Single-user Claude CLI in GitHub Actions

For your own single-user repositories, you can run the unmodified `claude` CLI inside GitHub Actions using Anthropic's documented setup token:

1. Run `claude setup-token` locally and save the token as repository secret `CLAUDE_CODE_OAUTH_TOKEN`.
2. Install the `claude` CLI in a step before Octorun.
3. Pass `provider: claude`, `model: claude-opus-5-5`, and `CLAUDE_CODE_OAUTH_TOKEN` in `env:`.

See [COMPLIANCE.md](../../COMPLIANCE.md) for single-user scope requirements.

## Mode 4: Self-hosted GitHub Actions runner

Use this mode only for private repositories where all pull request authors are trusted.

1. Install Node.js 24 and your local CLI (such as `claude`) on your self-hosted runner.
2. Copy [octorun-review.yml](../../examples/workflows/octorun-review.yml) and change `runs-on` to `self-hosted`.
3. Configure the action step with `provider: claude` (or `provider: acp` with `command`).

```yaml
- name: Run Octorun review
  uses: harlan-zw/octorun@v0.2.5
  with:
    provider: claude
    model: claude-opus-5-5
    proof-mode: node-permission
    github-token: ${{ secrets.GITHUB_TOKEN }}
```

Do not attach a self-hosted runner to a public repository.
Public pull requests can run arbitrary code on the runner host.

## Scheduled weekly routines

To run a repository-scoped weekly review routine, copy [octorun-scheduled-routine.yml](../../examples/workflows/octorun-scheduled-routine.yml) into `.github/workflows/`.
The workflow combines `on: schedule` with `workflow_dispatch` so you can also trigger runs on demand.
GitHub Actions pauses scheduled workflows automatically after 60 days without commits; re-enable the workflow or trigger `workflow_dispatch` if it pauses.

## Public repositories: fork-safe two-workflow pattern

For public repositories, split review execution from GitHub comment publishing across two GitHub Actions workflows.
Never grant `pull-requests: write` to a GitHub Actions job that checks out untrusted pull request code.

1. Copy [octorun-fork-safe-review.yml](../../examples/workflows/octorun-fork-safe-review.yml) to `.github/workflows/octorun-fork-safe-review.yml`.
2. Copy [octorun-fork-safe-publish.yml](../../examples/workflows/octorun-fork-safe-publish.yml) to `.github/workflows/octorun-fork-safe-publish.yml`.
3. Keep the `workflows:` name in the publish file identical to the `name:` in the review file.

### How the two stages stay isolated

- **Stage 1 (`pull_request`, read-only):** runs with `permissions: { contents: read }`, `dry-run: 'true'`, and `output-file: octorun-review.json`.
  Works with both direct API keys and Job-Dispatch (`relay-mode: job`).
  Uploads the verified review artifact and holds zero write tokens.
- **Stage 2 (`workflow_run`, trusted):** runs with `permissions: { pull-requests: write, issues: write }` and zero code checkout.
  Downloads `octorun-review.json` and invokes Octorun with `publish-file`.

Before posting any comment or review, `publish-file` enforces four checks:

1. Parses the JSON artifact strictly with `parseReviewReport`, verifying finding fingerprints, bounds, and commit SHA format.
2. Confirms `artifact.repository` matches `GITHUB_REPOSITORY`.
3. Queries GitHub to confirm the pull request is still open.
4. Confirms the live pull request head and base commits match `artifact.headSha` and `artifact.baseSha`.

If any check fails, Octorun refuses to publish and exits with an error.
For fork pull requests that require repository secrets in Stage 1, gate secret access with a GitHub Environment requiring maintainer approval.
