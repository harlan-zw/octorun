# Provider Compliance Guide

Octorun runs reviews through your own agent provider.
Choose a supported mode that matches your provider terms and repository trust boundary.

## Supported zero-risk modes

| Mode | Configuration | Where credentials live | Best for |
| --- | --- | --- | --- |
| BYO API key | `provider: http` | GitHub Actions secret (`OCTORUN_API_KEY`) | Teams and public repositories |
| Local open-weight models | `ollama` (direct or `relay-mode: chat`) | Local machine (no cloud quota) | Offline or zero-cost local models |
| Job-Dispatch relay | `relay-url` + `relay-mode: job` | Local machine inside official CLIs | Personal subscriptions running reviews from CI |
| Single-user Claude CLI in Actions | `provider: claude` + `CLAUDE_CODE_OAUTH_TOKEN` | GitHub Actions secret from `claude setup-token` | Single-user repositories using Anthropic's documented token flow |

## How Octorun handles provider credentials

Octorun never reads, stores, extracts, or proxies provider OAuth tokens.
You authenticate directly with each official CLI on your own machine:

- Claude: `claude auth login`
- Codex: `codex login`
- Antigravity: `agy login`

In `relay-mode: job` (the default when `relay-url` is set), GitHub Actions sends one review job payload to `/v1/jobs/review`.
Your local bridge invokes the unmodified official CLI on your own machine and returns only the verified review report.
Your credentials stay local, and Octorun never exposes an OpenAI-compatible proxy over consumer subscriptions.

Reserve `relay-mode: chat` (`/v1/chat/completions`) for local open-weight servers such as Ollama or paid API endpoints.

## Provider-specific guidance

### Claude and Claude Max

- Run the unmodified `claude` CLI directly (via Job-Dispatch on your machine or single-user `CLAUDE_CODE_OAUTH_TOKEN` created with `claude setup-token`).
- Do not route Claude Max quota through `claude-agent-acp` or third-party harnesses; Anthropic excludes third-party harnesses from Max subscription quota.
- Keep `CLAUDE_CODE_OAUTH_TOKEN` limited to your own single-user repositories.

### OpenAI Codex

- OpenAI documents CI/CD authentication at [learn.chatgpt.com/docs/auth/ci-cd-auth](https://learn.chatgpt.com/docs/auth/ci-cd-auth) for private repositories only.
- When using a personal Codex login, prefer Job-Dispatch (`relay-mode: job`) so `auth.json` stays on your own machine and jobs run serially.
- For public repositories or shared team CI, use a standard API key (`provider: http`).

### Google Antigravity (`agy`)

- Review the terms at [antigravity.google/terms](https://antigravity.google/terms) before automating headless runs.
- Run only the unmodified headless `agy` CLI through Job-Dispatch (`relay-mode: job`).
- Never expose `agy` behind a raw `/v1/chat/completions` proxy (`relay-mode: chat`).

## Public repositories and fork pull requests

Never grant `pull-requests: write` or expose provider secrets to a job that checks out untrusted fork code.
Use the fork-safe two-workflow pattern in [docs/guides/github-ci-bridge.md](./docs/guides/github-ci-bridge.md) so Stage 1 runs read-only and Stage 2 publishes verified artifacts with zero code checkout.
