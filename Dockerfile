# syntax=docker/dockerfile:1.7
#
# LMSafe: a self-hosted Hugging Face model and dataset archiver.
#
#   docker build -t lmsafe .
#   docker run -p 7860:7860 -v lmsafe-data:/data --env-file .env lmsafe
#
# Published multi-arch images: ghcr.io/nsttt/lmsafe (see .github/workflows/release.yml).
#
ARG NODE_VERSION=26

# ---------------------------------------------------------------------- build
# Runs on the builder's own architecture: the output (web assets, a bundled
# server and pure-JS production dependencies) is the same for every platform,
# so multi-arch builds don't have to emulate this stage.
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-slim AS build
ENV CI=true
# Node 25+ no longer ships Corepack, so install the pinned pnpm directly.
RUN npm install --global pnpm@12.18.0 && pnpm --version
WORKDIR /src

# Dependencies first, for layer caching.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

COPY . .
# The server build migrates a throwaway dev database so reylo can type and
# compile the SQL; the resulting bundle embeds queries and migrations.
# --no-optional leaves out reylo's native engine binaries: only its CLI uses
# them, never the bundled server, and they would be the builder's architecture.
RUN pnpm --filter @lmsafe/web build \
 && pnpm --filter @lmsafe/server build \
 && pnpm --filter @lmsafe/server deploy --prod --no-optional /out \
 && cp -r apps/web/dist /out/web

# -------------------------------------------------------------------- runtime
FROM node:${NODE_VERSION}-slim
LABEL org.opencontainers.image.title="LMSafe" \
      org.opencontainers.image.description="Self-hosted safe for Hugging Face models and datasets." \
      org.opencontainers.image.source="https://github.com/Nsttt/lmsafe" \
      org.opencontainers.image.licenses="MIT"
# UV_THREADPOOL_SIZE: Node runs filesystem calls on a small thread pool. A NAS
# that stops answering on a hard mount pins those threads; a bigger pool keeps
# the API and the other stores responsive while it is gone.
ENV NODE_ENV=production \
    UV_THREADPOOL_SIZE=16 \
    LMSAFE_HOME=/data \
    LMSAFE_HOST=0.0.0.0 \
    LMSAFE_PORT=7860 \
    LMSAFE_WEB_DIR=/app/web
WORKDIR /app
COPY --from=build --chown=node:node /out ./
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 7860
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.LMSAFE_PORT||7860)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
STOPSIGNAL SIGTERM
CMD ["node", "--enable-source-maps", "dist/main.js"]
