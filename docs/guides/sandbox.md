# Sandbox the Octorun Bridge

Run `octorun bridge` inside an OS-level sandbox on your machine.
This guide pairs with [GitHub Actions and Bridge](github-ci-bridge.md) and the templates in [examples/sandbox/](../../examples/sandbox/).

## Four-layer threat model

Octorun isolates untrusted pull request data through four independent layers.
An OS sandbox adds Layer 4 so a vendor CLI bug or prompt injection cannot reach host files.

```mermaid
flowchart TB
  L1["Layer 1: GitHub Actions VM<br/>Untrusted PR checkout stays on GitHub"]
  L2["Layer 2: Outbound WebSocket<br/>Bridge dials relay over WSS; zero inbound ports"]
  L3["Layer 3: CLI tool lockout<br/>--no-chat-proxy, disabled tools, stripped env"]
  L4["Layer 4: OS sandbox<br/>bwrap or Docker hides ~/.ssh, ~/.config/gh, repos, bridge.env"]
  L1 --> L2 --> L3 --> L4
```

| Layer | Boundary | What it prevents |
| --- | --- | --- |
| 1. No local PR execution | GitHub Actions checks out the pull request and sends structured diff JSON only. | Malicious build scripts, `postinstall` hooks, and git hooks never run on your machine. |
| 2. Outbound-only WebSocket | `octorun bridge` connects outbound to the relay over WSS with `OCTORUN_BRIDGE_SECRET`. | Your machine opens zero listening ports and exposes no local HTTP server. |
| 3. CLI tool lockout | `--no-chat-proxy` allows structured review jobs only; vendor CLIs run locked down. | `claude` runs with `--tools ""`, `--disallowedTools *`, empty MCP config, and an env allowlist; `codex` runs `codex exec --sandbox read-only` with an env allowlist. |
| 4. OS filesystem and namespace sandbox | `bwrap` or Docker masks your home directory and isolates PID and IPC namespaces. | Even if a vendor CLI escapes its flags, it cannot read `~/.ssh`, `~/.config/gh`, repositories, or `bridge.env`. |

## Option 1: Linux Bubblewrap (`bwrap`) systemd user service

Use this setup on Linux hosts running systemd (Ubuntu 24.04+, Debian 12+, Fedora, or Arch).
Start from [octorun-bridge-bwrap.service](../../examples/sandbox/octorun-bridge-bwrap.service).

### Prerequisites

Install `bubblewrap` and authenticate your local CLIs before starting the service:

```bash
sudo apt-get update && sudo apt-get install -y bubblewrap
octorun auth
```

Verify that `~/.config/octorun/bridge.env` exists with mode `600` (created by `octorun setup --mode bridge --write-env`).

### How the `bwrap` boundary works

- **Namespace isolation:** `--unshare-pid`, `--unshare-ipc`, `--unshare-uts`, `--die-with-parent`, and `--new-session` isolate processes, IPC, hostname, and controlling terminals.
- **Masked home directory:** `--tmpfs %h` replaces your real home directory with an empty memory filesystem.
- **Read-only system paths:** `/usr`, `/etc`, `/run/systemd/resolve`, and standard library directories mount read-only.
- **Read-only CLI binaries:** `%h/.local/bin`, `%h/.local/share/pnpm`, and `%h/.local/share/claude` mount read-only so the bridge cannot modify executables.
- **Scoped auth mounts only:** Only `%h/.claude`, `%h/.claude.json`, and `%h/.codex` bind-mount read-write so vendor CLIs can refresh OAuth tokens.
- **Hidden secrets and repos:** `~/.ssh`, `~/.config/gh`, `~/.config/octorun/bridge.env`, and local code repositories do not exist inside the sandbox.
- **Environment injection:** systemd reads `EnvironmentFile=%h/.config/octorun/bridge.env` before launching `bwrap`.
  Octorun strips `OCTORUN_BRIDGE_SECRET` and `OCTORUN_CLIENT_TOKEN` before spawning `claude` or `codex`.

### Why the unit omits `NoNewPrivileges=yes` on Ubuntu 24.04+

Ubuntu 24.04 and newer enable AppArmor unprivileged user namespace restrictions by default (`kernel.apparmor_restrict_unprivileged_userns=1`).
Bubblewrap relies on its AppArmor profile transition to create user namespaces.
Setting `NoNewPrivileges=yes` in the systemd unit blocks that AppArmor transition and causes `bwrap` to exit with `Permission denied`.
Omit `NoNewPrivileges=yes` in the user unit because `bwrap` drops capabilities and sets `PR_SET_NO_NEW_PRIVS` itself before executing `octorun`.

### Install and enable the unit

1. Copy the template to your systemd user directory:

```bash
mkdir -p ~/.config/systemd/user
cp examples/sandbox/octorun-bridge-bwrap.service ~/.config/systemd/user/octorun-bridge.service
```

2. Edit `~/.config/systemd/user/octorun-bridge.service` if Node.js, pnpm, or `octorun` lives in a custom path (such as `~/.nvm` or `~/.volta`).
   Mount any custom runtime directory with `--ro-bind`.
3. Reload systemd, enable lingering if you want the bridge to survive logout, and start the unit:

```bash
systemctl --user daemon-reload
systemctl --user enable --now octorun-bridge.service
systemctl --user status octorun-bridge.service
```

4. Check live logs:

```bash
journalctl --user -u octorun-bridge.service -f
```

### Verify the sandbox boundary

Run a quick shell check with the same `bwrap` mounts to confirm sensitive files are absent:

```bash
bwrap \
  --unshare-pid --unshare-ipc --unshare-uts --die-with-parent --new-session \
  --ro-bind /usr /usr \
  --ro-bind-try /bin /bin \
  --ro-bind-try /lib /lib \
  --ro-bind-try /lib64 /lib64 \
  --ro-bind-try /sbin /sbin \
  --ro-bind /etc /etc \
  --ro-bind-try /run/systemd/resolve /run/systemd/resolve \
  --proc /proc --dev /dev --tmpfs /tmp \
  --tmpfs "$HOME" \
  --bind-try "$HOME/.claude" "$HOME/.claude" \
  --bind-try "$HOME/.codex" "$HOME/.codex" \
  -- /bin/sh -c 'ls -la "$HOME"; test ! -e "$HOME/.ssh" && test ! -e "$HOME/.config/gh" && test ! -e "$HOME/.config/octorun/bridge.env" && echo "SANDBOX_OK"'
```

Expected output ends with `SANDBOX_OK` and lists only `.claude` and `.codex` (if present) inside `$HOME`.

## Option 2: Cross-platform Docker container

Use Docker on macOS, Windows (WSL2 or Docker Desktop), or Linux hosts where `bwrap` is unavailable.
Start from [Dockerfile](../../examples/sandbox/Dockerfile) and [docker-compose.yml](../../examples/sandbox/docker-compose.yml).

### How the Docker boundary works

- **Read-only root filesystem:** `read_only: true` blocks all writes outside explicit `tmpfs` and auth mounts.
- **Dropped Linux capabilities:** `cap_drop: [ALL]` removes all kernel capabilities.
- **No privilege escalation:** `security_opt: [no-new-privileges:true]` blocks setuid and capability elevation.
- **Non-root user:** The container runs as `octorun` (UID `10001`).
- **Ephemeral scratch storage:** `/tmp` and `/home/octorun/.local/state` mount as `tmpfs` for per-turn temporary files.
- **Scoped auth mounts:** Compose binds only `~/.claude` and `~/.codex` into `/home/octorun/`.
  Compose never mounts host `~/.ssh`, `~/.config/gh`, repositories, or `bridge.env`.

### Build and run with Docker Compose

1. Create `~/.config/octorun/bridge.env` with `octorun setup --mode bridge --relay <relay-url> --write-env` and authenticate your chosen CLI (`claude auth login` or `codex login`).
2. Review [examples/sandbox/Dockerfile](../../examples/sandbox/Dockerfile) and enable the vendor CLI build argument you need (`INSTALL_CODEX=1` or `INSTALL_CLAUDE=1`).
   Create `~/.claude` and `~/.codex` on the host before starting Compose.
   Otherwise Docker creates root-owned directories.
3. Build and start the container from `examples/sandbox/`:

```bash
cd examples/sandbox
docker compose build --build-arg INSTALL_CODEX=1
docker compose up -d
docker compose logs -f octorun-bridge
```

If your host UID differs from `10001`, set `OCTORUN_UID=$(id -u) OCTORUN_GID=$(id -g)` for both `docker compose build` and `docker compose up -d`.
Matching IDs let the container read and refresh files in `~/.claude`, `~/.codex`, and the `tmpfs` state directory.

### Run directly with `docker run`

If you prefer a single command without Compose:

```bash
docker run --rm -it \
  --read-only \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  --tmpfs /tmp:rw,noexec,nosuid \
  --tmpfs "/home/octorun/.local/state:rw,nosuid,uid=${OCTORUN_UID:-10001},gid=${OCTORUN_GID:-10001},mode=0700" \
  --env-file "$HOME/.config/octorun/bridge.env" \
  -v "$HOME/.claude:/home/octorun/.claude" \
  -v "$HOME/.codex:/home/octorun/.codex" \
  octorun-bridge:latest
```

To use a local Ollama server running on the host from inside Docker, set `OCTORUN_BRIDGE_PROVIDERS=ollama` and pass `--base-url http://host.docker.internal:11434`.

## Troubleshooting

- **`bwrap: setting up uid map: Permission denied`:** Confirm `NoNewPrivileges=yes` is not set in the systemd unit and that the `bubblewrap` AppArmor profile is installed (`/etc/apparmor.d/bwrap`).
- **`octorun: not found` inside `bwrap`:** Add `--ro-bind` for the directory containing your `node` and `octorun` binaries and include it in `Environment=PATH=...`.
- **Auth permission errors in Docker:** Rebuild the image with `--build-arg UID=$(id -u) --build-arg GID=$(id -g)` so container ownership matches your host auth directories.
- **DNS resolution failures inside `bwrap`:** Keep `--ro-bind-try /run/systemd/resolve /run/systemd/resolve` and `--ro-bind /etc /etc` so `/etc/resolv.conf` targets remain readable.
