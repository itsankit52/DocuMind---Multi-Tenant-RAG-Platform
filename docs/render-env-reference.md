# DocuMind — Render Environment Variable Reference

This document is the single source of truth for every environment variable that must be set
when deploying DocuMind on Render.  It is **not** a substitute for
`.env.production.example`, which documents the Docker Compose stack.

External services required before setting these variables:

| Service | Purpose | Free tier |
|---|---|---|
| Render PostgreSQL | Primary database | Yes (1 GB) |
| Render Redis | Rate limiting | Yes (25 MB) |
| CloudAMQP | RabbitMQ message queue | Yes (Little Lemur) |
| Backblaze B2 | Document file storage (S3-compatible) | Yes (10 GB) |
| Qdrant Cloud | Vector search | Yes (1 GB) |
| Cloudflare Workers AI | Embeddings + LLM generation (HTTPS API) | Yes (10,000 neurons/day, then pay-per-use) |

---

## Secret generation

Run once per secret before filling in the values below:

```bash
# Each command produces a 64-character hex string — use a fresh one per secret
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Never reuse the same value for `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, and
`COOKIE_SECRET`.  Never commit these values.

---

## Service: documind-api

**Dockerfile:** `backend/Dockerfile.api`
**Root directory:** `backend`
**Health check path:** `/health/ready`

### Runtime

| Variable | Required | Value | Notes |
|---|---|---|---|
| `NODE_ENV` | **Yes** | `production` | Enables production guards in env.js |
| `PORT` | No | *(leave unset)* | Render injects PORT automatically; env.js defaults to 3000 |
| `TRUST_PROXY` | **Yes** | `1` | Render terminates TLS and forwards X-Forwarded-For through one hop. Without this, rate limiting sees Render's internal IP instead of the real client IP |
| `SHUTDOWN_TIMEOUT_MS` | No | `20000` | Default is 20 s; keep below Render's 30 s stop timeout |

### Database

| Variable | Required | Value | Notes |
|---|---|---|---|
| `DATABASE_URL` | **Yes** | *(Render PostgreSQL Internal URL)* | Copy from your Render PostgreSQL service → Info → Internal Database URL |
| `WORKER_DATABASE_URL` | No | *(same as DATABASE_URL)* | Set to the same Internal URL unless you have created a separate `documind_worker` login (migration 013 creates it; set its password via `migrate.js` with `DB_WORKER_PASSWORD`) |

### Redis

| Variable | Required | Value | Notes |
|---|---|---|---|
| `REDIS_URL` | **Yes** | *(Render Redis Internal URL)* | Copy from your Render Redis service → Info → Internal Redis URL.  Render's free Redis has no password; the URL includes no auth credentials |

### Authentication & cookies

| Variable | Required | Value | Notes |
|---|---|---|---|
| `JWT_ACCESS_SECRET` | **Yes** | 64-char hex | Minimum 32 chars enforced by Zod.  Using 64 is recommended |
| `JWT_REFRESH_SECRET` | **Yes** | 64-char hex | Must be different from JWT_ACCESS_SECRET |
| `JWT_ACCESS_EXPIRATION` | No | `15m` | Default; change only if you need shorter or longer sessions |
| `JWT_REFRESH_EXPIRATION` | No | `7d` | Default |
| `COOKIE_SECRET` | **Yes** | 64-char hex | Signs the cookie parser.  Must NOT be `documind_default_cookie_signing_secret_32chars` — env.js rejects that value in production |
| `COOKIE_SAME_SITE` | **Yes** | `None` | `documind-api.onrender.com` and `documind-web.onrender.com` are on separate public suffixes (both are distinct eTLD+1 origins per the Public Suffix List).  `SameSite=Strict` (the default) silently drops auth cookies on every cross-site XHR — login appears to work but every subsequent API call returns 401.  `SameSite=None` requires HTTPS; `Secure=true` is enforced automatically when this is set to `None` |

### CORS & frontend origin

| Variable | Required | Value | Notes |
|---|---|---|---|
| `CORS_ORIGIN` | **Yes** | `https://documind-web.onrender.com` | The exact URL of your Render frontend service.  Wildcard (`*`) is blocked in production by env.js.  `credentials: true` is set in app.js so the browser sends cookies; a wildcard origin is incompatible with credentialed requests regardless |
| `APP_BASE_URL` | Recommended | `https://documind-web.onrender.com` | Used to build invitation links in API responses (`/invite#token=…`).  When unset, invitation create/resend responses return `inviteUrl: null` and no link is generated.  Must be a bare https origin — no path, query, or fragment |

### RabbitMQ (CloudAMQP)

Sign up at cloudamqp.com → create a Little Lemur (free) instance → copy the AMQP URL.

| Variable | Required | Value | Notes |
|---|---|---|---|
| `RABBITMQ_URL` | **Yes** | `amqp://user:pass@bunny.rmq.cloudamqp.com/vhost` | Full AMQP connection URL from CloudAMQP dashboard.  `amqps://` (TLS) is also accepted.  `amqp://guest:guest@...` is blocked in production by env.js |
| `RABBITMQ_USER` | **Yes** | *(from CloudAMQP)* | The username component of the AMQP URL |
| `RABBITMQ_PASSWORD` | **Yes** | *(from CloudAMQP)* | The password component of the AMQP URL |
| `RABBITMQ_HOST` | **Yes** | *(from CloudAMQP)* | Hostname only, e.g. `bunny.rmq.cloudamqp.com` |
| `RABBITMQ_PORT` | No | `5672` | Default; use `5671` for AMQPS |
| `RABBITMQ_QUEUE` | No | `documind.document.process` | Default production queue name.  Change only if you need multiple isolated environments sharing one broker |
| `RABBITMQ_RETRY_QUEUE` | No | `documind.document.process.retry` | Default; must stay paired with RABBITMQ_QUEUE |
| `RABBITMQ_DLQ` | No | `documind.document.process.dlq` | Default dead-letter queue |
| `RABBITMQ_EXCHANGE` | No | `documind.document.exchange` | Default exchange name |

### Object storage (Backblaze B2)

Sign up at backblaze.com → B2 Cloud Storage → create a private bucket → create an application key
scoped to that bucket with Read and Write access.  Note the **keyID**, **applicationKey**, and the
**endpoint hostname** shown on the bucket page (e.g. `s3.us-west-004.backblazeb2.com`).

| Variable | Required | Value | Notes |
|---|---|---|---|
| `MINIO_ENDPOINT` | **Yes** | `s3.us-west-004.backblazeb2.com` | S3-compatible endpoint for your B2 bucket's region.  No `https://` prefix — the SDK prepends the scheme |
| `MINIO_PORT` | **Yes** | `443` | B2 S3 endpoint is HTTPS on port 443 |
| `MINIO_USE_SSL` | **Yes** | `true` | The string `"true"` — env.js transforms this to boolean `true`. Any other value becomes `false` |
| `MINIO_REGION` | **Yes** | `us-west-004` | The region code from your B2 endpoint, e.g. `us-west-004`, `eu-central-003` |
| `MINIO_ACCESS_KEY` | **Yes** | *(B2 keyID)* | Must NOT be `minioadmin` — env.js rejects that value in production |
| `MINIO_SECRET_KEY` | **Yes** | *(B2 applicationKey)* | Must NOT be `minioadminpassword` — env.js rejects that value in production.  The applicationKey is shown only once at creation time |
| `MINIO_BUCKET` | No | `documind-documents` | Default; must match the bucket you created in B2 |
| `MAX_FILE_SIZE_MB` | No | `10` | Default upload limit |

### Qdrant Cloud

Sign up at cloud.qdrant.io → create a free cluster → copy the cluster URL and create an API key.

| Variable | Required | Value | Notes |
|---|---|---|---|
| `QDRANT_URL` | **Yes** | `https://abc123.us-east4-0.gcp.cloud.qdrant.io` | Full HTTPS URL of your Qdrant Cloud cluster |
| `QDRANT_API_KEY` | **Yes** | *(from Qdrant Cloud)* | Required for Qdrant Cloud.  The health check and all vector operations send this in the `api-key` header |
| `QDRANT_COLLECTION` | No | `documind_chunks_cf_bge_base_v1` | Versioned collection for the Workers AI embedding model (set in `documind-config`).  Created automatically by the worker on first indexing, with payload indexes on `organization_id`, `document_id`, `embedding_version`.  **Never** point it at the pre-migration `documind_chunks` collection — the worker refuses to mix embedding versions |
| `QDRANT_LEGACY_COLLECTION` | No | `documind_chunks` | Optional.  While set, deleting a document also removes its vectors from this old collection.  Never modified otherwise.  Clear it once re-indexing is verified, then delete the collection by hand in Qdrant (`render-deploy.md` §6.2) |

### Cloudflare Workers AI

Create a token in the Cloudflare dashboard → **My Profile → API Tokens → Create Token** →
**Workers AI** template (or a custom token with *Account › Workers AI › Read* + *Edit*),
scoped to one account.  The account ID (32 hex characters) is shown on the Workers AI page
or the account home.  Calls are server-side only — never expose these as `VITE_*` variables.
**The API and the worker must use the same account and model values.**

| Variable | Required | Value | Notes |
|---|---|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | **Yes** (production) | *(32 hex characters)* | Prompted per service (`sync: false`) |
| `CLOUDFLARE_API_TOKEN` | **Yes** (production) | *(Workers AI token)* | Prompted per service (`sync: false`).  A 401/403 means wrong scope or wrong account |
| `CLOUDFLARE_LLM_MODEL` | No | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | Set in `documind-config` |
| `CLOUDFLARE_EMBEDDING_MODEL` | No | `@cf/baai/bge-base-en-v1.5` | Set in `documind-config`.  Changing the model (or pooling) changes the embedding version — requires a new collection and re-indexing |
| `CLOUDFLARE_EMBEDDING_DIMENSION` | No | `768` | Must match the model; the worker validates it at runtime ("dimension mismatch") |
| `CLOUDFLARE_EMBEDDING_POOLING` | No | `cls` | Part of the vector space (`embedding_version` = `<model>#<pooling>`).  Do not change without re-indexing |
| `CLOUDFLARE_EMBEDDING_BATCH_SIZE` | No | `50` | Texts per embedding request (max 100) |
| `CLOUDFLARE_EMBEDDING_MAX_CHARS` | No | `2000` | Per-text limit; env validation requires `CHUNK_SIZE` ≤ this |
| `CLOUDFLARE_LLM_MAX_TOKENS` | No | `256` | Max generated tokens per answer (drives cost) |
| `CLOUDFLARE_TIMEOUT_MS` | No | `60000` | Per-request timeout (set in `documind-config`) |
| `CLOUDFLARE_STREAM_IDLE_TIMEOUT_MS` | No | `30000` | A chat stream idle longer than this fails with `LLM_STREAM_ERROR` |
| `CLOUDFLARE_MAX_RETRIES` | No | `3` | Retries for network errors, timeouts, 408, 429 rate limit/capacity and 5xx only |
| `CLOUDFLARE_RETRY_BASE_DELAY_MS` | No | `500` | Exponential backoff with full jitter |
| `CLOUDFLARE_RETRY_MAX_DELAY_MS` | No | `8000` | A longer `Retry-After` is not waited out |
| `CLOUDFLARE_HEALTH_CACHE_TTL_MS` | No | `60000` | Cache for the `cloudflare_ai` readiness check (model-catalog lookup, no inference) |
| `CLOUDFLARE_API_BASE_URL` | No | `https://api.cloudflare.com/client/v4` | Leave unset; must be `https` in production (tests override it) |

The `cloudflare_ai` health check is `required: false` — the API starts and reports
`degraded` without it, but uploads fail and chat errors until it is reachable.

### Observability

| Variable | Required | Value | Notes |
|---|---|---|---|
| `LOG_LEVEL` | No | `info` | Default; `warn` reduces noise on free-tier log storage |
| `LOG_FORMAT` | No | `json` | Default; Render's log viewer handles JSON |
| `METRICS_ENABLED` | No | `true` | Default; set to `false` to disable Prometheus metrics endpoint |
| `METRICS_TOKEN` | No | *(random hex)* | When set, `GET /metrics` requires `Authorization: Bearer <token>`.  When empty, `/metrics` is served only to loopback and private-network addresses (Render's internal network qualifies) |
| `HEALTH_CHECK_TIMEOUT_MS` | No | `5000` | Increase from the 2000 default — Render's cold-start dependencies can be slow to respond |

---

## Service: documind-worker

**Dockerfile:** `backend/Dockerfile.api`
**Root directory:** `backend`
**Start command override:** `node src/worker.js`
**No health check path required** (background process)

Set every variable listed under **documind-api** above, plus the following two:

| Variable | Required | Value | Notes |
|---|---|---|---|
| `DOCUMIND_PROCESS_ROLE` | **Yes** | `worker` | Tells `src/db/index.js` to use `WORKER_DATABASE_URL` for the connection pool.  Without this, the worker connects as `documind_api` instead of `documind_worker` |
| `WORKER_DATABASE_URL` | **Yes** | *(same as DATABASE_URL, or a URL using `documind_worker` credentials)* | If you ran migrations with `DB_WORKER_PASSWORD` set, use a URL with those credentials.  Otherwise use the same Internal URL as `DATABASE_URL` |

Variables that differ from the API service:

| Variable | Value for worker |
|---|---|
| `WORKER_METRICS_PORT` | `9464` (default; Render does not expose this externally) |

---

## Service: documind-frontend

**Dockerfile:** `frontend/Dockerfile`
**Root directory:** `frontend`

These are **build-time arguments**, not runtime environment variables.  Set them under
**Environment → Build** in the Render service settings, or in `render.yaml` under `envVars`
with `generateValue: false`.

| Build argument | Required | Value | Notes |
|---|---|---|---|
| `VITE_API_BASE_URL` | **Yes** | `https://documind-api.onrender.com/api` | Baked into the JavaScript bundle at build time by Vite.  If left as the default (`/api`), the browser resolves it relative to the frontend's origin — every API call hits the frontend server instead of the API.  Must include the `/api` path suffix |
| `VITE_PUBLIC_APP_URL` | Recommended | `https://documind-web.onrender.com` | Fallback origin for invitation links when `inviteUrl` is null in the API response (i.e. when `APP_BASE_URL` is not set on the API).  When both are set, the backend's `APP_BASE_URL` takes priority |

---

## Migration pre-step (required before first deploy)

Render has no equivalent of the Docker Compose `migrate` service.  Run migrations manually
from your local machine using the **External Database URL** (Render PostgreSQL → Info →
External Database URL):

```bash
# From the backend/ directory
NODE_ENV=production \
MIGRATION_DATABASE_URL="postgres://user:password@dpg-xxxxx.render.com/documind" \
DB_API_PASSWORD="<same value as your API service's DB_API_PASSWORD env var>" \
DB_WORKER_PASSWORD="<same value as your worker service's WORKER_DATABASE_URL password>" \
node migrate.js
```

This applies all 15 migrations (015 adds `document_chunks.embedding_version`), creates the `documind_api` and `documind_worker` roles with
the passwords you supply, verifies RLS on all tenant tables, and disables login for
`documind_app` (production guard in migrate.js).  The API will crash on startup with
`relation does not exist` if this step is skipped.

---

## Variable checklist summary

Copy this list into your Render dashboard and tick each one as you set it.

### documind-api
- [ ] `NODE_ENV=production`
- [ ] `TRUST_PROXY=1`
- [ ] `DATABASE_URL` ← Render PostgreSQL Internal URL
- [ ] `REDIS_URL` ← Render Redis Internal URL
- [ ] `JWT_ACCESS_SECRET` ← 64-char hex, unique
- [ ] `JWT_REFRESH_SECRET` ← 64-char hex, unique, different from above
- [ ] `COOKIE_SECRET` ← 64-char hex
- [ ] `COOKIE_SAME_SITE=None`
- [ ] `CORS_ORIGIN` ← `https://documind-web.onrender.com`
- [ ] `APP_BASE_URL` ← `https://documind-web.onrender.com`
- [ ] `RABBITMQ_URL` ← CloudAMQP AMQP URL
- [ ] `RABBITMQ_USER` ← from CloudAMQP
- [ ] `RABBITMQ_PASSWORD` ← from CloudAMQP
- [ ] `RABBITMQ_HOST` ← from CloudAMQP
- [ ] `MINIO_ENDPOINT` ← B2 S3 endpoint (no https://)
- [ ] `MINIO_PORT=443`
- [ ] `MINIO_USE_SSL=true`
- [ ] `MINIO_REGION` ← B2 region code
- [ ] `MINIO_ACCESS_KEY` ← B2 keyID
- [ ] `MINIO_SECRET_KEY` ← B2 applicationKey
- [ ] `QDRANT_URL` ← Qdrant Cloud cluster URL
- [ ] `QDRANT_API_KEY` ← Qdrant Cloud API key
- [ ] `QDRANT_COLLECTION=documind_chunks_cf_bge_base_v1`
- [ ] `QDRANT_LEGACY_COLLECTION=documind_chunks` (until the old collection is retired)
- [ ] `CLOUDFLARE_ACCOUNT_ID` ← 32-hex account ID
- [ ] `CLOUDFLARE_API_TOKEN` ← Workers AI token
- [ ] `CLOUDFLARE_LLM_MODEL` / `CLOUDFLARE_EMBEDDING_MODEL` / `CLOUDFLARE_EMBEDDING_DIMENSION=768`
- [ ] `HEALTH_CHECK_TIMEOUT_MS=5000`

### documind-worker (all of the above — same `CLOUDFLARE_*` values as the API — plus)
- [ ] `DOCUMIND_PROCESS_ROLE=worker`
- [ ] `WORKER_DATABASE_URL` ← same as DATABASE_URL (or worker-specific credentials)

### documind-frontend (build arguments)
- [ ] `VITE_API_BASE_URL=https://documind-api.onrender.com/api`
- [ ] `VITE_PUBLIC_APP_URL=https://documind-web.onrender.com`

---

## Security notes

- **Never set `COOKIE_SAME_SITE=Strict` on Render.** The two `.onrender.com` subdomains are
  separate public suffixes.  Strict drops auth cookies on cross-site requests — login
  succeeds but every API call after it returns 401 silently.
- **Never set `CORS_ORIGIN=*`.** env.js rejects it in production (`Wildcard/empty CORS
  origin is not allowed`).  `credentials: true` is incompatible with `*` anyway.
- **Never reuse secrets** between services or environments.
- `SameSite=None` requires `Secure=true`.  `session-cookies.js` enforces `Secure=true`
  automatically whenever `COOKIE_SAME_SITE=None` or `NODE_ENV=production`, so no manual
  override is needed.
- `TRUST_PROXY=1` tells Express to read the real client IP from `X-Forwarded-For` up to 1
  hop.  Setting it higher than the actual number of proxy hops allows clients to spoof their
  IP address and bypass rate limiting.
