# Pulld Cloudflare Relay

Deploy a private relay on Cloudflare Workers and Durable Objects for Pulld jobs, snapshots, and WebSocket event streams.
The Durable Object hibernates when idle, so idle connections cost zero compute duration.

## Setup in 4 Steps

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

Generate a strong random daemon token and set it on your deployed Cloudflare Worker.
For GitHub Actions callers, configure an OIDC allowlist (`PULLD_OIDC_ALLOWED_REPOS` or `PULLD_OIDC_ALLOWED_OWNERS`) so workflows authenticate with short-lived GitHub OIDC JWTs and zero repository secrets.

```bash
pnpm exec wrangler secret put PULLD_DAEMON_TOKEN
pnpm exec wrangler secret put PULLD_OIDC_ALLOWED_REPOS
```

- `PULLD_DAEMON_TOKEN`: Shared secret for daemon `/ws/daemon` handshakes and local CLI access.
- `PULLD_BRIDGE_SECRET`: Legacy fallback alias used when `PULLD_DAEMON_TOKEN` is unset.
- `PULLD_OIDC_ALLOWED_REPOS`: Comma-separated `owner/repo` allowlist verified against GitHub JWKS and bound to each job repository.
- `PULLD_OIDC_ALLOWED_OWNERS`: Optional comma-separated GitHub owner allowlist for GitHub Actions OIDC JWTs.
- `PULLD_OIDC_ALLOWED_WORKFLOW_REFS`: Optional comma-separated `job_workflow_ref` allowlist (exact ref or `<owner>/<repo>/.github/workflows/<file>.yml@` prefix; trailing `@` rules accept `refs/heads/`, `refs/tags/`, or a 40-char hex SHA and reject `refs/pull/`).
- `PULLD_OIDC_ALLOWED_TRUSTED_ACTORS`: Optional comma-separated GitHub logins permitted to run trusted-tier jobs.
- `PULLD_OIDC_AUDIENCE`: Optional expected JWT audience (defaults to the relay origin URL).
- `PULLD_OIDC_ISSUER`: Optional OIDC issuer override (defaults to `https://token.actions.githubusercontent.com`).
- `PULLD_OIDC_JWKS_URL`: Optional OIDC JWKS URL override.

### 4. Connect `pulld start` and Verify

Start the daemon on your machine with your relay URL and `PULLD_DAEMON_TOKEN`.

```bash
pulld start
```

Then check the health endpoint.

```bash
curl https://pulld-relay.<your-subdomain>.workers.dev/health
```

A connected daemon returns `{ "ok": true, "connectedWorkers": 1, "activeJobs": 0, "providers": [...] }`.
The `providers` list aggregates agent provider readiness across connected daemons, deduplicated by `kind:id` with ready entries preferred.

## Snapshot Storage

Snapshots expire automatically after 15 minutes via Durable Object alarms.
When no R2 bucket is bound, the relay stores snapshots in chunked Durable Object SQLite rows.
To offload large snapshots to R2, uncomment the `SNAPSHOTS` bucket binding in `relay/wrangler.jsonc`.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Returns connected daemon count (`connectedWorkers`), active job count, and aggregated `providers` readiness. |
| `GET` | `/v1/ps` | Lists connected daemons and recent jobs. Accepts GitHub Actions OIDC JWTs or `PULLD_DAEMON_TOKEN`. |
| `POST` | `/v1/jobs` | Creates a job, clamps trust tier and outputs for OIDC callers, and dispatches it to a ready daemon. |
| `POST` | `/v1/jobs/:id/cancel` | Cancels a queued or running job and notifies subscribed clients and the assigned daemon. |
| `PUT` | `/v1/snapshots/:id` | Uploads a temporary repository snapshot (15-minute TTL). Accepts GitHub Actions OIDC JWTs or `PULLD_DAEMON_TOKEN`. |
| `GET` | `/v1/snapshots/:id` | Downloads a repository snapshot before expiry. Accepts GitHub Actions OIDC JWTs or `PULLD_DAEMON_TOKEN`. |
| `GET` | `/ws/daemon` | Accepts hibernatable WebSocket connections from `pulld start`. Authenticates via `DaemonHello` using `PULLD_DAEMON_TOKEN`. |
| `GET` | `/ws/client` | Accepts hibernatable WebSocket connections for live job events, `afterSeq` replay, and verify feedback. |

## Optional Pool Routing

Send the `X-Pulld-Pool` header or `pool` query parameter to isolate separate relay pools on one deployment.
If you omit both, requests route to the `default` pool.
Pool names allow 1 to 64 letters, digits, dots, underscores, or hyphens.
