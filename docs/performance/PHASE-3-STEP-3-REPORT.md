# DocuMind — Phase 3, Step 3.3: Worker concurrency and queue optimization

- **Date:** 2026-12-09
- **Scope:** H1 (worker restart stalls a document ~30 min) and H2 (embedding concurrency fixed at 2) from the Step 3.1 audit. Other worker/queue items were reviewed and deferred (§6).
- **Status:** implemented, tested, measured (local / simulated). Full backend suite passed (§4).
- **Not done:** nothing committed, pushed or deployed. No production worker, queue, database or Cloudflare setting changed. **The embedding concurrency default is unchanged (2).**

Result labels: **[L]** local · **[S]** simulated network · **[P]** production · **[C]** from code/config.

---

## 1. Problems

| # | Problem | Evidence |
|---|---|---|
| H1 | The claim (`status='processing'`) is committed before processing. If the worker stops mid-job (deploy, crash, host sleep — two production crashes in the incident report), the broker redelivers the unacked message, but `claimJob` refuses a `processing` job whose lock is younger than `JOB_LOCK_TIMEOUT_MINUTES` (30). The delivery is **acked as "already claimed"** and the document waits for the stale-job sweep: **≥ 30 min**. | **[C]** `job.repository.js` `claimJob`, `processor.js`, `document.worker.js` (20 s drain, then unacked); **[L]** reproduced below |
| H2 | Embedding requests per document run at most 2 at a time, hard-coded. On the production 1,095-chunk document embedding took **12.5 s** (35 % of the 36.2 s job). | **[P]** worker `/metrics`; **[C]** `cloudflare-embedding.provider.js` |

---

## 2. Changes

| File | Change |
|---|---|
| `backend/src/repositories/job.repository.js` | `reclaimAbandonedJob()`: one statement — `WITH free AS (SELECT … FOR UPDATE OF j SKIP LOCKED) UPDATE …`. Takes a `processing` job only if **no transaction holds its row lock** (a live run holds it for its whole transaction via `lockForProcessing` — the same liveness signal stale-job recovery uses). Never waits for a lock. Same give-up rules as recovery: not if `attempts ≥ max_attempts`, not if a newer job exists for the document. Increments `attempts`, sets `worker_id`, `locked_at`. Runs under RLS in the tenant transaction. |
| `backend/src/workers/job-claim.js` (new) | `isClaimable()` (moved unchanged from `processor.js`) and `claimForDelivery()`: the unchanged `claimJob` first; only when it returns nothing **and** the delivery is a broker redelivery (`redelivered === true`) **and** the job is `processing`, try `reclaimAbandonedJob`. |
| `backend/src/workers/processor.js` | Uses `claimForDelivery` inside the existing lookup-claim transaction (P1-3; no extra transaction). On a re-claim: annotation `reclaimed: 1` in the per-job summary, log line `worker.job.reclaimed`, metric `document_processing_jobs_recovered_total{outcome="reclaimed"}`. 494 → 489 lines. |
| `backend/src/workers/document.worker.js` | Passes `redelivered` from `msg.fields.redelivered` to the processor. |
| `backend/src/observability/metrics.js` | Help text of the recovered-jobs counter lists `reclaimed` (bounded label value). |
| `backend/src/config/env.js` | `CLOUDFLARE_EMBEDDING_CONCURRENCY` (integer 1–8, **default 2 = unchanged**). |
| `backend/src/ai/providers/cloudflare-embedding.provider.js` | Default per-document concurrency comes from that setting; an explicit per-call value still wins. |
| `backend/tests/processing/worker_p33_reclaim.test.js` (new) | 14 tests (§4). |

### Why it is safe

- **No stealing from a live run:** `SKIP LOCKED` on the job row. A live processing transaction holds that row `FOR UPDATE` for the whole job, so a live job is never taken, and the delivery does not wait.
- **The narrow window** between the claim commit and the processing transaction's row lock is already covered: `lockForProcessing` requires `worker_id` = this worker, so a run whose claim was taken over aborts with `ClaimLostError` (ack, no writes) — existing behaviour, now tested with racing redeliveries.
- **Only broker redeliveries** (`redelivered` flag: the previous consumer's channel closed with the message unacked). A fresh message for a `processing` job keeps the old behaviour (ack as skipped).
- **Recovery rules kept:** exhausted or superseded jobs are left to stale-job recovery, which fails them exactly as before.
- **Tenant isolation:** runs inside the message's tenant transaction under RLS; a re-claim attempted from another tenant sees nothing (tested).
- **Idempotency:** a re-claimed job is processed once; tests check one completion audit row and exactly one Qdrant point per chunk after two racing redeliveries.

---

## 3. Measurements

### H1 — redelivery of a job abandoned by a dead worker **[L]**

Same scenario on the unchanged baseline worktree (`f696821`) and on the working tree: job `processing`, lock 1 min old, previous worker gone (no transaction holds the row), redelivered message.

| | Before (`f696821`) | After (Step 3.3) |
|---|---|---|
| Delivery outcome | acked as **skipped**; job left `processing`, document `uploaded` | **re-claimed and processed**: job `completed`, attempts 1 → 2, document `ready` |
| Time until the document is ready | **≥ 30 min** — waits until the lock is older than `JOB_LOCK_TIMEOUT_MINUTES` (30), then the sweep (every 60 s) requeues it **[C]** | **1,171 ms** (small PDF, local) |

### H2 — embedding stage vs concurrency **[S]**

Real provider code against the fake Cloudflare behind a proxy adding 550 ms each way (≈ 1.1 s per request, chosen to match production). 50 texts per request, 3 runs each, median:

| Texts (requests) | Concurrency 2 (default) | Concurrency 4 | Change |
|---|---|---|---|
| 600 (12) | 6,750 ms | 3,395 ms | −50 % |
| 1,095 (22) | **12,402 ms** | **6,775 ms** | −45 % |

The concurrency-2 simulation (12.4 s) matches the production measurement for the same document size (12.5 s **[P]**), which supports the model. **Whether Cloudflare keeps per-request latency flat at 4 concurrent requests is not verified [P: not measured].**

Cost: Workers AI bills neurons per input, so the **same texts cost the same** at any concurrency. Only the request rate rises: at 4 × ~1 s requests ≈ 240 requests/min during one large document. Check the current Workers AI rate limit for `@cf/baai/bge-base-en-v1.5` before raising the setting; 429s are retried with backoff (existing behaviour, up to 3 retries).

**Recommendation:** set `CLOUDFLARE_EMBEDDING_CONCURRENCY=4` on the worker at the next deployment (an environment change — needs your approval), then compare the production `embedding` stage time.

---

## 4. Tests

### New: `tests/processing/worker_p33_reclaim.test.js` — 14/14 passed

1. Redelivered abandoned job → re-claimed and processed now; attempts 2; document ready; one completion audit; metric +1; log line.
2. Fresh (not redelivered) delivery → old behaviour (skipped, untouched, re-claim never attempted).
3. Row locked by a live transaction → not re-claimed, delivery returns in < 3 s (no lock wait), job untouched.
4. Attempts exhausted → not re-claimed.
5. Superseded by a newer job → not re-claimed.
6. Redelivered queued job → normal claim, not counted as a re-claim.
7. Redelivered completed job → duplicate ack.
8. Two racing redeliveries → exactly one completes; one audit row; Qdrant points = chunks.
9. Tenant isolation of the re-claim (RLS).
10. `claimForDelivery` decision table (only `redelivered === true` and `processing`).
11. The worker passes the broker's `redelivered` flag (true / false / missing → false).
12–14. Embedding concurrency: default 2 from the setting; configured 4 honoured (peak in-flight = 4, order kept); per-call value wins.

### Full backend suite after Steps 3.2 + 3.3 (one file at a time, memory check before each)

| Files | Passed | Failed | Skipped |
|---|---|---|---|
| **64 / 64** | **1,230** | **0** | 31 (credential-gated: 8 live Cloudflare, 23 runtime-role; as in Phase 2) |

Includes `job_recovery` (real worker process killed mid-job; 9/9), `rabbitmq_reliability` (11/11), `worker_p13_lookup_claim` (12/12), `tenant_preamble` (31/31), `isolation` (29/29), `db_limits_p32` (22/22).

---

## 5. Production effect (expected, not measured)

- **H1:** a document in flight during a worker restart, crash or host sleep is resumed seconds after the worker reconnects instead of ≥ 30 minutes later — provided PostgreSQL has released the dead session's lock (immediate for a clean disconnect; for a silently dropped connection, when the server notices it). Otherwise the existing 30-minute sweep still applies.
- **H2:** none until the setting is raised.

## 6. Reviewed and deferred

| Item | Decision | Reason |
|---|---|---|
| Several jobs per worker (prefetch > 1) | Deferred | One worker on a home PC; production queue depth 0 **[P]**; a large job peaks at ~300 MB **[L]**; parallel jobs would multiply memory and DB connections for no measured backlog. |
| Outbox relay publishes inside a transaction (L8) | Deferred | Runs every 15 s on a few rows; no measured cost. |
| Retry delays built from 5 s hops through the main queue | Deferred | Retries are rare (0 in the production window **[P]**). |
| Broker `consumer_timeout` (30 min) vs very long jobs | Noted | Largest measured job 36 s; no risk at current sizes. |
| Worker pool idle timeout (P2-3) | Deferred | Excluded from Phase 3 until after the Neon cutover. |

## 7. Rollback

H1: revert the four worker files (no schema or data change; jobs fall back to the 30-minute sweep). H2: nothing to roll back while the setting stays at 2.
