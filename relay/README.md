# Pulld Cloudflare Relay

Deploy a private relay on Cloudflare Workers and Durable Objects for `/v1/jobs/review` and `/v1/chat/completions`.
The Durable Object hibernates when idle, so idle connections cost zero compute duration.

## Setup in 5 Steps

### 1. Install Dependencies

Open the `relay` directory and install packages.

```bash
cd relay
pnpm install
```

### 2. Deploy the Cloudflare Worker

Run one deploy command from the `relay` directory.

```bash
pnpm deploy
```

Note the deployed URL, such as `https://pulld-relay.<your-subdomain>.workers.dev`.

### 3. Configure Required Secrets and OIDC Allowlist

Generate a strong random bridge secret and set it on your deployed Cloudflare Worker.
For GitHub Actions callers, configure an OIDC allowlist (`PULLD_OIDC_ALLOWED_REPOS` or `PULLD_OIDC_ALLOWED_OWNERS`) so workflows authenticate with short-lived GitHub OIDC JWTs and zero repository secrets.
You can also set an optional `PULLD_CLIENT_TOKEN` for non-GitHub callers or `/v1/chat/completions`.

```bash
pnpm exec wrangler secret put PULLD_BRIDGE_SECRET
pnpm exec wrangler secret put PULLD_OIDC_ALLOWED_REPOS
# Optional static token fallback (also required for /v1/chat/completions):
pnpm exec wrangler secret put PULLD_CLIENT_TOKEN
```

- `PULLD_BRIDGE_SECRET`: Shared secret required by the `GET /worker/connect` handshake.
- `PULLD_OIDC_ALLOWED_REPOS`: Comma-separated `owner/repo` allowlist verified against GitHub's JWKS and bound to each job payload's `repository`.
- `PULLD_OIDC_ALLOWED_OWNERS`: Optional comma-separated GitHub owner allowlist for GitHub Actions OIDC JWTs.
- `PULLD_OIDC_ALLOWED_WORKFLOW_REFS`: Optional comma-separated `job_workflow_ref` allowlist (exact ref or `<owner>/<repo>/.github/workflows/<file>.yml@` prefix) so only approved Pulld workflows can call the relay.
- `PULLD_OIDC_AUDIENCE`: Optional expected JWT audience (defaults to the relay origin URL).
- `PULLD_CLIENT_TOKEN`: Optional static bearer token accepted by `POST /v1/jobs/review`, `POST /v1/jobs/conversation`, and `POST /v1/chat/completions`.

### 4. Configure Optional Fallback Secrets

If you want `/v1/chat/completions` requests to fall back when no bridge is online, set an OpenAI-compatible upstream.
Review jobs on `/v1/jobs/review` never use this fallback; they return HTTP `503` with `Retry-After: 30` when no review worker is available.

```bash
pnpm exec wrangler secret put FALLBACK_BASE_URL
pnpm exec wrangler secret put FALLBACK_API_KEY
pnpm exec wrangler secret put FALLBACK_MODEL
```

- `FALLBACK_BASE_URL`: Base URL such as `https://api.openai.com/v1`.
- `FALLBACK_API_KEY`: API key sent in the `Authorization: Bearer` header.
- `FALLBACK_MODEL`: Optional model name that overrides the incoming `model` field.

If you omit fallback secrets, the relay returns HTTP `503` with `Retry-After: 30` when no bridge is available.

### 5. Connect `pulld bridge` and Verify

Start the bridge on your machine with your relay URL and `PULLD_BRIDGE_SECRET`.
Then check the health endpoint.

```bash
curl https://pulld-relay.<your-subdomain>.workers.dev/health
```

A connected bridge returns `{ "ok": true, "connectedWorkers": 1, "activeJobs": 0, "providers": [...] }`.
The `providers` list aggregates provider readiness across connected bridges, deduplicated by `kind:id` with ready entries preferred.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Returns connected bridge count, active job count, and aggregated `providers` status. |
| `GET` | `/worker/connect` | Accepts hibernatable WebSocket connections from `pulld bridge`. |
| `POST` | `/v1/jobs/review` | Dispatches a structured pull request review job to a `review-job` capable bridge and returns the verified report. Accepts GitHub Actions OIDC JWTs or `PULLD_CLIENT_TOKEN`. |
| `POST` | `/v1/jobs/conversation` | Dispatches a review thread reply job to a `review-job` capable bridge. Accepts GitHub Actions OIDC JWTs or `PULLD_CLIENT_TOKEN`. |
| `POST` | `/v1/chat/completions` | Forwards OpenAI-compatible chat requests to an available bridge. Requires `PULLD_CLIENT_TOKEN`. |

## Optional Pool Routing

Send the `X-Pulld-Pool` header to isolate separate relay pools on one deployment.
If you omit the header, requests route to the `default` pool.
Pool names allow 1 to 64 letters, digits, dots, underscores, or hyphens.
