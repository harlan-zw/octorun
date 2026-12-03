# Run Octorun in GitHub Actions

Use Octorun inside GitHub Actions without running a webhook server.
Choose one of three execution modes based on your agent provider and repository trust boundary.

| Mode | Where PR code runs | Where the agent provider runs | Best for |
| --- | --- | --- | --- |
| 1. GitHub CI + API key | GitHub hosted VM | Cloud API | Fast setup with zero local infrastructure |
| 2. GitHub CI + `octorun bridge` | GitHub hosted VM | Your machine via Cloudflare Durable Object relay | Local subscriptions (Claude, Codex, OpenCode, Agy) |
| 3. Self-hosted runner | Your runner host | Same host directly | Private repositories on trusted hardware |

## Mode 1: GitHub CI with an API key

Use this mode for a 60-second setup with zero server maintenance.

1. Copy [octorun-review.yml](../../examples/workflows/octorun-review.yml) to `.github/workflows/octorun-review.yml`.
2. Add your provider key as the repository secret `OCTORUN_API_KEY`.
3. Set the `model` input to your target model.
4. Open a pull request to trigger the GitHub Actions workflow.

The GitHub Actions job checks out the pull request inside an ephemeral GitHub VM.
Octorun reads the diff, runs optional sandboxed proofs, and posts an overview comment and grouped inline review.
The `concurrency` block cancels superseded runs when new commits arrive.

## Mode 2: GitHub CI with `octorun bridge` and Cloudflare Durable Object relay

Use this mode to power GitHub Actions reviews with your local Claude, Codex, OpenCode, or Agy subscription.
Untrusted pull request code stays isolated inside the GitHub Actions VM.
Your local machine receives only review prompts over an authenticated relay connection.

```mermaid
flowchart LR
  GH[GitHub Actions VM<br/>untrusted PR checkout] -->|HTTPS + client token| DO[Cloudflare Durable Object Relay]
  LOCAL[Your Machine<br/>octorun bridge] -->|Outbound WebSocket| DO
  LOCAL --> AGENT[Local Agent Provider<br/>Claude, Codex, OpenCode, Agy]
```

### Set up the relay and bridge

1. Deploy the Cloudflare Durable Object relay in `relay/` (see [relay/README.md](../../relay/README.md)) and note its Worker URL, such as `https://octorun-relay.<your-subdomain>.workers.dev`.
2. Set `OCTORUN_CLIENT_TOKEN` and `OCTORUN_BRIDGE_SECRET` on the Cloudflare Worker.
3. Start the local bridge on your machine so it connects outbound to the relay using `OCTORUN_BRIDGE_SECRET`.
4. Set the repository variable `OCTORUN_RELAY_URL` to your Worker URL (with or without `/v1`).
5. Set the repository secret `OCTORUN_CLIENT_TOKEN` to the relay client token.
6. Copy [octorun-review.yml](../../examples/workflows/octorun-review.yml) into `.github/workflows/`.

When `relay-url` is set, Octorun appends `/v1` when omitted and routes OpenAI-compatible turns to `/v1/chat/completions`.
It authenticates with `INPUT_API_KEY`, `OCTORUN_CLIENT_TOKEN`, or `OCTORUN_API_KEY`.
Your machine never exposes an inbound port and never checks out untrusted pull request code.

## Mode 3: Self-hosted GitHub Actions runner

Use this mode only for private repositories where all pull request authors are trusted.

1. Install Node.js 24 and your local CLI (such as `claude` or an ACP adapter) on your self-hosted runner.
2. Copy [octorun-review.yml](../../examples/workflows/octorun-review.yml) and change `runs-on` to `self-hosted`.
3. Configure the action step with `provider: claude` (or `provider: acp` with `command`).

```yaml
- name: Run Octorun review
  uses: harlan-zw/octorun@v0.2.0
  with:
    provider: claude
    model: claude-opus-5-5
    proof-mode: node-permission
    github-token: ${{ secrets.GITHUB_TOKEN }}
```

Do not attach a self-hosted runner to a public repository.
Public pull requests can run arbitrary code on the runner host.

## Public repositories: fork-safe two-workflow pattern

For public repositories, split review execution from GitHub comment publishing across two GitHub Actions workflows.
Never grant `pull-requests: write` to a GitHub Actions job that checks out untrusted pull request code.

1. Copy [octorun-fork-safe-review.yml](../../examples/workflows/octorun-fork-safe-review.yml) to `.github/workflows/octorun-fork-safe-review.yml`.
2. Copy [octorun-fork-safe-publish.yml](../../examples/workflows/octorun-fork-safe-publish.yml) to `.github/workflows/octorun-fork-safe-publish.yml`.
3. Keep the `workflows:` name in the publish file identical to the `name:` in the review file.

### How the two stages stay isolated

- **Stage 1 (`pull_request`, read-only):** runs with `permissions: { contents: read }`, `dry-run: 'true'`, and `output-file: octorun-review.json`.
  It uploads the verified review artifact and holds zero write tokens.
- **Stage 2 (`workflow_run`, trusted):** runs with `permissions: { pull-requests: write, issues: write }` and zero code checkout.
  It downloads `octorun-review.json` and invokes Octorun with `publish-file`.

Before posting any comment or review, `publish-file` enforces four checks:

1. Parses the JSON artifact strictly with `parseReviewReport`, verifying finding fingerprints, bounds, and commit SHA format.
2. Confirms `artifact.repository` matches `GITHUB_REPOSITORY`.
3. Queries GitHub to confirm the pull request is still open.
4. Confirms the live pull request head and base commits match `artifact.headSha` and `artifact.baseSha`.

If any check fails, Octorun refuses to publish and exits with an error.
For fork pull requests that require repository secrets in Stage 1, gate secret access with a GitHub Environment requiring maintainer approval.
