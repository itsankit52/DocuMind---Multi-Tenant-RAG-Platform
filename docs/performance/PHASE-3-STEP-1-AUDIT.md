# DocuMind — Phase 3, Step 3.1: Production Performance Audit

- **Prepared:** 2026-12-09 (about 02:10 IST / 2026-12-08 20:40 UTC)
- **Scope:** backend API, worker, PostgreSQL, RabbitMQ, Qdrant, RAG, AI/SSE, Redis, frontend.
- **Method:** read-only.
  - Source code reading of the working tree (`main` at `f696821` plus uncommitted Phase 2 changes).
  - One read-only `GET /metrics` inside the production worker container (`documind-render-worker`).
  - Read-only collection info from the **local** Qdrant.
  - Read-only `pg_stat_user_tables` on the **local** dev database (empty, so not informative).
  - Existing reports: Phase 1 baseline (`docs/perf/BASELINE-2026-11-27.md`), Phase 2 audit and completion report, worker-restart incident report, Neon runbook.
- **Not done:** no source code changes, no benchmarks, no tests, no SQL against any production database, no production API `/metrics` read (it needs a bearer token stored in an env file, which was not opened), no container/queue/config changes.

Result labels: **[P]** production measurement · **[L]** local measurement · **[S]** simulated-network measurement · **[C]** verified from code · **[G]** inference / estimate.

---

## 1. Environment facts

| Item | State | Evidence |
|---|---|---|
| Branch / HEAD | `main` at `f696821`, 5 commits ahead of `origin/main` (`a442014`), not pushed | git |
| Phase 2 | **Not deployed and not fully committed.** P1-2 and P1-5 are committed locally; P1-1, P1-3, P1-4, P2-1, P2-2 are uncommitted. | git status, Phase 2 completion report |
| Production API | Render (free, Oregon), code at `a442014` | deployment notes |
| Production worker | Docker container on the owner's Windows PC, image `documind-worker:render-pgfix-16bbbe9` (= `50aa649` + connection-crash fix), started 2026-12-08 16:18:47 UTC, healthy, 0 restarts | `docker inspect` |
| Production database | Render PostgreSQL 16 (free, expires 2026-12-28), about 12 MB | Neon runbook facts |
| Neon migration | **Not done.** Cutover scheduled Sunday 20 Dec 2026, 10:00 IST; Neon project exists and was empty when the runbook was prepared. Not re-verified (no connection made). | runbook |
| Worker ↔ database network | Home PC (India) → Render Oregon: every statement ≥ 250 ms | **[P]** histogram below |

**Consequence:** production numbers below describe pre-Phase-2 code. The Phase 2 gains (25 → 11 statements per job) are not yet in production.

---

## 2. Baseline measurements

### 2.1 Production worker, `/metrics` window 2026-12-08 16:18 → 20:39 UTC (≈ 4.3 h) **[P]**

| Metric | Value |
|---|---|
| Jobs | 1 completed, 2 failed (image-only PDFs, known permanent failure), 0 retried, 0 recovered |
| Completed job | **36.2 s**, 1,095 chunks |
| Embedding (that job) | **12.5 s** for 1,095 texts (34.6 % of the job) — 22 requests of ≤ 50 texts, concurrency 2 |
| Indexing (that job) | **7.9 s** = Qdrant upsert **7.15 s in one request** (P1-5 batching not deployed) + delete |
| Download, mean of 3 | 3.7 s |
| Extraction, mean of 3 | 1.0 s |
| Chunking | 2 ms |
| Statements | SELECT 2,312 (mean **445 ms**), BEGIN 1,039 (mean **280 ms**), COMMIT 1,037 (mean 280 ms) |
| Statement latency floor | 0 of 2,312 SELECTs and 0 of 1,039 BEGINs under 100 ms; 2,107 SELECTs in 250–500 ms |
| Slow SELECTs | **199 of 2,312 (8.6 %) above 1 s** — consistent with new TLS connections after the 10 s pool idle timeout (P2-3) **[G]** |
| Pool | 1 connection total, 0 waiting |
| Memory | RSS 125 MB, heap used 40 MB after the 1,095-chunk job; **peak not instrumented** |
| Event-loop lag p99 | 11 ms |
| GC | 270 minor (2.1 s), 17 major (0.15 s) |
| Queues | main 0, retry 0, DLQ 2 (the two known image-only PDFs) |

Almost all statements are polling and health checks, not jobs (already handled by decision A1 in the Neon runbook).

### 2.2 Earlier baselines (unchanged, re-used)

| Area | Value | Label | Source |
|---|---|---|---|
| API read endpoints | p50 5.6–11.9 ms, p95 11–24 ms at 1 VU; 440–672 req/s at 10 VU; DB = 89–97 % of server time | **[L]** | Phase 1 baseline |
| API single-process ceiling | 86–95 % of one core at 10 VU | **[L]** | Phase 1 baseline |
| `/health/ready` | ≈ 52 req/s max | **[L]** | Phase 1 baseline |
| RAG first token | 1,492–2,018 ms (mean 1,679 ms), total 1,655–2,270 ms, 5 questions × 1 run | **[P]** | Phase 2 audit §3.4 |
| Worker job, small doc, 145 ms one-way PG delay | 6,918 ms (22 statements) → 3,464 ms (11 statements) | **[S]** | Phase 2 completion report |
| Worker job, small/medium/large, no delay | 62 / 172 / 616 ms median; sampled peak RSS 148 / 207 / 274 MB | **[L]** | Phase 2 partial matrix (baseline only) |
| Frontend bundle | main 354 kB (115 kB gzip); ChatPage 132 kB (42 kB gzip); other routes 4–25 kB | **[L]** | Phase 2 frontend build |

### 2.3 Not measured (gaps)

- Production API latency, error rate, pool use: the production API `/metrics` was not read (token in an env file). **Not currently measurable without approval.**
- Production RAG split (embedding / Qdrant / PostgreSQL cross-check / LLM): no time-to-first-token metric exists in the code **[C]**.
- Worker peak memory, worker CPU per job.
- Production Qdrant collection size and configuration (local only checked).
- Browser rendering cost of streaming (no profiling done).

---

## 3. Bottlenecks

Severity reflects **current production scale** (12 MB database, a few thousand vectors, low traffic, ₹0 infrastructure), not hypothetical scale.

### Critical

None open in the code that Phase 3 owns. The largest measured cost — about 0.28–0.45 s per worker statement over the WAN — is addressed by Phase 2 (25 → 11 statements per job), which is **implemented but not deployed**. Shipping Phase 2 is the biggest single production gain available.

### High

| # | Bottleneck | Evidence | Step |
|---|---|---|---|
| H1 | **A worker restart during a job stalls that document for about 30 minutes.** The claim (`status='processing'`) is committed before processing. If the worker stops mid-job (deploy, host sleep crash — see the incident report), the redelivered message fails `claimJob` because the lock is less than `JOB_LOCK_TIMEOUT_MINUTES` (30) old, and is **acked** as "already claimed". The job waits for the stale-job sweep. | **[C]** `job.repository.js:73-78`, `processor.js:170-175`, `document.worker.js:88-94` (20 s drain, then unacked), `env.js:123`. Host-suspend crashes are **[P]** (incident report, 2 crashes). | 3.3 |
| H2 | **Large-document processing is dominated by embedding and a single Qdrant upsert.** 1,095 chunks: embedding 12.5 s (concurrency 2, not configurable), upsert 7.15 s in one request. | **[P]** §2.1; **[C]** `processor.js` calls `embedTexts` with no options, default concurrency 2 (`cloudflare-embedding.provider.js:107`) | 3.3 (P1-5 batching already done in Phase 2) |
| H3 | **Pool has no timeouts.** No `connectionTimeoutMillis` (pool exhaustion waits forever), no `statement_timeout`, no `lock_timeout` on API writes, no `keepAlive`, `idleTimeoutMillis` = node-postgres default 10 s. | **[C]** `db/index.js:17-20`; slow-SELECT tail **[P]** §2.1 | 3.2 / 3.9 |
| H4 | **API document delete/rename blocks behind a processing job with no time limit.** The worker holds the `documents` row lock (from `markProcessing`) for the whole job; `softDelete` / `updateMetadata` wait on it and hold an API pool connection meanwhile. | **[C]** `processor.js:195-198`, `document.repository.js:96-116`; duration bound = job time (36 s measured for 1,095 chunks **[P]**) | 3.2 |

Note: the job-long transaction itself is **deliberate** (row lock = liveness signal for recovery; Phase 2 audit §5) and is **not** proposed for removal. H4 is about bounding the API's wait, not changing the worker.

### Medium

| # | Bottleneck | Evidence | Step |
|---|---|---|---|
| M1 | **Chat streaming: 24 PostgreSQL round trips / 8 pool checkouts per question**, mostly before the first token, all sequential with the question embedding and Qdrant search. Embedding + search depend only on the question and tenant and could overlap the DB work; the prepare and user-message transactions could merge; the two audit writes open their own transactions. | **[C]** `chat-stream.service.js:119-168, 206, 243`, `retrieval.service.js:113`. Effect on first-token latency **not measurable yet** (no split metric; API and DB are both in Oregon today, so each round trip is probably small **[G]**; after the Neon cutover this changes). | 3.5 / 3.6 |
| M2 | **No time-to-first-token metric** and no per-stage RAG timing in production. Prevents verifying M1, M3 and any Step 3.5/3.6 work. | **[C]** no `ttft`/first-token instrumentation found | 3.9 (do first) |
| M3 | **Cloudflare calls use global `fetch` with no keep-alive agent**; after an idle gap each chat may pay a new TCP+TLS handshake (the Qdrant client already solved this: 860 → 200 ms documented). | **[C]** `cloudflare-client.js:195`, `qdrant.service.js:12-26`; gain **not measured** | 3.6 |
| M4 | **Frontend re-renders the whole chat page and re-parses every message's Markdown on every streamed network chunk.** No `memo`, per-token `setMessages(prev.map(...))`, sidebar and all messages re-render, scroll effect forces layout each time. Cost grows with conversation length. | **[C]** `useChat.js:45-46,108-109`, `ChatPage.jsx:72-85,125-138`, `MessageContent.jsx:15-20`; browser cost **not measured** | 3.8 |
| M5 | **Frontend polling.** Documents poll every 3 s while any document is pending, refetching every loaded page; polling continues in hidden tabs; Dashboard fetches 100 documents to show 5. | **[C]** `useDocuments.js:16,45-48,101-114`, `DashboardPage.jsx:24` | 3.8 |
| M6 | **Non-streaming generation has no overall deadline**: up to 4 attempts × 60 s plus backoff (≈ 4 min) on `/api/rag/query` and `POST /messages`. | **[C]** `cloudflare-client.js:162-179,261-274`, `env.js:90-94` | 3.6 |
| M7 | **`max_tokens` = 256** may truncate longer answers (`finishReason: 'length'`). Quality, not speed; needs the evaluation set to judge. | **[C]** `env.js:83` | 3.5 / 3.6 |
| M8 | **Client disconnect does not cancel the question embedding / Qdrant search / retrieval transaction** (only the LLM stream is aborted). Wasted work and Cloudflare quota on abandoned requests. | **[C]** `chat-stream.service.js:61-72,216`, `cloudflare-embedding.provider.js:82` | 3.6 |

### Low

| # | Bottleneck | Evidence | Step |
|---|---|---|---|
| L1 | Document and conversation lists use `count(*) OVER()` + OFFSET, so each page reads every tenant row; documents have no `(organization_id, created_at)` index. Irrelevant at current size. | **[C]** `document.repository.js:70-76`, `conversation.repository.js:47-54` | 3.2 |
| L2 | Email lookups use `lower(email)`, which matches no index (`uidx_users_email_normalized` is on `lower(btrim(email))`), so login/register/Google sign-in scan `users`. Tiny table today. | **[C]** `user.repository.js:6`, `oauth.repository.js:51`, migration 011 | 3.2 |
| L3 | Two uncached lookups per authenticated request (user, then membership), plus `/auth/me` re-reads the user through a 4-round-trip `withAppRole` transaction; `oauth_accounts.user_id` has no index. | **[C]** `middleware/auth.js:23`, `middleware/tenant.js:32`, `oauth.repository.js:19-22` | 3.2 |
| L4 | Redundant indexes: `idx_chunks_doc_index`, `idx_users_email`, `idx_organizations_slug` duplicate unique constraints; several others look unused. Extra write cost on chunk bulk insert/delete. | **[C]** migrations 001, 003, 006 | 3.2 |
| L5 | Message history and citations are loaded without a limit; idempotent replay loads the whole conversation to find one reply. | **[C]** `message.repository.js:79-84`, `chat-stream.service.js:367` | 3.2 |
| L6 | Qdrant search returns full payloads that are not used (`with_payload` default `true`; only `id`/`score` are read). | **[C]** `qdrant.service.js:385,402`, `retrieval.service.js:105` | 3.4 |
| L7 | SSE writes ignore backpressure (`res.write` return value). Output is small (256 tokens). | **[C]** `sse.helper.js:51,74` | 3.6 |
| L8 | Outbox relay publishes to RabbitMQ while holding row locks inside a transaction; retry delays are made of 5 s hops through the prefetch-1 main queue. | **[C]** `outbox.relay.js:22-35`, `rabbitmq.service.js:121-128,272-277` | 3.3 |
| L9 | Stale-job scan has no index on `status`/`updated_at` (sequential scan every 60 s); completed jobs and outbox rows are never purged. | **[C]** migration 013:77-91 | 3.2 |

### Not currently measurable or not a bottleneck

| Area | Finding |
|---|---|
| Qdrant HNSW | Local collections hold 142–1,232 points, **below the 10,000-point indexing threshold**, so HNSW is not built and every search is an exact filtered scan **[L]**. Production is in the same range **[G]** (≈ 2,500 chunks). `m`/`ef` tuning and quantization have **no effect today**. `organization_id` is not marked `is_tenant`. |
| Qdrant pool | Keep-alive pool already in place (Phase 1). |
| Redis | All keys have TTLs, no `KEYS`/`SCAN`, tenant in every tenant-scoped key, fail-open with short timeouts. Embedding cache is exact-match only. No bottleneck found. Caching auth or membership is **rejected** (it would delay revocation — Phase 2 decision). |
| PostgreSQL execution | Queries execute in ≤ 0.39 ms locally (Phase 1 EXPLAIN); production tables are tiny. Cost is round trips, not plans. |
| RLS | Policy evaluation is a simple indexed equality; cost is the preamble round trip, already reduced by P1-1. |
| Worker CPU | Event-loop p99 11 ms; extraction 1 s mean. |
| Frontend bundle | Routes already lazy-loaded; main bundle is mostly react-dom + router + axios; markdown stays in the ChatPage chunk. Little to gain. |
| Worker pool idle timeout (P2-3) | Real (199 slow SELECTs **[P]**), but **excluded from Phase 3** by instruction: deferred until after the Neon cutover. |

---

## 4. Recommended order and complexity

| Order | Item | Step | Complexity | Risk | Expected impact |
|---|---|---|---|---|---|
| 0 | Commit (and later deploy) Phase 2 so Phase 3 changes are reviewable on their own | — | Low | Low | 25 → 11 statements per job in production |
| 1 | **Time-to-first-token and RAG stage metrics** (M2), plus worker peak-RSS gauge | 3.9 (pulled forward) | Low | Low | Makes 3.5/3.6 measurable |
| 2 | **Fast re-claim after a worker restart** (H1): on a redelivered message, re-claim a `processing` job only if its row lock can be taken immediately (`FOR UPDATE NOWAIT/SKIP LOCKED`) — the same liveness signal recovery already uses. Needs extracting code from `processor.js` (494 lines). | 3.3 | Medium | Medium (idempotency, double processing) | Removes the ~30 min stall after any restart |
| 3 | **Bounded waits**: pool `connectionTimeoutMillis`, API-side `lock_timeout`/`statement_timeout`; `idle_in_transaction_session_timeout` must not be applied to the worker's job transaction | 3.2 | Low–Medium | Medium (false timeouts) | Turns hangs into fast errors (H3, H4) |
| 4 | **Configurable embedding concurrency** (2 → 3–4) after checking Cloudflare free-tier rate and neuron limits | 3.3 | Low | Low–Medium (quota, 429s) | Up to ~half of the 12.5 s embedding time on large documents **[G]** |
| 5 | **Chat path**: overlap question embedding + Qdrant search with the DB transactions; merge the two pre-stream transactions; keep-alive agent for Cloudflare | 3.5 / 3.6 | Medium | Medium (ordering, tenant checks must stay before any data is returned) | Unknown until item 1 is in place |
| 6 | **Frontend streaming render** (memoized messages, one state flush per animation frame) and polling (pause when hidden, poll only pending documents) | 3.8 | Low–Medium | Low | Smoother long chats; fewer API calls |
| 7 | Overall deadline for non-streaming generation; cancel retrieval on disconnect | 3.6 | Low | Low | Bounded resource use |
| 8 | Low items L1–L9 only where a test or plan shows a benefit; `with_payload:false` | 3.2 / 3.4 | Low | Low | Small at current scale |
| — | HNSW / quantization / hybrid search / reranking | 3.4 / 3.5 | — | — | **Deferred**: no evidence of need below 10,000 points; needs the evaluation set first |

---

## 5. Dependencies and constraints

- **Phase 2 first.** Phase 3 work in `processor.js` and `transaction.js` builds on uncommitted Phase 2 code; committing Phase 2 first keeps diffs separable.
- **`processor.js` is at 494 of 500 lines.** Any worker change (item 2) must move code into a new module first.
- **Neon cutover (20 Dec).** API ↔ database latency changes after the cutover, so chat-path round-trip savings (item 5) must be measured on both sides of it. No migration should be scheduled inside the cutover window; any new index needs separate approval and must be applied manually on production.
- **Measurement before 3.5/3.6.** Item 1 is a prerequisite: without a first-token split, chat-path changes cannot be shown to help.
- **Evaluation set before 3.5.** Top-K, score threshold, dedup, `max_tokens` and any hybrid/rerank decision need a repeatable relevance and citation dataset.
- **Local machine.** About 1 GB of free RAM; benchmarks and Docker builds need about 2 GB. Heavy runs must stay serial.
- **₹0 budget.** Grafana/Prometheus hosting is not justified; metrics stay on the existing `/metrics` endpoints, read on demand.

---

## 6. Security notes for later steps

- Nothing proposed bypasses RLS, FORCE, `SET LOCAL ROLE documind_app` or transaction-local tenant settings.
- Item 2 must keep the organization and job/document checks before any processing, and must never process a job whose previous owner still holds the row lock.
- Item 3: `lock_timeout`/`statement_timeout` must be transaction-local (`SET LOCAL`) so they cannot leak across pooled connections.
- Item 5: tenant validation (auth, membership, conversation ownership) must still complete before any retrieved content or token is sent; Qdrant tenant filter and PostgreSQL cross-check stay mandatory.
- Auth/membership caching stays rejected.

---

## 7. Safety statement

No source code, configuration, container, queue, database or production service was changed for this audit. The only production interaction was one read-only `GET /metrics` inside the worker container. No secrets were opened or recorded.
