# DocuMind — Production Deployment

Production runs as one Docker Compose project (`documind-prod`) defined in
`docker-compose.prod.yml`. Development keeps using `backend/docker-compose.yml` + host-run
`npm start` / `npm run dev`; the two stacks don't share containers or volumes.

```
Internet ─► nginx (:80/:443, only public service)
              ├─ /            ─► frontend (unprivileged nginx, static Vite build)
              ├─ /api/*       ─► api:3000 (Express)         ─┐
              └─ /api/conversations/:id/messages/stream (SSE, unbuffered)
                                                             │  "data" network (internal, no egress)
   api / worker ─► postgres · redis · rabbitmq · minio · qdrant
   api (via edge) / worker (via egress) ─► HTTPS ─► Cloudflare Workers AI (api.cloudflare.com)
   prometheus (127.0.0.1:9090) ─► api:3000/metrics, worker:9464/metrics ─► grafana (127.0.0.1:3001)
```

| Network      | Members                                                     | Notes |
|--------------|-------------------------------------------------------------|-------|
| `edge`       | nginx, frontend, api                                        | only nginx publishes a port |
| `data`       | postgres, redis, rabbitmq, minio, qdrant, api, worker, migrate, prometheus | `internal: true`: no internet, no published ports |
| `egress`     | worker                                                      | outbound HTTPS to Cloudflare Workers AI (the api reaches it via `edge`) |
| `monitoring` | prometheus, grafana                                         | UIs bound to 127.0.0.1 |

## 1. Prerequisites

- Docker Engine 24+ with Compose v2.24+ (`docker compose version`).
- Hardware: 2+ vCPU, 4 GB RAM minimum (8 GB recommended), SSD. Model inference runs on
  Cloudflare Workers AI, so no GPU or local model storage is needed.
- Outbound HTTPS from the host to `api.cloudflare.com`, and a Cloudflare account with a
  Workers AI API token (§7).
- Disk: Postgres, MinIO (document originals) and Qdrant (~3 KB/chunk vector + payload) grow
  with your corpus — plan at least 3× the size of the uploaded documents, plus room for backups.
- A DNS name pointing at the host and a TLS certificate (or a TLS-terminating load balancer).

## 2. Environment variables

Every variable lives in `.env.production.example` (production) and `backend/.env.example`
(development). Main production settings:

| Variable | Purpose |
|---|---|
| `PUBLIC_ORIGIN` | Public URL, e.g. `https://documind.example.com`; used as the CORS allow-list (comma-separated, never `*`) |
| `TRUST_PROXY` | Reverse-proxy hops before the API: `1` = Nginx only, `2` = external LB + Nginx. Used so rate limiting sees the real client IP |
| `NGINX_HTTP_PORT` / `NGINX_HTTPS_PORT` | Host ports |
| `IMAGE_TAG` | Image tag to run (release tag / git SHA; used for rollback) |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | Owner/superuser. Only used for migrations and backups |
| `DB_API_PASSWORD` | Password of `documind_api`, the API's login (NOBYPASSRLS; tenant data only via `SET LOCAL ROLE documind_app`) |
| `DB_WORKER_PASSWORD` | Password of `documind_worker`, the worker's login (NOBYPASSRLS, NOINHERIT) |
| `DB_RUNTIME_PASSWORD` | Password of `documind_runtime` (BYPASSRLS), the previous shared login; no longer used by the API or worker, kept so an older image can be rolled back to |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `COOKIE_SECRET` | ≥ 32 chars each, all different |
| `REDIS_PASSWORD`, `RABBITMQ_USER`/`RABBITMQ_PASSWORD`, `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD`, `QDRANT_API_KEY` | Data-store credentials (all required) |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | Workers AI account (32 hex) and token — **required** (compose fails with `:?` if missing). Server-side only |
| `CLOUDFLARE_LLM_MODEL`, `CLOUDFLARE_EMBEDDING_MODEL`, `CLOUDFLARE_EMBEDDING_DIMENSION` | Default `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, `@cf/baai/bge-base-en-v1.5`, `768`. Optional tuning (`CLOUDFLARE_LLM_MAX_TOKENS`, timeouts, retries, batch size) is listed in `.env.production.example` |
| `QDRANT_COLLECTION`, `QDRANT_LEGACY_COLLECTION` | Default `documind_chunks_cf_bge_base_v1` (versioned, created by the worker); optional legacy collection cleaned on document deletion (§7) |
| `GRAFANA_ADMIN_USER` / `GRAFANA_ADMIN_PASSWORD`, `PROMETHEUS_PORT`, `GRAFANA_PORT` | Monitoring |
| `API_CPUS`/`API_MEMORY`, `WORKER_CPUS`/`WORKER_MEMORY`, `WORKER_REPLICAS` | Resource limits (§ Resources) |

In production the API **refuses to start** if `CORS_ORIGIN` is `*`/empty, if `COOKIE_SECRET` or the
MinIO keys still have their development defaults, if RabbitMQ uses `guest:guest`, or if
`CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` are missing (`CLOUDFLARE_API_BASE_URL` must be https).

## 3. Secrets

- Never commit `.env.production` (it's in `.gitignore`). Create it with `chmod 600`, or better, have
  your platform (Vault, AWS/GCP/Azure secret manager, GitHub Environment secrets) inject the same
  variables into the environment of `docker compose`.
- Generate each secret with `openssl rand -hex 32`. Use hex/URL-safe values, because several secrets
  are embedded in connection URLs.
- No secret is baked into any image: `.env` files are excluded by `.dockerignore`, and all
  configuration is read at runtime.
- Values passed as container environment are visible to anyone with Docker access on the host
  (`docker inspect`), so restrict the `docker` group. On Swarm/Kubernetes, map these variables from
  Docker/K8s secrets instead.
- Rotating: change the value, then `up -d` (for `DB_API_PASSWORD`, `DB_WORKER_PASSWORD` or
  `DB_RUNTIME_PASSWORD`, run `migrate` first; it re-applies the passwords). Rotating JWT secrets signs every user out.

## 4. Building images

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production build
# tag a release
IMAGE_TAG=v1.4.0 docker compose -f docker-compose.prod.yml --env-file .env.production build
```

| Image | Dockerfile | Contents |
|---|---|---|
| `documind-api` | `backend/Dockerfile` target `api` | Node 24.23.0 alpine3.25 (pinned tag), `npm ci --omit=dev`, tini (PID 1), user `node`, healthcheck `/health/ready` |
| `documind-worker` | `backend/Dockerfile` target `worker` | same base; healthcheck is the worker's `/health/ready` on :9464 |
| `documind-frontend` | `frontend/Dockerfile` | Vite build → nginx 1.27 alpine running as `nginx` on :8080 |

The migration runner ships in the `documind-api` image (`node migrate.js`).

## 5. Starting the production stack

```bash
cp .env.production.example .env.production   # fill in values
docker compose -f docker-compose.prod.yml --env-file .env.production up -d
docker compose -f docker-compose.prod.yml --env-file .env.production ps
```

Startup order is enforced with health checks: data stores become healthy → `migrate` runs
and exits 0 → `api` and `worker` start → `api` becomes ready → `nginx` starts. The application
also retries on its own: the worker reconnects to RabbitMQ with exponential backoff (up to 30 s),
the API reconnects lazily, and every service has `restart: unless-stopped`. Nothing depends on
Grafana, so the app keeps running when monitoring is down.

The examples below use `C="docker compose -f docker-compose.prod.yml --env-file .env.production"`.

## 6. Database migrations

```bash
$C run --rm migrate          # also runs automatically before api/worker on every `up`
```

`backend/migrate.js`:
- applies `backend/migrations/NNN_*.sql` in order, **each in its own transaction**;
- records every applied file with its SHA-256 in `schema_migrations`, and skips it on later
  runs; if an applied file was edited, the run fails (add a new migration instead);
- holds a PostgreSQL advisory lock, so two deploys cannot migrate at the same time;
- never drops or recreates the database;
- sets the `documind_api`, `documind_worker` and `documind_runtime` passwords from
  `DB_API_PASSWORD`, `DB_WORKER_PASSWORD` and `DB_RUNTIME_PASSWORD`, and in production disables
  login for `documind_app` (that role is only a `SET ROLE` target);
- logs JSON lines, verifies that every RLS table still has `FORCE ROW LEVEL SECURITY` and at least
  one policy, and **exits 1** if it doesn't, which blocks `api`/`worker` from starting.

Database roles:

| Role | Attributes | Used by |
|---|---|---|
| `documind_admin` (`POSTGRES_USER`) | superuser, table owner | migrations, backups only |
| `documind_runtime` | LOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, BYPASSRLS; no DDL rights; member of `documind_app` | API + worker connection pool |
| `documind_app` | NOLOGIN in prod, no BYPASSRLS | `SET LOCAL ROLE` target inside every tenant transaction, where RLS is enforced |

`BYPASSRLS` on the runtime role keeps the same visibility the system paths (auth, outbox, worker
bookkeeping) had before. It is checked against the *current* role, so it doesn't apply after
`SET LOCAL ROLE documind_app`.

Development: `cd backend && npm run migrate` (same runner, uses `DATABASE_URL`).

## 7. Model provider (Cloudflare Workers AI)

Embeddings (`@cf/baai/bge-base-en-v1.5`, 768-d, `cls` pooling) and answers
(`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) are served by the Cloudflare Workers AI REST API
(`POST https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/run/{model}`), called only
by the api and worker containers. There is no model container, volume or download step.

- **Token**: Cloudflare dashboard → My Profile → API Tokens → Create Token → *Workers AI*
  template (or *Account › Workers AI › Read* + *Edit*), scoped to one account. The account ID
  (32 hex) is on the Workers AI page. Put both in `.env.production`; api and worker must use the
  same account and model values.
- **Cost**: 10,000 neurons/day free, then $0.011 per 1,000 neurons (Workers Paid) — roughly
  130 neurons per chat answer, embeddings are cheap. Monitor in the Cloudflare dashboard
  (Workers AI → usage) and with the `ai_provider_errors_total{kind="quota"}` metric.
- **Embedding version**: every chunk stores `embedding_version` = `<model>#<pooling>` in Qdrant and
  in `document_chunks.embedding_version` (migration 015); retrieval filters on it. Changing the
  embedding model or pooling means a new `QDRANT_COLLECTION` plus re-indexing.
- **Upgrading from the previous local-model stack**: the old `documind_chunks` collection
  (nomic-embed-text vectors) is never modified; set `QDRANT_LEGACY_COLLECTION=documind_chunks`
  so deleting a document also cleans it. After `up -d` (which runs migration 015) and a
  `cloudflare_ai: up` readiness check, re-index:
  ```bash
  $C exec api node scripts/reindex-documents.js           # dry run: candidates + neuron estimate
  $C exec api node scripts/reindex-documents.js --apply   # flags: --org <uuid>, --limit N, --include-failed
  ```
  Until re-indexed, old documents return no results in chat. Once statuses are `ready`, chat
  cites sources and a new dry run shows 0 candidates, optionally clear
  `QDRANT_LEGACY_COLLECTION` and delete the old collection by hand. Old model containers and
  volumes left on the host are not removed automatically; delete them manually if unused. The
  full runbook is in `docs/render-deploy.md` §6.2.

## 8. Health checks

| Service | Check |
|---|---|
| api | `GET /health/ready`: Postgres, Redis, RabbitMQ, MinIO, Qdrant reachable; `cloudflare_ai` (token + both models found in the catalog, no inference; cached 60 s; `required: false` → `degraded`) |
| worker | `GET :9464/health/ready`: consumer attached + Postgres |
| nginx | `GET /nginx-health` |
| frontend | `GET :8080/index.html` |
| postgres | `pg_isready` · redis `PING` (authenticated) · rabbitmq `check_port_connectivity` |
| minio | `/minio/health/ready` · qdrant `/readyz` |

Public endpoints: `/health/live` and `/nginx-health`. Nginx returns 404 for `/health/ready`
(it lists your dependencies) and `/metrics`. To check them from the host:

```bash
$C exec api wget -qO- http://127.0.0.1:3000/health/ready
$C exec worker wget -qO- http://127.0.0.1:9464/health/ready
```

## 9. Nginx

Config lives in `deploy/nginx/` and is mounted read-only into `nginx:1.27-alpine`:

- `nginx.conf`: JSON access log that includes `request_id` (no query strings, cookies or bodies),
  1 MB default body limit, upstream keep-alive, and the `X-Request-Id` map. A safe client-supplied
  ID is kept; otherwise Nginx generates one, forwards it to the API and returns it in the response.
- `snippets/app-locations.conf`: routes, shared by the HTTP and HTTPS servers.
  - `~ ^/api/conversations/[^/]+/messages/stream$` (SSE): `proxy_buffering off`,
    `proxy_cache off`, `proxy_request_buffering off`, `gzip off`,
    `proxy_read_timeout`/`proxy_send_timeout 300s`, HTTP/1.1 upstream. The API also sends
    `X-Accel-Buffering: no` and a heartbeat every 15 s. Timeout budget: `CHAT_STREAM_TIMEOUT_MS`
    (120 s) < Nginx 300 s.
  - `= /api/documents` (upload): `client_max_body_size 12m` (the app allows 10 MB).
  - `/api/`: 120 s read timeout (non-streaming RAG waits for the full model answer).
  - `/`: SPA served by the `frontend` container. `index.html` is sent `no-cache`, and `/assets/*`
    are immutable (so rollbacks take effect immediately).
- `snippets/security-headers.conf`: CSP (`default-src 'self'`), `X-Frame-Options DENY`, `nosniff`,
  `Referrer-Policy`, `Permissions-Policy`, COOP, and HSTS only when the request is HTTPS.

Validate after edits: `$C exec nginx nginx -t && $C exec nginx nginx -s reload`.

## 10. HTTPS

**Option A: Nginx terminates TLS.** No certificates are generated or committed. Get them from
your CA or Let's Encrypt, then:

```bash
# /etc/documind/certs/fullchain.pem and privkey.pem, readable by root only
echo "TLS_CERT_DIR=/etc/documind/certs" >> .env.production
docker compose -f docker-compose.prod.yml -f deploy/docker-compose.tls.yml --env-file .env.production up -d
```

`deploy/docker-compose.tls.yml` swaps in `deploy/nginx/tls/documind-tls.conf`, which redirects HTTP
to HTTPS (`/.well-known/acme-challenge/` is served from `ACME_WEBROOT` for certbot webroot
renewals), and serves TLS 1.2/1.3 with HSTS. After renewing certificates, run `nginx -s reload`.

**Option B: external load balancer terminates TLS** (ALB, Cloud LB, Traefik…). Keep the HTTP
config and set `TRUST_PROXY=2`. Only if the LB is the *sole* path to Nginx, replace `$scheme` with
`$http_x_forwarded_proto` in `snippets/proxy-headers.conf`. Leave TLS verification enabled
between the LB and Nginx if you re-encrypt.

Auth cookies are always `HttpOnly; Secure; SameSite=Strict; Path=/`, host-only (no `Domain`),
with a 15-minute access token and 7-day refresh token. `Secure` means users must reach
DocuMind over HTTPS; browsers treat `http://localhost` as secure, so it only works over plain
HTTP for local verification.

## 11. Backups

```bash
ENV_FILE=.env.production scripts/db-backup.sh /var/backups/documind
```

This runs `pg_dump -Fc` inside the postgres container while the app stays online, writes to
`*.partial` and renames only on success, refuses empty output, checks the archive with
`pg_restore --list`, writes a `.sha256`, and prunes dumps older than `BACKUP_RETENTION_DAYS`
(default 14).

Recommended schedule (cron/systemd timer): daily dumps, 14 daily + 8 weekly + 12 monthly kept
off-host (object storage with versioning or object lock). Test a restore at least monthly.

Other state to back up:
- **MinIO** (document originals, the source of truth for re-processing): `mc mirror` from a
  one-off container on the `data` network, or snapshot the `documind-prod_minio_data` volume.
- **Qdrant**: derived data. It can be rebuilt by reprocessing documents, or snapshotted with the
  Qdrant snapshot API (`POST /collections/documind_chunks_cf_bge_base_v1/snapshots` with `api-key`).
- Redis (rate-limit counters) and RabbitMQ (transient jobs; the outbox in Postgres is the source
  of truth) don't need backups.
- Keep `.env.production` in your secret manager. Without it, a backup can't be used.

## 12. Restore

```bash
ENV_FILE=.env.production scripts/db-restore.sh /var/backups/documind/documind-<stamp>.dump documind_restore
```

The script verifies the checksum, **refuses to target the live database or any existing database**,
restores into a new database, and prints the migrations, RLS flags and row counts.

To promote a restored copy (a deliberate, manual step with downtime):
1. `$C stop nginx api worker`
2. Take a fresh backup of the current database (even if it's broken).
3. `$C exec postgres psql -U documind_admin -d postgres -c "ALTER DATABASE documind RENAME TO documind_broken_<date>;" -c "ALTER DATABASE documind_restore RENAME TO documind;"`
4. `$C run --rm migrate`, then `$C up -d`, and run the smoke test (§ Verification).
5. Drop `documind_broken_<date>` only after you've verified the restore.

Documents uploaded after the backup exist in MinIO but not in Postgres. Keep a matching MinIO
snapshot, or accept those orphaned objects.

## 13. Logs

Every service logs to stdout (json-file driver, 10 MB × 5 rotation per container).

```bash
$C logs -f api worker                         # JSON lines with requestId
$C logs nginx | grep '"request_id":"<id>"'    # follow one request across nginx → api
```

Tokens, passwords, cookies, connection strings, document text, prompts and model answers are never
logged. To ship logs, point a collector (Vector, Fluent Bit, Loki promtail) at the Docker json logs.

## 14. Monitoring

- Prometheus: `http://127.0.0.1:${PROMETHEUS_PORT}` (config `deploy/prometheus/prometheus.yml`,
  shared alert rules `backend/config/prometheus/alerts.yml`). It finds the api and every worker
  replica through Docker DNS.
- Grafana: `http://127.0.0.1:${GRAFANA_PORT}`, where the provisioned "DocuMind Overview"
  dashboard is the home page. Anonymous access and sign-up are disabled.
- Model-provider metrics: `llm_requests_total{mode,status}`, `llm_request_duration_seconds`,
  `llm_streams_active`, `ai_provider_retries_total{operation}`,
  `ai_provider_errors_total{operation,kind}`; alerts `DocuMindHighLLMErrorRate`,
  `DocuMindWorkersAIQuotaExhausted`, `DocuMindWorkersAIAuthFailure`.
- Remote access: `ssh -L 3001:127.0.0.1:3001 -L 9090:127.0.0.1:9090 <host>`.
- Optional: set `METRICS_TOKEN`, mount it as `/etc/prometheus/metrics_token` and uncomment the
  `authorization` blocks in `deploy/prometheus/prometheus.yml`.

## 15. Resources

| Service | Default limit | Guidance |
|---|---|---|
| api | 2 CPU / 1 GB | ~150 MB idle; scale with concurrent SSE streams |
| worker | 2 CPU / 2 GB | PDF parsing is memory-heavy; scale out with `WORKER_REPLICAS` (prefetch 1) |
| postgres | — | `DATABASE_POOL_MAX` (20) × (api + worker replicas) must stay below `max_connections` (100) |
| redis | 256 MB maxmemory | only rate-limit keys (TTL) |

## 16. Troubleshooting

| Symptom | Check |
|---|---|
| `migrate` exits 1 | `$C logs migrate`: a checksum mismatch means an applied migration was edited |
| api unhealthy | `$C exec api wget -qO- 127.0.0.1:3000/health/ready` shows which dependency is down |
| API exits "Invalid environment variables" | Production guards (§2): wildcard CORS / default secrets |
| Worker `not_ready` | RabbitMQ down; the worker retries automatically (`Worker dependencies unavailable; retrying`) |
| Documents stuck in `processing` | `$C logs worker`; `$C exec rabbitmq rabbitmqctl list_queues name messages` (see the `.dlq` queue) |
| Chat answer appears all at once | Something in front of Nginx is buffering. Disable response buffering for the stream path on your LB/CDN |
| Stream cut after ~60 s | An upstream LB idle timeout is < 300 s. Raise it (heartbeats are every 15 s) |
| 413 on upload | The file is over 10 MB, or an outer proxy has a smaller body limit |
| Cookies not set | The site must be served over HTTPS (`Secure` cookies) |
| RAG says it has no context | After the migration: documents not re-indexed yet, run `scripts/reindex-documents.js` (§7). Otherwise check the document is `ready` |
| Readiness `degraded`, `cloudflare_ai` down | `$C logs api`: 401/403 = token scope or account mismatch; 5007 = model id typo or deprecated model (check the Workers AI catalog); network = no outbound HTTPS |
| Uploads fail, error code 3036 / `kind="quota"` | Daily free allocation exhausted (resets 00:00 UTC) — wait or upgrade, then reprocess / re-index with `--include-failed` |
| Worker: "refusing to mix" | `QDRANT_COLLECTION` points at the old collection — use `documind_chunks_cf_bge_base_v1` |
| Worker: "dimension mismatch" | `CLOUDFLARE_EMBEDDING_DIMENSION` doesn't match the model (768 for bge-base) |
| Chat stream ends with `LLM_STREAM_ERROR` | Upstream error, stream ended without `[DONE]`, or idle > 30 s (`CLOUDFLARE_STREAM_IDLE_TIMEOUT_MS`); see `ai_provider_errors_total{operation="llm_stream"}` |
| 429 on login | Auth limit is 20 attempts / 15 min per client IP per route; check `TRUST_PROXY` behind LBs |

## 17. Rollback

1. **Application images**: images are tagged by `IMAGE_TAG`. To roll back:
   `IMAGE_TAG=<previous> $C up -d --no-build api worker frontend`. The frontend's `index.html` is
   uncached, so browsers pick up the old build right away.
2. **Migrations**: they are forward-only and additive. Before deploying a release that contains a
   migration, take a backup (§11). An older app version runs fine against an additive schema.
   For a destructive migration, ship the reverse change as a *new* numbered migration. Never edit
   or delete an applied file.
3. **Database restore**: only for data corruption. Follow §12 (restore to a new database, then
   manually swap). Nothing in this repository restores over live data automatically.
4. **Configuration**: keep `.env.production` versioned in your secret manager. To roll back, restore
   the previous version, then `$C up -d` (containers whose environment changed are recreated).
   Nginx config changes: revert the file, then `nginx -t && nginx -s reload`.

## 18. Google sign-in (optional)

"Continue with Google" uses the OAuth 2.0 authorization-code flow with PKCE, handled entirely by
the API (`google-auth-library`). The browser never sees a Google token or a DocuMind token in a
URL: the callback sets the usual HttpOnly session cookies and redirects to
`APP_BASE_URL/auth/google/complete?status=…` (or `?error=…`) carrying only a short result code.
With the three variables unset, the button shows "isn't set up on this server" and nothing else changes.

**Google Cloud Console** (APIs & Services):
1. *OAuth consent screen*: user type External (or Internal for a Workspace-only deployment), app
   name, support email, authorized domain = your public domain. Scopes: `openid`, `email`,
   `profile` only (non-sensitive; no verification review needed). While in *Testing*, only listed
   test users can sign in; publish the app for everyone.
2. *Credentials → Create credentials → OAuth client ID → Web application*.
   - Authorized JavaScript origins: not needed (no Google JavaScript runs in the browser).
   - Authorized redirect URIs — exactly, per environment:
     - production: `https://<your-domain>/api/auth/google/callback`
     - development (Vite proxy): `http://localhost:5173/api/auth/google/callback`
3. Copy the client ID and secret into the secret store / `.env` (never into Git or `VITE_*`).

**Variables** (API container only):

| Variable | Notes |
|---|---|
| `GOOGLE_CLIENT_ID` | `…apps.googleusercontent.com` |
| `GOOGLE_CLIENT_SECRET` | secret; server-side only |
| `GOOGLE_CALLBACK_URL` | must equal the registered redirect URI; path `/api/auth/google/callback`; https and a public host in production |
| `APP_BASE_URL` | frontend origin (already used for invitation links); required when Google is on |

All three `GOOGLE_*` set → enabled; none set → disabled; a partial or invalid set → the API
refuses to start, naming the variable (values are never printed).

**Production wiring — not done yet, needs approval:** `docker-compose.prod.yml` does not pass
`APP_BASE_URL` or any `GOOGLE_*` variable to the `api` service. Add them to its environment (and
placeholders to `.env.production.example`) before enabling. The API reaches
`oauth2.googleapis.com` and `www.googleapis.com` through the `edge` network; Nginx needs no change
(`/api/auth/google/*` is under `/api/*`). Redis must be ≥ 6.2 (the one-time state uses `GETDEL`;
the stack runs `redis:7-alpine`).

**Behaviour to know:**
- No new migration: it uses migration 009 (`oauth_accounts`, nullable `password_hash`, `avatar_url`).
- A Google email matching an existing password account is **refused**, never linked automatically.
  The owner signs in with the password, opens *Account* (click the name in the sidebar) and uses
  *Link Google account*, which re-checks the password and requires the same verified email.
- New Google users get no organization; they land on onboarding. Invitations are still accepted
  explicitly, and the in-memory invitation token does not survive the redirect to Google, so the
  user reopens the invitation link afterwards (the sign-in pages say so).
- Refused conflicts are logged as `Google sign-in refused` (event `oauth_email_conflict` /
  `oauth_link_identity_in_use`) with user ids only.
- Unlinking Google, and setting a password on a Google-only account, are not implemented.

## Verification

After every deploy:

```bash
node scripts/prod-smoke-test.mjs https://documind.example.com
# or from inside the Docker network (bypasses host port-forwarding):
docker run --rm --network documind-prod_edge -v "$PWD:/repo:ro" node:24.23.0-alpine3.25 \
  node /repo/scripts/prod-smoke-test.mjs http://nginx
```

The smoke test creates its own uniquely named users and organizations (existing data is never
touched). It covers the frontend, security headers, request IDs, auth/cookies, RBAC, upload →
processing, RAG, SSE progressive streaming through Nginx, persistence, and cross-tenant rejection.
It needs `backend/node_modules` (it uses `pdf-lib` to generate a test PDF).

The backend unit tests never call Cloudflare: they run against an in-process fake Workers AI
server (`backend/tests/helpers/fake-cloudflare.js`, started by `tests/global-setup.js`). To check a
real account and token before a deploy, run the opt-in live test from `backend/`:

```bash
CLOUDFLARE_LIVE_TESTS=1 CLOUDFLARE_ACCOUNT_ID=<account-id> CLOUDFLARE_API_TOKEN=<token> \
  npx jest -c jest.test.config.js tests/ai/cloudflare_live.test.js
```
