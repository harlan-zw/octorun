# Hardened non-root container for `octorun bridge` with read-only rootfs support.
#
# Build from this directory (installs Octorun from GitHub release tag v0.2.5):
#   docker build -t octorun-bridge:latest .
#
# Optional build args:
#   --build-arg OCTORUN_REF=v0.2.5
#   --build-arg INSTALL_CODEX=1
#   --build-arg INSTALL_CLAUDE=1
#   --build-arg UID=10001 --build-arg GID=10001

FROM node:24-slim AS build
ARG OCTORUN_REF=v0.2.5

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@11.22.0 --activate

WORKDIR /src
RUN git clone --depth 1 --branch "${OCTORUN_REF}" https://github.com/harlan-zw/octorun.git . \
  && pnpm install --frozen-lockfile \
  && pnpm build \
  && pnpm prune --prod

FROM node:24-slim AS runtime
ARG UID=10001
ARG GID=10001
ARG INSTALL_CODEX=0
ARG INSTALL_CLAUDE=0

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

# Optionally install vendor CLIs into the read-only image layer.
RUN if [ "$INSTALL_CODEX" = "1" ]; then npm install -g @openai/codex && npm cache clean --force; fi

RUN if getent passwd "${UID}" >/dev/null; then userdel -r "$(getent passwd "${UID}" | cut -d: -f1)"; fi \
  && if ! getent group "${GID}" >/dev/null; then groupadd --gid "${GID}" octorun; fi \
  && useradd --create-home --uid "${UID}" --gid "${GID}" --shell /bin/sh octorun \
  && mkdir -p /app /home/octorun/.claude /home/octorun/.codex /home/octorun/.local/bin /home/octorun/.local/state \
  && chown -R "${UID}:${GID}" /app /home/octorun

WORKDIR /app
COPY --from=build --chown=octorun:octorun /src/package.json ./
COPY --from=build --chown=octorun:octorun /src/node_modules ./node_modules
COPY --from=build --chown=octorun:octorun /src/dist ./dist

USER octorun
ENV HOME=/home/octorun
ENV XDG_STATE_HOME=/home/octorun/.local/state
ENV PATH="/home/octorun/.local/bin:/usr/local/bin:/usr/bin:/bin"

RUN if [ "$INSTALL_CLAUDE" = "1" ]; then curl -fsSL https://claude.ai/install.sh | bash; fi

ENTRYPOINT ["/bin/sh", "-c", "exec node /app/dist/cli.mjs bridge --relay \"$OCTORUN_RELAY_URL\" --providers \"${OCTORUN_BRIDGE_PROVIDERS:-claude,codex}\" --no-chat-proxy \"$@\"", "--"]
