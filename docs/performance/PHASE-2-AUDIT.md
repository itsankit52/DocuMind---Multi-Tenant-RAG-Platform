# DocuMind — Performance Phase 2: Worker and Database Audit

- **Date:** 2026-12-07
- **Branch / commit inspected:** `perf/low-risk-optimizations` @ `50aa649`
- **Production worker build:** `documind-worker:render`, which runs the same processing code
- **Scope:** audit only. No code, configuration, production data or service was changed.

**How to read the numbers**
- **Measured** = read from the live worker's own Prometheus counters, or from an earlier benchmark (the date is given).
- **Estimate** = derived from code plus the measured per-statement latency. Every estimate is labelled.
- **Not measured** = no instrumentation or data was available.

---

## 1. Executive summary

- **Database round trips dominate a document's processing time — not slow SQL.**
  - The worker runs on a home PC in India; PostgreSQL is in Oregon.
  - Every statement, even `BEGIN` and `COMMIT`, costs about **0.29 s** (measured).
  - One document needs **25 sequential statements** (counted from code; matches the per-job UPDATE/INSERT/DELETE counters exactly).
  - That makes **about 7.2 s of the ~11.7 s per document pure network wait** (estimate).
  - The same pipeline against a local Postgres took **1.6 s** for a 20-chunk PDF (measured 2026-12-05).
- **Everything else is already efficient.**
  - Extraction: 0.24 s per job.
  - Chunking: under 1 ms per job.
  - Embedding: one batched call per typical document, 0.75 s.
  - Qdrant: two requests per document, 1.49 s in total.
  - No N+1 query patterns; chunk inserts are already one bulk statement; the collection check is cached.
- **Four low-risk changes would cut the statements per document from 25 to about 10** (≈ −4.3 s, roughly 35–40 % faster), without touching RLS, FORCE, the tenant model or processing results (estimate).
- **One latent failure risk:** the whole document is upserted to Qdrant in one HTTP request. A document near the 5,000-chunk cap would produce a 60–100 MB JSON body, above Qdrant's default 32 MB request limit (estimate; never observed).
- **Background polling** produces over 96 % of the worker's database statements. The approved A1 settings in the Neon cutover runbook already address this, so it is not re-proposed here.
- **API and RAG:** no production regression found.
  - Read endpoints: 6–9 statements per request, every query ≤ 0.39 ms (Phase 1 baseline, local).
  - RAG time to first token: 1.5–2.0 s in production (5 samples, 2026-12-05).
  - The production breakdown of RAG time is **not measured**.

---

## 2. Architecture and worker execution flow (as implemented)

```
API upload ─► B2 object + documents row + job row + outbox event (one transaction) ─► RabbitMQ publish
   │                                                     (outbox relay republishes if the publish failed)
   ▼
documind-render-worker (home PC, Docker, prefetch 1, one job at a time)
 1. consume message                          src/workers/document.worker.js:44
 2. tx A: SELECT job (RLS, claimed org)      src/workers/processor.js:93
 3. tx B: claimJob (conditional UPDATE)      src/workers/processor.js:139, src/repositories/job.repository.js:64
 4. tx C (held for the whole run):           src/workers/processor.js:155-328
      lockForProcessing (SELECT … FOR UPDATE)
      UPDATE documents → 'processing'
      SELECT document
      B2 getObject → Buffer                  src/storage/minio.service.js:60
      extract (pdf.js page by page / mammoth) src/processing/extractors/*.js
      normalise → chunk (1000 / 150 overlap) src/processing/normalizer.js, chunker.js
      DELETE old chunks; INSERT all chunks (one statement, RETURNING *)  src/repositories/chunk.repository.js:6
      Qdrant ensureCollection (cached per process)
      UPDATE job stage 'embedding'
      Cloudflare embeddings (batch 50, concurrency 2)  src/ai/providers/cloudflare-embedding.provider.js
      UPDATE job stage 'indexing'
      Qdrant delete-by-document (wait=true); upsert all points (wait=true)  src/vector/qdrant.service.js:229,309
      UPDATE chunks embedded_at; UPDATE documents 'ready'; UPDATE job 'completed'; INSERT audit
      COMMIT
 5. ack (or retry via the retry queue / dead-letter)
Background loops: outbox relay (15 s), stale-job recovery (60 s), /health/ready Docker check (15 s, SELECT 1)
```

**Every transaction starts with the same three statements** (`src/db/transaction.js`): `BEGIN`, `SET LOCAL ROLE documind_app`, `SELECT set_config(tenant, id, true)`, then the callback, then `COMMIT`. Each is a separate round trip; node-postgres sends one statement per round trip.

**Statements per document (counted from code, checked against the counters)**

| Transaction | Statements | Round trips |
|---|---|---:|
| A — look up the job | BEGIN, SET ROLE, set_config, SELECT job, COMMIT | 5 |
| B — claim the job | BEGIN, SET ROLE, set_config, UPDATE claim, COMMIT | 5 |
| C — process | BEGIN, SET ROLE, set_config, lock, UPDATE doc, SELECT doc, DELETE chunks, INSERT chunks, UPDATE stage ×2, UPDATE embedded, UPDATE ready, UPDATE completed, INSERT audit, COMMIT | 15 |
| **Total** | | **25** |

Cross-check with the counters: per job, **7 UPDATE / 2 INSERT / 1 DELETE / 1 SET** (56 / 16 / 8 / 24 over 8 jobs). That matches the code exactly.

---

## 3. Baseline measurements

### 3.1 Worker: live counters
- **Source:** `/metrics` inside `documind-render-worker`, read once (read-only).
- **Window:** process start 2026-12-05 19:22 UTC → 2026-12-07, about 23.3 h.
- **Jobs:** 8 completed, 0 failed, 0 retried, 0 recovered.

| Metric | Value | Type |
|---|---|---|
| Processing time per job, mean (tx C only) | **8.80 s** (6 jobs ≤ 10 s, 2 in 10–20 s) | measured |
| Download from B2, mean | 1.42 s (all in 0.5–2.5 s; files about 10 KB) | measured |
| Extraction, mean | 0.24 s (all ≤ 1 s) | measured |
| Chunking, mean | 0.43 ms | measured |
| Embedding, mean | 0.75 s; **1 request per job**, average batch 22.6 texts | measured |
| Indexing, mean | 1.49 s = Qdrant delete 0.62 s + upsert 0.87 s | measured |
| Sum of instrumented stages | 3.90 s per job | measured |
| **Rest of tx C (database statements, connection acquire, bookkeeping)** | **4.90 s per job (56 %)** | measured (difference) |
| Lookup and claim (tx A + B), not covered by the metric | ≈ 2.9 s (10 × 0.29 s) | estimate |
| **End to end, claim to ack** | **≈ 11.7 s** | estimate |
| Production benchmark 2026-12-05: upload → ready (PDF 11 KB, DOCX 9 KB) | 11 s each (polled) | measured |
| Same pipeline, local Postgres + MinIO (2026-12-05, 20 chunks) | **1.65 s** | measured |
| Chunks per job | 22.6 (181 in total) | measured |
| Embedding / AI-provider retries | none recorded | measured |
| Memory | RSS 131 MB, heap used 45 MB at capture time; **peak not instrumented** | measured / not measured |
| Event-loop lag p99 | 11 ms | measured |
| Database pool | 2 total, 2 idle, 0 waiting (pool max 20) | measured |

### 3.2 Worker: PostgreSQL statement latency (whole window)

| Operation | Count | Mean | Distribution |
|---|---:|---:|---|
| BEGIN | 1,362 | 289 ms | 1,346 in 250–500 ms |
| COMMIT | 1,362 | 287 ms | 1,342 in 250–500 ms |
| UPDATE | 56 | 286 ms | all 56 in 250–500 ms |
| DELETE | 8 | 287 ms | — |
| INSERT | 16 | 481 ms | 12 ≤ 0.5 s, 4 in 0.5–2.5 s (the chunk insert carries the text) |
| SELECT | 3,153 | 557 ms | 2,735 in 250–500 ms; 396 above 1 s |

- **The floor is the network:** even `BEGIN` never completes under 250 ms.
- **The SELECTs above 1 s** include connections being opened inside `pool.query` (TCP + TLS + SCRAM authentication), plus the allow-list outage (101 SELECT errors, 3 connection errors). That attribution is inferred, not proven.
- **Job-related statements:** 8 × 25 = 200 of about 5,980, which is **3.3 %**. The rest are health checks and polling loops.

### 3.3 API (Phase 1 baseline, `docs/perf/BASELINE-2026-11-27.md`, local laptop)
- p50 5.6–11.9 ms and p95 11–24 ms at 1 VU; 440–672 requests/s per endpoint at 10 VU; 0 % errors.
- `/health/ready` maxes out at about 52 requests/s.
- Each tenant request issues **6 fixed statements** (auth user lookup, membership, BEGIN, SET ROLE, set_config, COMMIT) plus 1–3 domain queries. The database accounts for 89–97 % of server time; every query executes in ≤ 0.39 ms.
- **Production API p50/p95/p99, requests/s and error rate: not measured.** Production load testing is prohibited, and the production API's `/metrics` was not read.

### 3.4 RAG (production benchmark 2026-12-05, 5 questions, 1 run each)
- **Time to first token:** 1,492 / 1,557 / 1,588 / 1,739 / 2,018 ms (mean 1,679 ms).
- **Total time:** 1,655–2,270 ms.
- **Quality:** 5 citations each, all answers correct.
- **SSE event order** start → token → citation → done held in 21/21 checks (offline regression).
- **Split between embedding, Qdrant search, the Postgres cross-check and the LLM in production: not measured.** The API exports `rag_retrieval_duration_seconds` and `llm_request_duration_seconds`, but they were not collected.

---

## 4. Identified bottlenecks (evidence-ranked)

| # | Bottleneck | Evidence | Where |
|---|---|---|---|
| B1 | Statement round trips over the WAN: 25 per document at about 0.29 s each | §3.1, §3.2; local 1.65 s vs production 8.8 s | `src/db/transaction.js`, `src/workers/processor.js` |
| B2 | Three-statement transaction preamble, repeated in 3 transactions per job and in every API tenant request | `transaction.js`; Phase 1 E-1 table | `src/db/transaction.js:7-9` |
| B3 | Writes nobody can see: `stage='embedding'` and `stage='indexing'` are uncommitted, then overwritten by `completed`. Under READ COMMITTED no other session ever sees them. | code | `processor.js:252,262` |
| B4 | Sequential remote calls: Qdrant delete (0.62 s) waits for embedding, although it doesn't depend on the embeddings | §3.1 | `processor.js:256-271` |
| B5 | Single unbounded Qdrant upsert body: about 15 KB of JSON per 768-d vector, so roughly 60–100 MB at 5,000 chunks. Qdrant's default `max_request_size_mb` is 32. Also a memory spike from `JSON.stringify`. | estimate (not observed; current documents are about 23 chunks) | `src/vector/qdrant.service.js:254` |
| B6 | Connection re-establishment: the pool uses the node-postgres default `idleTimeoutMillis` (10 s), so after any idle gap the next job opens a new TLS connection (about 3–5 round trips) | `src/db/index.js:16-19`; SELECT tail above 1 s | `src/db/index.js` |
| B7 | `RETURNING *` on the chunk insert sends all chunk text back over the WAN | code; INSERT mean 481 ms vs 287 ms for other writes | `src/repositories/chunk.repository.js:42` |
| B8 | Polling and the health check produce 96.7 % of worker statements | §3.2 | `src/worker.js:24,74,77` — **already covered by decision A1 (cutover runbook)** |

**Not bottlenecks (checked):**
- extraction, chunking and SHA-256 hashing;
- embedding batching (already batch 50 × concurrency 2; a typical document is one request);
- the collection check (cached per process);
- N+1 patterns (none in the worker);
- pool size (2 of 20 in use; prefetch is 1);
- lock contention (one job at a time, and recovery uses `SKIP LOCKED`).

---

## 5. Database findings

- **Pool:** `max = DATABASE_POOL_MAX` (20); no idle timeout set (default 10 s); no `statement_timeout`. The worker uses at most 1–2 connections. Oversized but harmless, because node-postgres opens connections lazily.
- **Transaction duration:** tx C stays open for the whole run (8.8 s average), including the B2, Cloudflare and Qdrant calls. This is deliberate: the row lock is what makes stale-job recovery skip live jobs (`job.repository.js:86-100`).
  - With one job at a time it causes no contention; it only holds 1 connection.
  - **Recommendation: keep it.** Changing it would weaken the recovery guarantee.
- **Indexes:** all worker queries are covered.

  | Query | Index |
  |---|---|
  | job by id | primary key |
  | chunks by document_id | `idx_chunks_doc_index`, plus the unique key (document_id, chunk_index) |
  | `markChunksEmbedded` | `id = ANY` on the primary key |
  | outbox relay | `idx_outbox_status_created (status, created_at)` |
  | recovery | `worker_stale_job_candidates()` over `idx_doc_jobs_org_status` |

  No missing index found. The tables are tiny (document_chunks about 1,300 rows).
- **RLS overhead:** the policies are simple `organization_id = current_setting(...)` comparisons; Phase 1 EXPLAIN showed ≤ 0.39 ms execution. The cost of RLS is the 2 extra preamble round trips, not policy evaluation.
- **Observation, not a performance issue, and out of scope:** the document `processing` status and the job stages are set inside the uncommitted transaction, so they are never visible to the API while a run is in progress. Users see `queued` until `ready`. Changing that would alter behaviour and is not proposed.

---

## 6. Embedding and Qdrant findings

- **Embedding:**
  - requests per document = ⌈chunks / 50⌉, at most 2 in flight;
  - 768-d `@cf/baai/bge-base-en-v1.5`, cls pooling;
  - all inputs validated before any request is sent;
  - retries bounded (3, full jitter);
  - a failure stops further batches (saves quota).
  - Measured 0.75 s for about 23 texts. **No unnecessary embedding requests** — chunks are embedded once per processing attempt.
  - Re-embedding on a retry is inherent to the rollback design and is **not** worth caching: it would need new storage and add consistency risk.
- **Point IDs** = chunk UUIDs. Deterministic per insert, so retries replace rather than duplicate.
- **Payload:** 10 small fields (about 400 bytes). The vector dominates the payload: 768 numbers as JSON text, about 15 KB per point (estimate).
- **Requests per document:** 1 delete-by-filter (`wait=true`) plus 1 upsert (`wait=true`). `wait=true` is needed so the document can be marked `ready` only once its vectors are searchable. **Keep it.**
- **Search (API):** questions are embedded through the Redis cache, then Qdrant is filtered by `organization_id` and `embedding_version`, then results are cross-checked against Postgres under RLS. Tenant filtering is enforced twice. **No change proposed.**
- **Network:** the HTTP keep-alive pool was already added in Phase 1 (`qdrant_pool.test.js`). Between jobs that are minutes apart the sockets expire anyway, so the first Qdrant call of a job pays a TLS handshake (part of the 0.62 s delete). Not cheaply avoidable.

---

## 7. Memory and CPU findings

- **CPU:** pdf.js runs on the main thread (0.24 s per document; 11 ms event-loop p99). With prefetch 1 that's fine. **No change proposed.**
- **Memory, per document:**
  - the file buffer (≤ 10 MB cap);
  - the pdf.js document;
  - the text held about 4 times over (pages, fullText, normalised pages, chunks), plus a fifth copy from `RETURNING *` (B7);
  - the embeddings: 5,000 × 768 numbers ≈ 31 MB as JS arrays;
  - plus the upsert JSON string (B5).
- **Worst case (5,000 chunks): about 150–250 MB above the 131 MB baseline** (estimate). Peak RSS is **not measured** — there is no peak gauge, and nothing that large has been processed. The 10 MB upload cap, the 20 MB text cap, the 5,000-chunk cap and the 300-page PDF limit bound it.
- **No leak indicators:** heap used is 45 MB after 23 h and 8 jobs. Sample size is small.

---

## 8. Security and multi-tenancy considerations

Every proposal below keeps these unchanged:
- FORCE RLS on the 8 tables;
- `SET LOCAL ROLE documind_app`;
- transaction-local `set_config(..., true)`;
- the non-BYPASSRLS logins `documind_api` and `documind_worker`;
- the job organisation re-check (`processor.js:112`);
- the job/document match check;
- `organization_id` on every Qdrant point.

**Specific cautions:**
- **P1-1 (combining the preamble)** puts the tenant UUID into SQL text, because multi-statement queries cannot take parameters.
  - Required safeguards: strict UUID validation (`/^[0-9a-f-]{36}$/i`, as `processor.js:29` already does), `client.escapeLiteral`, and a constant setting name checked against an identifier pattern.
  - A failure in any part must still roll back the whole transaction.
  - It needs dedicated injection and leak tests.
- **P1-3 (merging lookup and claim)** must keep the order: look up under the claimed organisation → reject a mismatch → claim. Lookup errors must keep the retry and dead-letter-after-N behaviour (`LOOKUP_ATTEMPTS_HEADER`).
- **P1-4 (combined final statement):** RLS applies to each sub-statement of a CTE. The audit INSERT's WITH CHECK must still run under `documind_app`, and the "document deleted while processing" check (`processor.js:302`) must stay.
- **Rejected:** caching auth or membership lookups in Redis — it would delay revocation; BYPASSRLS or privileged roles; disabling FORCE.

---

## 9. Ranked optimisation opportunities

**P0 — none open.** The only P0-class item, idle polling that would exceed Neon's 100 CU-h free quota, is already fixed by approved decision A1. It must ship with the 20 Dec cutover (runbook §9b).

### P1-1 — Send the transaction preamble in one round trip
- **Problem:** `BEGIN`, `SET LOCAL ROLE` and `set_config` are 3 separate round trips in every transaction (3 per job in the worker; every tenant request in the API).
- **Evidence:** `transaction.js:7-9`; BEGIN mean 289 ms; Phase 1 E-1 table.
- **Root cause:** node-postgres sends one statement per round trip; there is no pipelining.
- **Solution:** one simple-protocol query `BEGIN; SET LOCAL ROLE documind_app; SELECT set_config('<setting>', '<uuid>', true)`.
  - The UUID is validated and escaped with `escapeLiteral`; the setting name is a validated constant.
  - Same semantics: still transaction-local, still rolled back on error.
- **Benefit (estimate):** −2 round trips per transaction → worker −6 per job (**≈ −1.7 s**); API −2 of the 6 fixed statements per request. After the Neon cutover the API ↔ database link crosses networks, so this saving grows (not measured).
- **Risk:** medium (security-sensitive code path); small code change.
- **Files:** `backend/src/db/transaction.js`.
- **Tests:** `runtime_role/*.test.js`, `security/isolation.test.js`, `security/redis_isolation.test.js`. New: injection attempt rejected; the tenant setting is empty after COMMIT/ROLLBACK on the same pooled connection; an error mid-preamble rolls back.

### P1-2 — Drop the writes nobody can see in tx C
- **Problem:** the two job-stage UPDATEs are never visible and are overwritten at commit. The document `processing` UPDATE plus the following SELECT take 2 round trips where 1 would do.
- **Evidence:** `processor.js:163-169,252,262`; 7 UPDATEs per job.
- **Solution:**
  - Remove the 2 stage UPDATEs.
  - Replace the UPDATE + SELECT with `SELECT * FROM documents WHERE id=$1 AND deleted_at IS NULL FOR NO KEY UPDATE`. That's the same row-lock strength the UPDATE takes, so a concurrent delete still waits exactly as now.
  - Keep the `ready` UPDATE and its deleted-row check.
- **Benefit (estimate):** −3 round trips, **≈ −0.9 s per document**, and less WAL.
- **Risk:** low. The final persisted state is identical; the locks are equivalent.
- **Files:** `backend/src/workers/processor.js`, `backend/src/repositories/document.repository.js`.
- **Tests:** `processing/pipeline.test.js`, `processing/worker_db_architecture.test.js`, `security/hardening_documents.test.js`. New: a document deleted during processing still ends `deleted`, the job is not completed, and no vectors remain.

### P1-3 — Look up and claim the job in one transaction
- **Problem:** tx A (read-only lookup) and tx B (claim) each pay BEGIN, preamble and COMMIT.
- **Evidence:** `processor.js:93,139`.
- **Solution:** one tenant transaction: SELECT → the same organisation, document and completed checks → claim UPDATE → COMMIT. Error classification is kept separately for the lookup (retry/dead-letter header) and the claim (as now).
- **Benefit (estimate):** −3 round trips with P1-1 in place, otherwise −4 (**≈ −0.9 to −1.2 s**).
- **Risk:** medium (idempotency and duplicate-delivery paths).
- **Files:** `backend/src/workers/processor.js`.
- **Tests:** `queue/rabbitmq_reliability.test.js`, `processing/job_recovery.test.js`, `processing/pipeline.test.js`. New: duplicate delivery of a completed job → ack without a claim; a mismatched organisation or document → dead-letter, no claim; a lookup DB error → retry header incremented.

### P1-4 — Combine the finalisation writes
- **Problem:** `markChunksEmbedded`, document `ready`, job `completed` and the audit INSERT are 4 round trips.
- **Evidence:** `processor.js:295-327`.
- **Solution:** one statement built from data-modifying CTEs, returning the document row count, so the "deleted while processing" error is kept. Same values and same audit metadata.
- **Benefit (estimate):** −3 round trips, **≈ −0.9 s**.
- **Risk:** medium (RLS and WITH CHECK per CTE; error mapping).
- **Files:** `backend/src/workers/processor.js`; possibly `backend/src/repositories/job.repository.js`.
- **Tests:** as for P1-2, plus `runtime_role/worker_role.test.js` (the worker role can only write its own tenant's rows) and an audit row-content check.

### P1-5 — Upsert to Qdrant in bounded batches
- **Problem:** one request carries every point.
- **Evidence:** about 15 KB per point (estimate) against Qdrant's default 32 MB limit, so roughly 2,000+ chunks would fail. Unobserved, but reachable within the existing caps.
- **Solution:** in `upsertPoints`, send batches of a fixed size (e.g. 256 points ≈ 4 MB), sequentially, each with `wait=true`. Same IDs, payloads and validation. Optional: verify the cluster's real limit first (read-only).
- **Benefit:** removes a large-document failure mode and the 60–100 MB string spike. No change for typical documents (1 batch).
- **Risk:** low. A failure part-way is already handled: the processing rollback and failure path delete the document's vectors.
- **Files:** `backend/src/vector/qdrant.service.js`.
- **Tests:** `rag/qdrant_pool.test.js`, `processing/pipeline.test.js`. New: a mocked 600-point upsert produces 3 requests in order with identical points; a mid-batch failure → job retried and vectors cleaned up.

### P2-1 — Delete old vectors while embeddings are generated
- **Problem / evidence:** the Qdrant delete (0.62 s) waits for embedding (0.75 s); neither depends on the other.
- **Solution:** start `deleteByDocument` alongside `embedTexts`, and await both before the upsert.
- **Benefit (estimate):** ≈ −0.6 s per document.
- **Risk:** low–medium. On a reprocess whose embedding then fails, old vectors disappear about 0.75 s earlier than today. That's the same end state the existing failure path already produces.
- **Files:** `backend/src/workers/processor.js`.
- **Tests:** `pipeline.test.js`. New: an embedding failure → no orphan vectors and the document status is unchanged.

### P2-2 — Return only the needed columns from the chunk insert
- **Solution:** `RETURNING id, chunk_index, page_start, page_end, character_count, created_at`, and take the content from the local chunk array by `chunk_index`. Also drop the unused `RETURNING *` on `updateJobStatus` calls.
- **Benefit (estimate):** removes 1× the document text from the WAN download (about 23 KB typical; up to about 5 MB at the cap) and one copy in memory.
- **Risk:** low.
- **Files:** `backend/src/repositories/chunk.repository.js`, `backend/src/workers/processor.js`.
- **Tests:** `pipeline.test.js` (point payload `content_hash` unchanged).

### P2-3 — Longer worker pool idle timeout
- **Problem:** the 10 s default closes the connection between jobs, so the first transaction of each job reconnects (≈ 1 s; inferred from the SELECT tail).
- **Solution:** `idleTimeoutMillis` for the worker only (e.g. 60 s, which covers a job plus its retries), through an optional env setting that defaults to today's behaviour.
- **Risk:** low for Render. **For Neon, it must first be checked whether an idle open connection delays scale-to-zero (compute hours)** — not verified.
- **Files:** `backend/src/db/index.js`, `backend/src/config/env.js`.
- **Tests:** `processing/worker_db_architecture.test.js`.

### P3 — Optional
- **P3-1:** a peak-RSS gauge (`process.resourceUsage().maxRSS`) and a `db_round_trips_per_job` counter, so the after-measurement doesn't depend on estimates. Files: `src/observability/metrics.js`.
- **P3-2:** time-to-first-byte vs body time on B2 downloads (1.42 s for about 10 KB is latency-bound). Measure before changing anything.
- **P3-3:** finer histogram buckets below 250 ms (Phase 1 H-1).
- **Not recommended:** caching embeddings across retries; splitting tx C; more worker concurrency (prefetch > 1 — needs more CPU/RAM, which is explicitly unavailable); changing chunk size or batch size (would change RAG behaviour).

---

## 10. Expected impact (estimates; per typical 20–25-chunk document)

| Step | Round trips | Claim → ack time |
|---|---:|---:|
| Today | 25 | ≈ 11.7 s (tx C 8.8 s measured) |
| + P1-1 | 19 | ≈ 10.0 s |
| + P1-2 | 16 | ≈ 9.1 s |
| + P1-3 | 13 | ≈ 8.2 s |
| + P1-4 | 10 | ≈ **7.4 s (−37 %)** |
| + P2-1 | 10 | ≈ 6.8 s |
| + P2-3 (when idle before the job) | 10 | a further ≈ −1 s |

- **Assumptions:** 0.29 s per round trip. Download, embedding and Qdrant time unchanged.
- **After the Neon cutover:** the worker still talks to Oregon (us-west-2), so similar per-statement latency is expected (not measured).
- **API:** −2 statements per tenant request (P1-1), about −25–30 % of the fixed database statements. The production millisecond effect is **not measured** — it depends on the post-Neon API ↔ database round-trip time.
- **RAG answer quality, the embedding model, the 768-dimension vectors, the Qdrant collection, citations, SSE and history:** unchanged by every item above.

---

## 11. Complexity, risk and implementation sequence

| Order | Item | Complexity | Risk | Why this position |
|---:|---|---|---|---|
| 1 | P3-1 instrumentation (peak RSS, round trips per job) | S | very low | lets every later step be measured, not estimated |
| 2 | P1-2 drop the invisible writes | S | low | biggest saving per line of change; no semantic change |
| 3 | P1-5 batched Qdrant upsert | S | low | removes a latent failure |
| 4 | P1-1 single-round-trip preamble | S–M | medium | helps worker and API; needs the security tests first |
| 5 | P1-3 merge lookup and claim | M | medium | idempotency paths |
| 6 | P1-4 combined finalisation | M | medium | RLS-per-CTE checks |
| 7 | P2-1, P2-2 | S | low–medium | small additional gains |
| 8 | P2-3 | S | low; Neon check needed | only after the cutover, with CU-hours watched |

**Recommended timing:** implement and merge **after the 20 Dec cutover**, so the migration is not mixed with code changes. The cutover runbook deploys the same commit (`a442014`).

---

## 12. Required regression tests

All tests run only against `documind_test`, with the database safety guard on.

| Area | Existing tests | To add |
|---|---|---|
| Worker correctness | `processing/pipeline.test.js`, `embeddings/embedding_pipeline.test.js` | the final DB state (document, job, chunks, audit) is byte-identical before and after each change |
| Tenant isolation / RLS | `security/isolation.test.js`, `runtime_role/*.test.js` (4 files) | P1-1 injection, leak-after-commit and rollback-mid-preamble tests |
| Job idempotency / duplicate delivery | `queue/rabbitmq_reliability.test.js`, `processing/job_recovery.test.js` | P1-3 duplicate, mismatched-organisation and lookup-error cases |
| Retry and partial failure | `processing/pipeline.test.js`, `processing/job_recovery.test.js` | failure after the Qdrant delete / mid-batch upsert → retry, no orphan vectors |
| Embedding batch correctness | `embeddings/embedding_pipeline.test.js` | order preserved across batches with concurrency 2 (exists; keep it) |
| Qdrant upsert correctness | `rag/qdrant_pool.test.js` | batching splits, ordering, `wait=true` on every batch |
| Database architecture | `processing/worker_db_architecture.test.js` | statement-count assertion per job (guards against regressions) |
| RAG behaviour | `rag/rag.test.js`, `streaming/*.test.js`, offline `rag-regression` (21 checks) | unchanged; must stay 21/21 |
| Memory stability | none | process a 5,000-chunk synthetic fixture locally (mock embeddings); record peak RSS |

---

## 13. Before/after measurement plan (no production load)

1. **Environment:** the local Docker stack, `documind_test`, local MinIO. Real Cloudflare and Qdrant are used only for the 2 fixture documents already used in Phase 1 (`bench-handbook.pdf`, `bench-policies.docx`).
2. **Reproduce the WAN latency locally** by putting a free latency proxy (e.g. a Toxiproxy container adding 145 ms each way) between the worker and the test Postgres. Without it, local runs hide B1 (1.65 s vs 8.8 s).
3. **Per run, record:**
   - the deltas of `document_processing_duration_seconds` and `document_processing_stage_duration_seconds`;
   - `db_query_duration_seconds_count` by operation (statements per job);
   - the peak-RSS gauge (P3-1);
   - Qdrant request counts.

   Do 10 runs per document, at the same commit, before and after each change.
4. **Pass criteria:**
   - statements per job = target (25 → 10);
   - median job time improves;
   - extraction, embedding and indexing stage times unchanged within noise;
   - all tests green;
   - offline RAG regression 21/21;
   - identical chunk counts and `content_hash` values.
5. **Production confirmation after deploy:** read the live worker `/metrics` (read-only) after the next real uploads. Compare the tx C mean (8.80 s today) and the UPDATE count per job (7 today → 2 after P1-2 and P1-4).
6. **Large-document check (P1-5, memory):** a synthetic 5,000-chunk document with mocked embeddings against local Qdrant or a mock — never the production collection.

---

## 14. Safety statement for this audit

**Read-only actions taken:**
- read source, tests and the Phase 1 baseline;
- one read of the worker's `/metrics` endpoint (`docker exec … wget`);
- one read-only index listing on `documind_test`;
- read earlier benchmark logs in the session scratchpad.

**Not done:**
- no production database query or write;
- no environment, configuration or code change;
- no service restart, deploy, commit or push;
- no production load.

No secrets were printed. The only file created is this report.
