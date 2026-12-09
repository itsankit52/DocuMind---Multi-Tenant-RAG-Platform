# DocuMind — Phase 3 Completion Report: Advanced Performance & Scalability

- **Date:** 2026-12-09
- **Repository state:** Phase 2 remainder + Phase 3 committed as `97bfec3` and pushed to `origin/main` on 2026-12-09 (with the 5 earlier Phase 2 commits). Deployment status on Render not verified (auto-deploy is Render's default).
- **Baseline for before/after:** a separate worktree at `f696821` (Phase 2 code only for unchanged files; for files Phase 3 changed, the measurements compare the old code with the new).

Result labels used throughout: **[L]** local (this laptop, `documind_test`) · **[S]** simulated network (local fake provider behind a delay proxy) · **[P]** production · **[C]** derived from code/configuration. **No local or simulated figure is claimed as a production improvement.**

---

## 1. Executive summary

Phase 3 fixed the four high-severity findings of the Step 3.1 production audit and added the missing first-token metrics:

1. **A worker restart no longer strands a document for ≥ 30 minutes.** A redelivered job abandoned by a dead worker is re-claimed immediately and safely (row lock as the liveness signal). **[L]** ≥ 30 min → 1.2 s.
2. **Database waits are bounded** on the API: a delete or rename during processing returns *409, try again* after 5 s instead of hanging; an exhausted pool returns *503* after 10 s instead of never answering. Worker transactions are untouched.
3. **Large-document embedding can be ~2× faster** with a new setting (`CLOUDFLARE_EMBEDDING_CONCURRENCY`; default unchanged at 2). **[S]** 1,095 chunks: 12.4 s → 6.8 s at 4.
4. **Chat after a pause no longer reconnects to Workers AI twice** (shared keep-alive pool; Cloudflare sends no keep-alive hint). **[S]** 423 → 220 ms per call at 100 ms one-way latency.
5. **Non-streaming answers have an overall deadline** (90 s instead of ≈ 4 min of retries).
6. **First-token latency is now measured** in production metrics, by stage.
7. **Chat streaming renders 21× fewer Markdown parses per token** in a 40-message conversation; background tabs stop polling.
8. A **repeatable RAG evaluation** shows Recall@5 = 1.0, correct attribution and zero cross-tenant leakage offline; no retrieval change was justified, so none was made.

Production effect of every item is **expected, not measured**, until the changes are deployed.

---

## 2. Completed optimizations

| Step | Change | Files | Evidence |
|---|---|---|---|
| 3.2 | Pool connect timeout 10 s + TCP keep-alive + `application_name`; API-only `SET LOCAL statement_timeout 15 s / lock_timeout 5 s / idle_in_transaction 60 s` inside the existing single-round-trip preamble; DB-limit errors → 409/503 | `config/env.js`, `db/index.js`, `db/transaction.js`, `utils/AppError.js`, `middleware/error-handler.js`, `middleware/auth.js`, `documents/document.service.js` | §4.1 |
| 3.3 | Fast re-claim of abandoned jobs on broker redelivery (`FOR UPDATE SKIP LOCKED`); configurable embedding concurrency | `repositories/job.repository.js`, `workers/job-claim.js` (new), `workers/processor.js`, `workers/document.worker.js`, `observability/metrics.js`, `ai/providers/cloudflare-embedding.provider.js`, `config/env.js` | §4.2 |
| 3.4 | Qdrant search without payload (ids and scores only) | `rag/retrieval.service.js` | §4.3 |
| 3.5 | Repeatable retrieval evaluation (dataset + test); no retrieval change | `tests/fixtures/rag-eval.dataset.js`, `tests/rag/rag_eval.test.js` | §4.4 |
| 3.6 | Workers AI keep-alive pool; 90 s overall deadline for non-streaming generation; first-token and stage metrics | `ai/cloudflare-client.js`, `ai/providers/cloudflare-llm.provider.js`, `conversations/chat-stream.service.js`, `observability/metrics.js`, `config/env.js` | §4.5 |
| 3.7 | Redis/caching reviewed; no change (only candidates were security-sensitive or change while read) | — | Step 3.7 report |
| 3.8 | Memoized chat messages; no polling in hidden tabs | `frontend/src/pages/ChatPage.jsx`, `frontend/src/hooks/useDocuments.js` | §4.6 |
| 3.9 | Observability reviewed against the required list; gaps closed by 3.6; alerts recommended | — | Step 3.9 report |

New settings (all optional, safe defaults): `DB_POOL_CONNECTION_TIMEOUT_MS` 10000, `DB_API_STATEMENT_TIMEOUT_MS` 15000, `DB_API_LOCK_TIMEOUT_MS` 5000, `DB_API_IDLE_TX_TIMEOUT_MS` 60000, `CLOUDFLARE_EMBEDDING_CONCURRENCY` 2, `CLOUDFLARE_LLM_SYNC_DEADLINE_MS` 90000. No schema change, no migration.

---

## 3. Deferred or rejected

| Item | Decision | Reason |
|---|---|---|
| P2-3 worker pool idle timeout | Deferred | Excluded until after the Neon cutover (as instructed) |
| Auth / membership caching | Rejected | Security (stale permissions) — your decision |
| HNSW tuning, quantization, extra payload indexes | Deferred | < 10,000 points per collection: exact search, 100 % recall; no filter needs more indexes |
| Hybrid search, reranking, query expansion | Deferred | Evaluation shows no relevance problem; each adds latency or a provider call |
| `max_tokens` 256 (M7) | Deferred, now measurable | Decide from `llm_finish_total{reason="length"}` in production |
| M1 overlap embedding with DB work / merge pre-stream transactions | Deferred | Needs production TTFT stage data (now collected); touches tenant-check ordering |
| M8 cancel retrieval on disconnect | Deferred | Stream already stops waiting; residual waste is one embedding + one search |
| Several jobs per worker; outbox relay; retry hops | Deferred | Queue depth 0 in production; memory-bound home PC |
| Grafana, tracing backend, circuit breakers | Not added | Zero-budget policy; hosting and memory cost; no measured need |
| Bundle splitting beyond current lazy routes | Not needed | Initial JS 115 kB gzip; Markdown already split |
| SSE backpressure, token batching, list virtualization | Not needed | Small outputs; pagination; memoization removed the cost |

---

## 4. Before / after results

### 4.1 Database waits (3.2) **[L]**

| Scenario | Before (`f696821`) | After |
|---|---|---|
| Delete a document whose row a processing transaction holds for 8 s | 200 after 8,064 / 8,038 / 8,052 ms | **409 after 5,035 / 5,018 / 5,013 ms**, document not deleted |
| Any request with the pool exhausted | no response within the 20 s test cap | **503 after 10,018 ms** |
| Preamble cost of the three limits (A/B, median of 2 × 2,000) | 1.751 / 1.734 ms | 1.798 / 1.760 ms (+0.03–0.05 ms, same round trip) |

### 4.2 Worker (3.3)

| Scenario | Before | After |
|---|---|---|
| Redelivery of a job abandoned by a stopped worker **[L]** | acked as skipped; document waits ≥ 30 min **[C]** | **re-claimed, ready in 1,171 ms** |
| Embedding, 1,095 chunks, ≈ 1.1 s per request **[S]** | 12,402 ms (concurrency 2; production measured 12.5 s **[P]**) | 6,775 ms at concurrency 4 (setting, default unchanged) |
| Embedding, 600 chunks **[S]** | 6,750 ms | 3,395 ms at 4 |

### 4.3 Qdrant (3.4) **[L]**

Search response 3,503 → **619 bytes (−82 %)**; latency unchanged within noise locally (median ≈ 14 ms both, p95 ≈ 27.5 ms both).

### 4.4 Retrieval quality (3.5) **[L]**, offline lexical-proxy embeddings

Recall@1/@3/@5 = 1.00, MRR 1.00 (12 questions); attribution 12/12 correct; cross-tenant chunks 0; duplicates 0; retrieval median 8.7 ms locally. Unchanged by Phase 3 (the payload change keeps the same ids and scores).

### 4.5 AI inference (3.6)

| Scenario | Before | After |
|---|---|---|
| AI call after 8 s idle, server without keep-alive hint (= Cloudflare) **[S]** | 423 ms, new connection every time | **220 ms, connection reused** |
| Non-streaming generation, provider failing/hung **[L]** | up to 4 × 60 s + backoff | **≤ 90 s** total (test: deadline enforced within 1.5 s) |
| Time to first token | not measured (no metric) | measured by stage after deployment — **no figure claimed** |

### 4.6 Frontend (3.8) **[L]** (jsdom; relative only)

| Scenario | Before | After |
|---|---|---|
| Markdown parses while streaming 40 tokens into a 40-message chat | 840 (21 per token) | **40 (1 per token)** |
| Time to apply those 40 tokens | 414 ms | **89 ms** |
| Requests from a hidden tab with a processing document | 20 per minute **[C]** | 0, one refresh on return |
| Initial bundle | 354.5 kB JS (115.1 kB gzip) + 60.6 kB CSS | unchanged |

### 4.7 Reduced end-to-end benchmark (Step 3.10) **[S]**

Isolated test stack (`documind_test`, local MinIO/Qdrant, fake Cloudflare) with production-like simulated one-way delays: PostgreSQL 145 ms, Qdrant 150 ms, AI 180 ms. Sequential; each run started only with ≥ 0.8 GB free (large: ≥ 1.2 GB). Harness: the Phase 2 benchmark (`bench.js`, `api-bench.js`), unchanged.

**Important:** the baseline is commit `f696821`, which also lacks the *uncommitted Phase 2* changes. This table therefore shows **Phase 2 + Phase 3 combined**. The worker and API gains below come mainly from Phase 2 (22 → 11 SQL statements per job; single-round-trip tenant preamble); Phase 3's own effects are the per-step measurements in §4.1–4.6.

| Document processing (warm jobs, median) | Before (`f696821`) | After (Phase 2 + 3) | Change |
|---|---|---|---|
| Small (12 chunks), 4 warm jobs | 7,938 ms | **4,183 ms** | −47 % |
| Medium (120 chunks), 2 warm jobs | 8,540 ms | **4,732 ms** | −45 % |
| Large (600 chunks) | **not run** (RAM stayed < 1.2 GB) | 7,438 ms (1 warm job) | — |
| SQL statements per job | 22 | 11 | −50 % |
| Throughput (jobs/min), small / medium | 7.0 / 6.3 | 12.3 / 10.5 | +75 % / +66 % |
| Peak RSS, small / medium / large | 134 / 174 MB / — | 134 / 176 / 252 MB | unchanged |
| CPU (user + system) per small run of 5 jobs | 1,001 ms | 906 ms | — |

| API latency, 200 requests per endpoint | Before median / p95 / p99 | After median / p95 / p99 |
|---|---|---|
| List documents, no added DB delay | 7.6 / 10.6 / 13.7 ms | 6.4 / 8.3 / 9.6 ms |
| List documents, 5 ms one-way DB delay | 218.5 / 221.1 / 222.2 ms | **156.2 / 158.5 / 162.4 ms** |
| Document details, 5 ms | 218.7 / 220.7 / 222.2 ms | 156.1 / 158.3 / 159.7 ms |
| List conversations, 5 ms | 218.8 / 221.4 / 222.1 ms | 156.2 / 158.3 / 170.7 ms |
| Conversation messages, 5 ms | 281.1 / 285.2 / 298.2 ms | 218.5 / 221.0 / 234.0 ms |
| DB statements per request | 7 (messages: 9) | 5 (messages: 7) |
| Errors | 0 | 0 |

Not covered: queue waiting time (no backlog simulated), stress with concurrent documents, browser memory, and the large-document baseline. Production figures require deployment.
- **Production** TTFT, API latency and worker timings after Phase 3: require deployment.
- **Live-model** retrieval evaluation (`CLOUDFLARE_LIVE_TESTS=1`): needs credentials and quota approval.

---

## 5. Test counts

### 5.1 Backend, final Step 3.10 run (one file at a time, ≥ 0.8 GB free before each file)

| Files | Passed | Failed | Skipped |
|---|---|---|---|
| **64 of 67 run** | **1,180** | **0** | 31 (credential-gated: 8 live Cloudflare, 23 runtime-role) |

That run was stopped by Claude Code (system critically low on memory) after file 64. The remaining 3 files were then run separately:

| File | Result |
|---|---|
| `streaming/chat_stream` | 18/18 passed (3 runs) |
| `streaming/stream_units` | 29/29 passed |
| `streaming/chat_stream_failures` | **1st run: 10 failed, 6 passed**; then 16/16 passed in 3 consecutive re-runs (one alone, two directly after `chat_stream`, as in the failing run) |

**All 67 files: 1,227 passed, 31 skipped; one intermittent failure, investigated (§5.5).**

Coverage of the 64 files includes RLS/isolation, tenant preamble, runtime roles (API flows), worker, RabbitMQ, Qdrant, Redis and the offline RAG end-to-end suites (`rag`, `rag_eval`, `pipeline`).

### 5.2 New Phase 3 tests (all passing)

`db_limits_p32` 22 · `worker_p33_reclaim` 14 · `retrieval_payload_p34` 3 · `rag_eval` 3 · `ai_inference_p36` 7 · frontend `chatRender.p38` 1 + hidden-tab polling 1 · `tenant_preamble` (2 assertions updated to the new exact preamble) 31.

### 5.3 Frontend

- `chat.test.jsx`, `documents.test.jsx`, `chatRender.p38.test.jsx`: **33/33 passed** after the Step 3.8 changes.
- Production build after the Step 3.8 changes: **succeeded** (1.9 s, §4.6).
- **Full frontend suite after Step 3.8: 20 files, 194 passed, 0 failed.**

### 5.4 Docker images (Step 3.10)

| Image | Result |
|---|---|
| `documind-api:phase3-local-20261209` | built, 368 MB; contains Phase 3 code; no `tests/`, no `.env`; runs as `node` (non-root); command `node src/server.js` |
| `documind-worker:phase3-local-20261209` | built, 368 MB; same checks; command `node src/worker.js` |

New tags only: no `:render*` tag overwritten, no container started or replaced (production worker still on `documind-worker:render-pgfix-16bbbe9`). Lowest free RAM during the builds: 0.82 GB (watchdog would have cancelled below 0.6 GB).

### 5.5 Investigation of the intermittent `chat_stream_failures` failure

| Code | Runs | Result |
|---|---|---|
| Phase 3 (working tree), warning logs on | 10 | **10/10 passed (160/160 tests)** |
| Pre-Phase-3 baseline (`f696821` worktree; verified to run the old client without the pool), warning logs on | 10 | **10/10 passed (160/160)** |
| Phase 3, default (silent) logs — same conditions as the failing run | 3 | 3/3 passed |
| Earlier re-runs (Phase 3) | 4 | 4/4 passed |

**Total since the failure: 27/27 runs passed on both code versions; the failure did not reproduce.**

What the one failing run shows: every test that needs a *successful* LLM answer failed; the 6 that passed are exactly those that expect an LLM error or fail before the LLM (Qdrant, embedding, PostgreSQL). So question embedding and retrieval worked, and only the suite's own fake LLM server (started inside the test process) failed for the whole file. The run took **46.8 s instead of 6–13 s**, consistent with each LLM call failing and being retried 3 times with backoff — i.e. retryable connection-level or 5xx failures, not timeouts (limits are 60 s per attempt, 120 s per stream). It started within minutes of the system reaching critically low memory (the event that made Claude Code stop the full suite).

**Likely root cause:** environmental — the local fake LLM server in that one process was unreachable or failing while Windows was under severe memory pressure. Not proven, because test logging was silent in that run.

**Step 3.6 connection pool:** no evidence it caused the failure (0/13 failures with it since, 0/10 without it; the pool is per origin and per process, and the embedding calls that share it worked in the failing run). One real risk of the pool was checked separately: `api.cloudflare.com` kept an idle keep-alive connection open for more than 130 s (probe limit), longer than the pool's 60 s idle limit, so the pool does not hand out connections Cloudflare has already closed.

**Recommended fix (test-only, not applied):** make this suite log the underlying provider error when a stream ends with an unexpected `error` event (e.g. assert with the last `fake.requests` entry and the captured `LLM generation failed` log), so a recurrence is diagnosable. No application change is indicated.

---

## 6. Resource consumption **[L]**

- No new service, container, dependency or paid tool. `undici` (already a dependency, used for Qdrant) now also pools Workers AI connections (≤ 16 sockets, idle 60 s).
- API: up to 3 extra `SET LOCAL` statements inside the existing preamble round trip (+0.03–0.05 ms).
- Worker: embedding concurrency unchanged unless configured; at 4, at most 4 × 50 texts in flight (a few hundred kB).
- Frontend: fewer renders and requests; bundle unchanged.

---

## 7. Security verification

| Requirement | How verified |
|---|---|
| RLS, FORCE RLS, transaction-local tenant settings, runtime roles, no BYPASSRLS | Unchanged code paths; `tenant_preamble` (exact preamble pinned incl. limits), `isolation`, runtime-role suites; limits run *after* `SET LOCAL ROLE` in the same transaction |
| No tenant context leakage across pooled connections | Limits are `SET LOCAL` (transaction-scoped); `db_limits_p32` checks they are gone after commit and after rollback |
| Re-claim cannot cross tenants or steal live jobs | `worker_p33_reclaim`: RLS test, live-lock test, racing redeliveries (one completion, Qdrant points = chunks) |
| Qdrant tenant filter mandatory; no cross-tenant retrieval | `retrieval_payload_p34` (filter in every request, tenant B never sees A), `rag_eval` (0 leaks), `rag.test` |
| Citations from authorized documents only | `rag_eval` attribution 12/12, `chat_stream` |
| Metrics carry no identifiers | `ai_inference_p36` asserts no org/conversation id in new series; `cardinality_security` suite |
| Error messages leak nothing | 409/503 messages are fixed strings; the SQLSTATE stays server-side in logs |
| Secrets | No `.env` read or printed; Workers AI token still non-enumerable (tested); one public, unauthenticated Cloudflare header check |
| Auth, RBAC, membership | Unchanged (auth middleware only maps DB-limit errors to 503 instead of 401) |

---

## 8. Neon compatibility

All database changes are plain PostgreSQL 16 `SET LOCAL` settings and client-side pool options — valid on Render PostgreSQL and on Neon (pooled or direct). Not yet verified against Neon itself (cutover is Sunday 20 Dec 2026). Notes for the cutover: `statement_timeout`/`lock_timeout` are transaction-local, so they work through PgBouncer transaction pooling; `idle_in_transaction_session_timeout` is set only for API transactions, never the worker's long job transaction; `application_name` lets Neon's monitoring tell API from worker. P2-3 was not included.

---

## 9. Known limitations

1. All improvements are local or simulated; production gains are expected, not proven.
2. The end-to-end benchmark ran in reduced form only (§4.7): no large-document baseline, no concurrency stress, and its baseline also lacks Phase 2.
3. Retrieval quality was evaluated with lexical fake embeddings, not the production model.
4. The H1 re-claim depends on PostgreSQL having released the dead worker's session lock; for a silently dropped connection that happens when the server notices it (TCP keep-alive), otherwise the 30-minute sweep still applies.
5. Raising `CLOUDFLARE_EMBEDDING_CONCURRENCY` should be checked against the current Workers AI rate limit first.
6. A 15 s statement timeout on the API could cut a legitimately slow query; none of the measured API queries come close (production SELECT mean 445 ms, mostly network).

---

## 10. Production deployment readiness

**Code: ready for review and release, pending your approvals.** All local verification is done; one intermittent test failure was investigated and not attributed to Phase 3 (§5.5).

Before deploying, still needed (in this order):
1. ~~Investigate the intermittent `chat_stream_failures` failure~~ — done (§5.5): not reproduced in 27 runs; no Phase 3 cause found. Optional: add the test-only diagnostic logging.
2. ~~Build the API and worker Docker images~~ — done (§5.4).
3. ~~Commit and push~~ — done on your approval: one combined commit `97bfec3` on `main` (the phases share files, so a clean split was not possible).
4. Deploy — pushing `main` probably triggered a Render deploy of the API and frontends; **check the Render dashboard**. The worker on the PC still runs its old image and needs a separate, approved update. Suggested order: API and worker together (the re-claim and the limits are independent; no migration). Optionally set `CLOUDFLARE_EMBEDDING_CONCURRENCY=4` on the worker after checking the Workers AI rate limit (environment change — needs approval).
5. After deployment, compare production `chat_time_to_first_token_seconds`, `document_processing_stage_duration_seconds{stage="embedding"}`, 409/503 rates and `llm_finish_total{reason="length"}` with the Step 3.1 baseline. Only then can production improvement be claimed.

Timing: the Neon cutover is Sunday 20 Dec 2026, 10:00 IST. Deploying Phase 3 at least a few days earlier, or after the cutover, avoids changing two things at once.
