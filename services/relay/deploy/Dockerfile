# syntax=docker/dockerfile:1

# The redcolumn relay (Live Sessions without a Microsoft account) and the web app it serves, in one
# small image. The relay has no dependencies of its own; only the web app's build needs the workspace.
# Build from the repository root:  docker build -f services/relay/deploy/Dockerfile -t redcolumn-relay .

FROM node:24-trixie-slim AS web
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@11.20.0 --activate
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile --ignore-scripts --filter "@nb/web..." \
  && pnpm --filter @nb/web build

FROM node:24-trixie-slim
RUN groupadd --gid 10001 relay && useradd --uid 10001 --gid 10001 --home-dir /app --shell /usr/sbin/nologin relay
WORKDIR /app
COPY services/relay/package.json ./
COPY services/relay/src ./src
COPY --from=web /src/apps/web/dist ./web
RUN mkdir -p /data && chown -R relay:relay /data
USER relay
ENV RELAY_HOST=0.0.0.0 \
    RELAY_PORT=8787 \
    RELAY_DATA=/data \
    RELAY_WEB=/app/web
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + process.env.RELAY_PORT + '/relay/v1/info').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "--experimental-strip-types", "/app/src/cli.ts"]
