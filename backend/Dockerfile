# syntax=docker/dockerfile:1
# DocuMind backend image — one image, two runtime targets:
#   docker build --target api    -t documind-api    backend/
#   docker build --target worker -t documind-worker backend/
# The migration runner (migrate.js) ships in the same image and is invoked as a one-off command.

# Pinned instead of the floating 24-alpine tag: Node 24.23.0 bundles undici 7.30.2, which includes
# every undici advisory fix (7.30.1+) relevant to the built-in fetch. Keep in step with
# Dockerfile.api and frontend/Dockerfile. Digest when pinned:
# sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54
ARG NODE_VERSION=24.23.0-alpine3.25

# ── deps: production dependencies only, from the lockfile ───────────────────────
FROM node:${NODE_VERSION} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# --omit=optional: the only optional dependencies are pdfjs-dist's canvas (never installs on Alpine;
# its install script pulls in a vulnerable tar) and path2d-polyfill (used only together with canvas),
# and pg's pg-cloudflare (Cloudflare Workers runtime only). Text extraction, Postgres, MinIO and Qdrant
# were verified without them. Revisit if a dependency ever ships platform binaries as optionals.
RUN npm ci --omit=dev --omit=optional --no-audit --no-fund && npm cache clean --force

# ── runtime base: minimal, non-root, tini as PID 1 for signal forwarding ────────
FROM node:${NODE_VERSION} AS runtime
RUN apk add --no-cache tini
# Phase 5.9: traceability. Build with
#   --build-arg GIT_COMMIT=$(git rev-parse HEAD) --build-arg BUILD_DATE=$(date -u +%Y-%m-%dT%H:%M:%SZ)
# The commit is also exposed at GET /health/version (Render sets RENDER_GIT_COMMIT itself).
ARG GIT_COMMIT=unknown
ARG BUILD_DATE=unknown
LABEL org.opencontainers.image.title="documind-backend" \
      org.opencontainers.image.revision="${GIT_COMMIT}" \
      org.opencontainers.image.created="${BUILD_DATE}"
ENV APP_GIT_COMMIT=${GIT_COMMIT}
ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false
WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json migrate.js ./
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node src ./src
COPY --chown=node:node scripts ./scripts
# No .env is copied (see .dockerignore): all configuration and secrets come from the runtime environment.
USER node
ENTRYPOINT ["/sbin/tini", "--"]

# ── api ─────────────────────────────────────────────────────────────────────────
FROM runtime AS api
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-3000}/health/ready" || exit 1
CMD ["node", "src/server.js"]

# ── worker ──────────────────────────────────────────────────────────────────────
FROM runtime AS worker
EXPOSE 9464
# Phase 4.4 (R3): liveness only. /health/ready runs a PostgreSQL query, and polling it every 15 s
# kept a scale-to-zero database (Neon) permanently awake; Docker never acts on "unhealthy" here
# (restart policy unless-stopped). /health/ready stays available for on-demand checks.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=5 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${WORKER_METRICS_PORT:-9464}/health/live" || exit 1
CMD ["node", "src/worker.js"]
