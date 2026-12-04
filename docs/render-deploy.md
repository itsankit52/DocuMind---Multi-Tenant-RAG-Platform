# DocuMind — Render Deployment Guide

This is the operational companion to `render.yaml` (repo root). Read it fully before the
first deploy: the order of the steps matters.

## Service inventory (as provisioned by the blueprint)

| Service               | Type                                     | Plan                         | Cost                           |
| --------------------- | ---------------------------------------- | ---------------------------- | ------------------------------ |
| `documind-api`      | Web (Docker, `backend/Dockerfile.api`) | free                         | ₹0 (sleeps after 15 min idle) |
| `documind-frontend` | Static (Vite build → `dist`)          | free                         | ₹0                            |
| `documind-db`       | Render PostgreSQL                        | free (1 GB)                  | ₹0                            |
| `documind-redis`    | Render Key Value (Valkey)                | free (25 MB, no persistence) | ₹0                            |
| *(worker)*          | *(background worker — see §5)*       | *(Starter)*                | *$7/mo — approval required* |

External services (accounts you create yourself, all free tier):

| Service                | Used for                         | Notes                                                                                                                          |
| ---------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| CloudAMQP Little Lemur | RabbitMQ                         | 1 concurrent connection — the worker holds it; the API's rabbitmq health check is `required: false` for exactly this reason |
| Qdrant Cloud free      | Vector search                    | Versioned collection `documind_chunks_cf_bge_base_v1` is created automatically on the first processed document               |
| Backblaze B2           | Document storage (S3-compatible) | Private bucket, app key scoped to the bucket                                                                                   |
| Cloudflare Workers AI  | Embeddings + LLM (HTTPS API)     | Free daily allocation (10,000 neurons/day); API **and** worker use the same account ID + token — see §6                       |

---

## 1. Before the first sync

1. **Create the external accounts** (CloudAMQP, Qdrant Cloud, Backblaze B2, Cloudflare) and collect:
   - CloudAMQP `amqps://` URL + its user / password / host
   - Qdrant Cloud cluster URL + API key
   - B2 endpoint hostname (`s3.<region>.backblazeb2.com`), region code, keyID, applicationKey
2. **Create the Cloudflare Workers AI token and note the account ID** (§6.1).
3. **Push the repository** (with `render.yaml` at the root) to GitHub/GitLab.

## 2. First blueprint sync

1. Render Dashboard → **New → Blueprint** → select the repo.
2. Render reads `render.yaml` and prompts for every `sync: false` variable
   (`documind-secrets` group). Enter each value. `JWT_*`/`COOKIE_SECRET` are
   auto-generated — leave them.
3. Pick a region (blueprint pins `oregon`; change all four resources together if you
   prefer another — private networking is region-scoped).
4. Finish the sync. The database, Key Value, API and frontend are created.

The API will start but `/health/ready` reports `postgres: up` only after the schema
exists — expect it to be `not_ready` (503) until §3.

## 3. Run database migrations (required before first use)

External access to `documind-db` is blocked (`ipAllowList: []`), so migrations run on
Render's private network through the **API service's Shell**:

1. API service → **Shell** tab (service must be running).
2. In the shell run:
   ```bash
   node migrate.js
   ```

   The container already has: `NODE_ENV=production`, `DATABASE_URL` (owner, internal),
   `DB_API_PASSWORD`, `DB_WORKER_PASSWORD` (from the secrets group).
3. Expected output: 15 migrations applied (015 adds `document_chunks.embedding_version`),
   `documind_api` / `documind_worker` passwords applied, `documind_app NOLOGIN`, RLS
   verification passes.
4. Redeploy the API (Env → any no-op change, or Manual Deploy) — `/health/ready`
   now returns `ready` (or `degraded` if the `cloudflare_ai` check is down, e.g. a wrong
   token — the API still serves traffic, but uploads and chat fail until it is fixed; §6.4).

> Re-running `node migrate.js` is safe at any time: applied migrations are skipped by
> SHA-256 checksum and an advisory lock serializes concurrent runs.

## 4. Phase B — least-privilege database logins (recommended hardening)

Out of the box the API connects with the database **owner** URL. Tenant transactions
still run `SET LOCAL ROLE documind_app` under forced RLS, so tenant isolation is
intact — this is the same transitional state migration 012 documents. To complete the
hardening:

1. Dashboard → `documind-db` → **Connect** → copy the internal hostname
   (looks like `dpg-xxxxxxxxxxxxx` or `dpg-xxxxxxxxxxxxx-a`).
2. Compose the login URLs:
   ```
   API:    postgresql://documind_api:<DB_API_PASSWORD>@<internal-host>/documind
   WORKER: postgresql://documind_worker:<DB_WORKER_PASSWORD>@<internal-host>/documind
   ```
3. Edit `render.yaml`: on the API service replace the `DATABASE_URL` `fromDatabase`
   block with `sync: false`, commit, sync. When prompted, paste the **API** URL.
   (For the worker, `WORKER_DATABASE_URL` takes its own login URL.)
4. Redeploy. Verify in the Shell:
   ```sql
   select current_user;  -- via psql if available, or: node -e "..."
   ```

## 5. Worker — choose ONE

**Option A — Render Background Worker (paid, needs your approval)**

Uncomment the worker block at the bottom of `render.yaml`, sync the blueprint, and
enter `WORKER_DATABASE_URL` (the `documind_worker` login from §4) and the **same**
`CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` as the API. Plan: Starter.
`dockerCommand: node src/worker.js` overrides the Dockerfile CMD; everything else is
identical to the API image.

**Option B — your own always-on machine (₹0, verified in the Phase 7 report)**

The worker process never instantiates the Redis client (traced through its full
require graph), so it needs only: PostgreSQL (external URL, `sslmode=require`),
RabbitMQ (CloudAMQP `amqps://` — it takes the single free-tier connection), B2,
Qdrant, and outbound HTTPS to `api.cloudflare.com` (Workers AI) — all outbound, no
inbound ports.

Run it either via Docker:

```bash
docker build --target worker -t documind-worker backend/
docker run -d --name documind-worker --restart unless-stopped --stop-timeout 30 \
  -e NODE_ENV=production \
  -e DATABASE_URL="postgresql://documind_worker:<pw>@<external-db-host>/documind?sslmode=require" \
  -e WORKER_DATABASE_URL="$DATABASE_URL" \
  -e REDIS_URL="redis://localhost:6379" \
  -e JWT_ACCESS_SECRET=<hex> -e JWT_REFRESH_SECRET=<hex> -e COOKIE_SECRET=<hex> \
  -e RABBITMQ_URL="amqps://..." -e RABBITMQ_HOST=... -e RABBITMQ_PORT=5671 \
  -e RABBITMQ_USER=... -e RABBITMQ_PASSWORD=... \
  -e MINIO_ENDPOINT=s3.<region>.backblazeb2.com -e MINIO_PORT=443 -e MINIO_USE_SSL=true \
  -e MINIO_REGION=<region> -e MINIO_ACCESS_KEY=<keyID> -e MINIO_SECRET_KEY=<appKey> \
  -e MINIO_BUCKET=documind-documents \
  -e QDRANT_URL=https://<cluster>.cloud.qdrant.io -e QDRANT_API_KEY=<key> \
  -e QDRANT_COLLECTION=documind_chunks_cf_bge_base_v1 -e QDRANT_LEGACY_COLLECTION=documind_chunks \
  -e CLOUDFLARE_ACCOUNT_ID=<32-hex-account-id> -e CLOUDFLARE_API_TOKEN=<workers-ai-token> \
  -e CLOUDFLARE_LLM_MODEL=@cf/meta/llama-3.3-70b-instruct-fp8-fast \
  -e CLOUDFLARE_EMBEDDING_MODEL=@cf/baai/bge-base-en-v1.5 -e CLOUDFLARE_EMBEDDING_DIMENSION=768 \
  documind-worker
```

…or directly with `node src/worker.js` and the same variables in the environment.
`REDIS_URL` is syntactic only for the worker — it is never connected to.

**Important for Option B:** enable external access on the PostgreSQL instance
(`ipAllowList` with your machine's IP, then set `ipAllowList: []` back afterwards if
desired) and copy the **External Database URL**.

## 6. Cloudflare Workers AI (both options)

Embeddings (`@cf/baai/bge-base-en-v1.5`, 768-d, `cls` pooling) and answer generation
(`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) run on Cloudflare Workers AI, called
**server-side only** by the API (question embeddings + chat) and the worker (chunk
embeddings) via `POST https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/run/{model}`.
No model host, tunnel, GPU or extra Render service is needed.

### 6.1 Token and account ID

1. Cloudflare dashboard → **My Profile → API Tokens → Create Token** → use the
   **Workers AI** template, or a custom token with *Account › Workers AI › Read* and
   *Account › Workers AI › Edit*, scoped to the one account only.
2. Account ID: dashboard → **Workers AI** page (or the account home) — 32 hex characters.
3. Enter both on `documind-api` when the blueprint prompts (`CLOUDFLARE_ACCOUNT_ID`,
   `CLOUDFLARE_API_TOKEN`, `sync: false`) and on the worker (Option A: the commented
   worker block; Option B: `-e` flags). **API and worker must use the same account
   and model values** — question and chunk embeddings must come from the same model.
4. The model names, `CLOUDFLARE_EMBEDDING_DIMENSION=768`, `QDRANT_COLLECTION` and
   `QDRANT_LEGACY_COLLECTION` come from the `documind-config` group; see
   `render-env-reference.md` for every `CLOUDFLARE_*` variable.

`/health/ready` reports a `cloudflare_ai` check (`required: false` → `degraded` when
down). It looks both models up in the model catalog (no inference, no neurons used);
results are cached 60 s (failures 10 s).

### 6.2 Migrating an existing deployment (old embeddings → Workers AI)

New vectors live in the versioned collection `documind_chunks_cf_bge_base_v1`, and every
chunk carries `embedding_version` = `@cf/baai/bge-base-en-v1.5#cls` (Qdrant payload and
`document_chunks.embedding_version`). Retrieval always filters by organization **and**
`embedding_version`, so old vectors are never mixed in. Until a document is re-indexed it
returns no results in chat. The old collection `documind_chunks` (nomic-embed-text vectors
from before the migration) is never modified or deleted automatically.

1. Create the token and note the account ID (§6.1).
2. Set the `CLOUDFLARE_*` variables on the API **and** the worker.
3. Deploy (blueprint sync / Manual Deploy; restart the Option B worker).
4. In the API Shell: `node migrate.js` (applies 015 — additive nullable column + index).
5. Check `/health/ready`: `cloudflare_ai` must be `up`.
6. Re-index (API Shell, `backend/` is the working directory; the script ships in the image):
   ```bash
   node scripts/reindex-documents.js            # DRY RUN: candidates + estimated neurons
   node scripts/reindex-documents.js --apply    # re-queue them
   ```
   Flags: `--apply`, `--org <uuid>`, `--limit N`, `--include-failed` (also `npm run reindex`).
   It selects `ready` documents whose chunks are not on the current `embedding_version`
   (NULL for pre-migration chunks) and skips documents with an active job, so it is safe
   to re-run. Each document is re-queued exactly like `POST /api/documents/:id/reprocess`
   (job row + outbox + RabbitMQ, audit `DOCUMENT_REPROCESS_TRIGGERED` with a null actor);
   the worker re-extracts, re-chunks and re-embeds. On the free allocation, spread large
   corpora over several days with `--limit`.
7. Verify: documents return to `ready`, chat answers carry citations, and a new dry run
   reports 0 candidates.
8. Only then, optionally: clear `QDRANT_LEGACY_COLLECTION` (while it is set, deleting a
   document also removes its vectors from the old collection) and delete the old
   `documind_chunks` collection by hand in Qdrant.

Never point `QDRANT_COLLECTION` at the old collection: before indexing, the worker checks
the vector size and refuses to write into a collection holding points with a different or
missing `embedding_version` ("refusing to mix").

### 6.3 Cost and limits

Per Cloudflare's pricing docs (read 2026-12-03): 10,000 neurons/day free, then $0.011 per
1,000 neurons (Workers Paid). `bge-base-en-v1.5` ≈ 6,058 neurons per 1M input tokens
(cheap); `llama-3.3-70b-instruct-fp8-fast` ≈ 26,668 neurons per 1M input and 204,805 per
1M output tokens → roughly 130 neurons per chat answer (~3k prompt + 256 output tokens),
i.e. about 75 answers/day on the free allocation. Rate limits: 300 req/min text
generation, 3,000 req/min embeddings. Monitor usage in the Cloudflare dashboard
(Workers AI → usage) and through `ai_provider_errors_total{kind="quota"}`.

### 6.4 Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| 401 / 403, `kind="auth"`, readiness `degraded` | Token lacks Workers AI permissions or belongs to another account than `CLOUDFLARE_ACCOUNT_ID` — recreate per §6.1 |
| Error code 3036 / `kind="quota"` | Daily free allocation exhausted; resets 00:00 UTC — wait, or upgrade to Workers Paid. Not retried; failed documents can be reprocessed |
| Error 5007 / model not found | Typo in `CLOUDFLARE_*_MODEL` or model deprecated — check the Workers AI model catalog |
| Worker: "refusing to mix" | `QDRANT_COLLECTION` points at the old collection — use `documind_chunks_cf_bge_base_v1` |
| Worker: "dimension mismatch" | `CLOUDFLARE_EMBEDDING_DIMENSION` does not match the model (768 for bge-base) |
| Chat says no relevant information after migrating | Documents not re-indexed yet — run the §6.2 re-index script |
| `cloudflare_ai: down` in `/health/ready` | Token, account ID or outbound HTTPS to `api.cloudflare.com` — check the API logs |
| Chat stream ends with `LLM_STREAM_ERROR` | Upstream stream error, missing `[DONE]`, or idle > `CLOUDFLARE_STREAM_IDLE_TIMEOUT_MS` (30 s) — retry; check `ai_provider_errors_total{operation="llm_stream"}` |

Permanent provider errors (auth, quota, unknown model, invalid request) fail a document
immediately (status `failed`, dead-letter queue); after fixing the cause, reprocess it or
run the re-index script with `--include-failed`. Transient errors (network, timeout, 429
rate limit, 5xx) are retried with backoff.

## 7. Deployment order (first deploy)

1. External accounts ready (§1)
2. Blueprint sync (§2)
3. Migrations via API Shell (§3)
4. API redeploy → `/health/ready` `ready`/`degraded`
5. Frontend live → open `https://documind-frontend.onrender.com`
6. Worker started (§5) → upload a test document → verify it reaches `ready`
7. Smoke test: `node scripts/prod-smoke-test.mjs https://documind-frontend.onrender.com`
   (needs `backend/node_modules`; it uses the frontend URL, never internal hosts)

## 8. Rollback strategy

- **Code**: Render keeps previous deploys; a failed deploy does not replace the live
  one. Roll back from the service's *Events* → earlier deploy → **Rollback**, or pin
  the service to a previous Git commit.
- **Migrations**: forward-only by design. An additive migration never breaks the
  previous app version — deploy the old commit and it runs fine on the newer schema.
  Destructive changes must ship as a *new* migration that reverses them.
- **Database**: free-tier PostgreSQL has **no automated backups**. Before any risky
  change, take a manual dump from the API Shell:
  ```bash
  pg_dump "$DATABASE_URL" -Fc -o > /tmp/documind.dump
  ```

  (copy it out of the Shell immediately). Restore to a *new* database and swap
  deliberately — never over live data.
- **Secrets**: values live only in the Render Dashboard. If the API and worker ever
  disagree on `JWT_*` secrets, sessions break — rotate deliberately (logs everyone
  out).

## 9. Free-tier limitations (accepted for this deployment)

| Limitation                   | Effect                                        | Mitigation                                       |
| ---------------------------- | --------------------------------------------- | ------------------------------------------------ |
| API sleeps after 15 min idle | First request after wake is slow (~30–60 s)  | Upgrade to Starter ($7/mo) when traffic warrants |
| Key Value: no persistence    | Rate-limit counters / caches reset on restart | Safe by design (Phase 6 analysis)                |
| PostgreSQL free: no backups  | Manual dumps only                             | §8; upgrade for automated daily backups         |
| CloudAMQP 1 connection       | Worker holds it; API publish is outbox-backed | RabbitMQ health check is `required: false`     |
| Qdrant free: 1 GB            | ~300k chunk vectors                           | Monitor; upgrade when full                       |
| B2 free: 10 GB               | Document originals                            | Monitor usage                                    |
| Workers AI: 10,000 neurons/day | ~75 chat answers/day; quota errors after that | §6.3; upgrade to Workers Paid when needed    |

## 10. Pre-flight checklist

CloudAMQP instance created; `amqps://` URL copied

Qdrant Cloud cluster created; URL + API key copied

B2 bucket (private) + application key created

Cloudflare Workers AI token (Workers AI template, one account) + account ID ready (§6.1)

Repo pushed with `render.yaml` at the root

Blueprint synced; all `sync: false` values entered (incl. `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN`)

`node migrate.js` run in the API Shell (15 migrations)

`/health/ready` returns `ready` with `cloudflare_ai: up`

Existing deployment only: re-index run and verified (§6.2)

Worker running (Render paid OR home machine)

Test document uploaded → status reaches `ready`

RAG question answered with citations

(Later) Phase B least-privilege logins applied (§4)

(Later) API upgraded to Starter if sleep is unacceptable
