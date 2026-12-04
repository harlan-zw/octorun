# Vision

Octorun runs reactive GitHub workflows and pull request reviews using the operator's own agent provider.

Optimize for operator control, strict trust boundaries, and zero vendor lock-in.
Run cleanly in GitHub Actions, over the Job-Dispatch Relay, or as a durable standalone controller with SQLite state.
Keep repository configuration declarative and read from the trusted default branch so untrusted pull requests cannot expand permissions.

## What belongs

- Typed workflow planning, gated pull request reviews, finding deduplication, and sandboxed proof execution.
- Local CLI bridges (`claude`, `codex`, `ollama`) and HTTP agent providers with clean credential isolation and failover.
- Durable SQLite state, webhook and polling ingestion, repository policy enforcement, and restart recovery.
- Lean, zero-bloat runtime modules and clear entry points under `src/` and `relay/`.

## What to reject

- Letting repository configuration execute arbitrary shell commands, JavaScript, or unallowlisted actions.
- Uploading personal OAuth tokens to remote relays or running untrusted pull request code unsandboxed on local hosts.
- Vendor lock-in to a single hosted model, proprietary review SaaS, or hosted control plane.
- Expanding a workflow or preset beyond its operator repository policy.
- Heavy runtime dependencies or opaque prompt frameworks that hide what the agent provider sends and receives.
