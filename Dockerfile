FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@11.22.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml build.config.ts tsconfig.json tsconfig.build.json tsconfig.consumer.json ./
COPY src ./src
COPY scripts ./scripts
COPY test/fixtures/public-consumer.ts ./test/fixtures/public-consumer.ts
RUN pnpm install --frozen-lockfile && pnpm build && pnpm prune --prod

FROM node:24-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends git bubblewrap ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN useradd --create-home --uid 10001 octorun \
  && mkdir -p /config /state /repos \
  && chown -R octorun:octorun /config /state /repos /app
USER octorun
ENV XDG_CONFIG_HOME=/config
ENV XDG_STATE_HOME=/state
EXPOSE 3333
ENTRYPOINT ["node", "/app/dist/cli.mjs"]
CMD ["serve", "--config", "/config/octorun/config.yaml"]
