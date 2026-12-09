# DocuMind — Performance Phase 2, Step 2: P1-2 Report

- **Date:** 2026-12-07
- **Branch:** `perf/low-risk-optimizations` (HEAD `50aa649`). Uncommitted; builds on the uncommitted Step 1 instrumentation.
- **Scope:** P1-2 only — remove three avoidable PostgreSQL round trips from the worker's processing transaction.
- **Result:** implemented. A successful job now issues **22 statements instead of 25** (measured).
  - With a simulated 0.29 s round trip, the median job is **966 ms faster (−12.2 %)** (measured, local).
  - Production impact: estimated, not deployed.

---

## A. Files inspected
- `backend/src/workers/processor.js` — the full processing transaction, failure and retry paths.
- `backend/src/repositories/{document,job,chunk,audit}.repository.js`
- `backend/src/db/{index,transaction}.js`
- `backend/src/workers/job-recovery.js` and `worker_stale_job_candidates` (the stale-job reader)
- `backend/src/documents/document.service.js` — the API readers of `job.stage`.
- `frontend/src/pages/DocumentDetailsPage.jsx` — the UI reader of `job.stage`.
- **Catalog of `documind_test` (read-only):** `pg_policies`, `pg_trigger`, `pg_rules`, RLS/FORCE flags, unique indexes on `documents`, functions, grants for `documind_app`, foreign keys that reference `documents`.
- **Tests:** `tests/processing/*`, `tests/observability/instrumentation.test.js`, `tests/security/audit_fixes.test.js`, `tests/runtime_role/*`.
- **Reports:** `docs/performance/PHASE-2-AUDIT.md`, `PHASE-2-STEP-1-REPORT.md`.

## B. Files modified

| File | Change |
|---|---|
| `backend/src/repositories/document.repository.js` | +16: `markProcessing(client, id)` = the worker's existing UPDATE + `RETURNING *` |
| `backend/src/workers/processor.js` | −10 / +6 versus Step 1: UPDATE + `findById` → `markProcessing`; two stage UPDATEs removed (447 lines) |
| `backend/tests/processing/worker_p12_semantics.test.js` | **new**, 13 tests |
| `backend/tests/processing/worker_perf.test.js` (Step 1 file) | expected counts updated to the new measured values (25 → 22; retry path 22 → 21; `stageStatusUpdatesMs` no longer expected) |
| `backend/tests/processing/worker_db_architecture.test.js` | fault-injection mock moved from `docRepo.findById` to `docRepo.markProcessing` (1 line + comment); assertions unchanged |
| `backend/tests/observability/instrumentation.test.js` | the same mock move, in 2 tests; assertions unchanged |
| `docs/performance/PHASE-2-STEP-2-REPORT.md` | **new**: this report |

**Why those three tests changed:**
- They used `findById` only as the hook for "the worker's document fetch fails / returns nothing". The worker now fetches through `markProcessing`, so the hook moved with it.
- What they verify is unchanged: the permanent-failure transaction, the retry and failure metrics.
- `findById` is still used by 6 API paths and is unchanged.

**Not touched:**
- `withTenantTransaction`, RLS policies, roles, grants, migrations, the schema;
- job claim and lock SQL, the retry and dead-letter logic, Qdrant/embedding/B2 code, batch sizes, polling, health checks;
- environment variables, Docker files, the frontend, `docs/perf/`, `deployprocess.pdf`, the runbooks.

## C. SQL removed or combined (processing transaction, in order)

| # | Before (25 statements) | After (22) |
|---:|---|---|
| 1–3 | `BEGIN`; `SET LOCAL ROLE documind_app`; `SELECT set_config(...)` | unchanged |
| 4 | `SELECT id … FOR UPDATE` (job lock) | unchanged |
| 5 | `UPDATE documents SET status='processing', updated_at=now() WHERE id=$1 AND deleted_at IS NULL` | **combined:** the same UPDATE text + `RETURNING *` |
| 6 | `SELECT * FROM documents WHERE id=$1 AND deleted_at IS NULL` (`findById`) | **removed** (its row now comes from #5) |
| 7–8 | DELETE chunks; INSERT chunks | unchanged |
| 9 | `UPDATE document_processing_jobs SET … stage=COALESCE('embedding', stage) …` | **removed** |
| 10 | `UPDATE document_processing_jobs SET … stage=COALESCE('indexing', stage) …` | **removed** |
| 11–15 | mark chunks embedded; document `ready`; job `completed`; audit INSERT; `COMMIT` | unchanged |

The lookup transaction (5 statements) and the claim transaction (5) are unchanged.

**Measured mix per successful job**

| Operation | Before | After |
|---|---:|---:|
| begin | 3 | 3 |
| set | 3 | 3 |
| select | 6 | **5** |
| update | 7 | **5** |
| insert | 2 | 2 |
| delete | 1 | 1 |
| commit | 3 | 3 |
| **Total** | **25** | **22** |

**Deviation from the target table (updates "7 → 4"):** that target assumed the audit's suggested `SELECT … FOR NO KEY UPDATE`. That form would drop the document UPDATE and keep the SELECT.

I kept the UPDATE and dropped the SELECT instead, for three reasons:
1. It is literally the same statement, so the lock, the row write, the RLS checks and the predicate are identical by construction.
2. The returned row values stay identical too: `status='processing'` and the new `updated_at`, exactly as the old SELECT saw them inside the transaction.
3. The `SELECT … FOR NO KEY UPDATE` form would take the same lock but return the *pre-update* status and `updated_at`, and skip the write.

The round-trip saving is the same (3). Updates therefore went 7 → **5**, and selects 6 → 5.

## D. Locking semantics are equivalent
1. **Same statement.** `markProcessing` executes the exact former UPDATE text, adding only `RETURNING *`. `RETURNING` adds no lock and does not change which rows are matched.
2. **Lock mode.** `documents` has one unique index (`documents_pkey (id)`), and the UPDATE does not modify `id`. So PostgreSQL takes **FOR NO KEY UPDATE** on the row, before and after, held until COMMIT or ROLLBACK.
3. **Measured mid-run** by the `[semantics]` lock test, which pauses a real job inside the Qdrant upsert and probes from another tenant transaction with `NOWAIT`. **Identical results before and after the change:**

   | Probe | Result |
   |---|---|
   | documents `FOR KEY SHARE` (what FK inserts take) | allowed |
   | documents `FOR SHARE` | blocked (`55P03`) |
   | documents `FOR NO KEY UPDATE` | blocked |
   | documents `FOR UPDATE` | blocked |
   | job row `FOR KEY SHARE` | blocked (the job's `FOR UPDATE` is unchanged) |

4. **Same RLS path.** `documents` has a single `FOR ALL` policy (USING = WITH CHECK = tenant match), so the UPDATE's visibility equals the SELECT's. The statement still runs inside the same `withTenantTransaction`, as `documind_app`, under transaction-local tenant context.
5. **Same "missing" handling.** `findById` and the UPDATE share the predicate `id = $1 AND deleted_at IS NULL`.
   - Under READ COMMITTED, with the row locked by #5, no other transaction can change it before the old SELECT would have run. So "UPDATE matched 0 rows" ⇔ "SELECT found nothing".
   - Unknown, soft-deleted or other-tenant documents → `null` → the same `Document … not found or has been deleted.` error, classified permanent, before any download or provider call.
   - Tests: the soft-deleted processing test, plus the `[repo]` soft-delete and tenant-B tests.
6. **Same returned row.** A `[repo]` test runs the old UPDATE + `findById` pair and the merged statement in rolled-back transactions. Every column is identical; `updated_at` is skipped because each transaction has its own `now()`.

## E. The removed stage updates were unobservable
- **Inside the transaction:** both UPDATEs ran inside the processing transaction, which commits once, at the end, with `stage='completed'` in the same transaction. After them, nothing in that transaction reads `stage`; the code was checked line by line.
- **Other sessions:** under READ COMMITTED they can never see uncommitted values. Measured: mid-run, after the point where both old UPDATEs had already executed, a tenant transaction saw `status='processing', stage='text_extraction'` (the claim's committed values). The document showed `uploaded`, with 0 chunks. **The result is identical before and after the change.**
- **On failure:** ROLLBACK discards them. The retry and failure paths never set `stage`. The tests show the persisted `stage` stays `text_extraction` after embedding, Qdrant delete/upsert, B2 and extraction failures, before and after.
- **No hidden side effects:**
  - no triggers or rules on `documents` or `document_processing_jobs`;
  - the two SECURITY DEFINER functions run in other sessions and see committed rows only;
  - the job row was already locked `FOR UPDATE` by `lockForProcessing` (a stronger lock than the UPDATE's), so no lock was lost;
  - `updated_at = now()` is the transaction timestamp, rewritten to the same value by the final `completed` UPDATE;
  - `locked_at`, `error_log` and `finished_at` were untouched by these UPDATEs (`status` was NULL in them).
- **Readers of `stage`:**
  - `document.service.js:196,244` (API responses) and the frontend's "Current step" label read committed rows only.
  - The frontend's labels for `embedding` / `indexing` could never appear before this change, and still cannot.
  - `audit_fixes.test.js` calls `updateJobStatus(... { stage: 'embedding' })` directly; that repository function is unchanged.

## F. PostgreSQL statement counts (measured by the Step 1 instrumentation)

| Job outcome | Before | After |
|---|---:|---:|
| completed | 25 (`update` 7, `select` 6) | **22** (`update` 5, `select` 5) |
| retried after a B2 error | 22 | **21** |
| duplicate delivery | 5 | 5 |
| `stageStatusUpdatesMs` | present | **absent** (stage no longer exists) |

## G. Processing timings — before vs after
- **Setup:** real processor, `bench-handbook.pdf` (20 chunks), `documind_test`, local MinIO and Qdrant (a throwaway collection), fake Cloudflare.
- **Same machine, same harness**, run before and after the change.
- **Medians exclude the first job** (one-time warm-up), which is reported separately.
- **"Simulated WAN"** = an in-process TCP delay proxy adding 145 ms each way between the worker code and the test Postgres (≈ 0.29 s round trip, like production). It is a simulation (no TLS, no jitter).

**Simulated WAN round trip (6 jobs each)**

| Metric (median of 5) | Before | After | Change |
|---|---:|---:|---:|
| `durationMs` | 7,888.76 | **6,923.25** | **−965.51 (−12.2 %)** |
| `processingTransactionMs` | 4,758.21 | **3,803.17** | −955.04 (−20.1 %) |
| `postgresTimeMs` | 7,801.52 | 6,858.36 | −943.16 |
| `prepareMs` | 937.06 | 624.95 | −312.11 (one round trip) |
| `stageStatusUpdatesMs` | 618.42 | — (removed) | −618.42 (two round trips) |
| range of `durationMs` | 7,837.56–7,964.87 | 6,907.22–6,925.50 | no overlap |
| first job (warm-up) | 9,394.41 | 8,937.72 | — |

**Local Postgres, no added delay (11 jobs each)**

| Metric (median of 10) | Before | After |
|---|---:|---:|
| `durationMs` | 75.05 | 71.45 |
| `processingTransactionMs` | 64.24 | 60.12 |
| `postgresTimeMs` | 42.69 | 34.21 |
| `prepareMs` | 4.11 | 2.39 |
| `stageStatusUpdatesMs` | 3.60 | — |

The difference here (~4 ms) is within noise: two "after" jobs took 171–177 ms on a loaded host.

**Memory (sampled peaks, medians):** no-delay RSS 158.6 → 157.4 MB, heapUsed 65.3 → 65.1 MB; simulated RSS 95.9 → 94.6 MB. **No measurable change, as expected.**

**Production:** not deployed, so **not measured**. The expected saving is about 3 × 0.29 s ≈ **0.87 s per job** (estimate). The simulation measured 0.97 s, but simulation ≠ production.

## H. Regression tests and results
All runs used `documind_test` through the isolated test-environment wrapper (fake Cloudflare, Redis db 15, test queues, test bucket and collection).

| Run | Result |
|---|---|
| New `worker_p12_semantics.test.js` — 10 `[semantics]` tests **on the unchanged code first** | 10 / 10 passed (baseline behaviour) |
| The same file after the change (10 `[semantics]` + 3 `[repo]`) | 13 / 13 passed |
| Targeted: `tests/processing`, `tests/observability`, `tests/runtime_role`, `security/isolation`, `tests/queue` | **183 passed, 0 failed** (23 skipped, as before) |
| Offline RAG regression (upload → worker → Qdrant → SSE → citations → isolation → deletion) | **21 / 21** (same as before) |
| Full backend suite, 4 runs | **not clean** — see below |
| Every suite that failed in any full run, re-run (5 suites, then 3 suites) | 41 / 41 and 28 / 28 passed |

**Full-suite detail (reported, not hidden):**
- **The four runs:**
  - 1 failure (1,080 passed);
  - 1 failure (1,080 passed);
  - 3 failures, with the new file excluded;
  - 3 failures (1,078 passed).
- **Every failure** was `Exceeded timeout of 5000 ms`, with **zero assertion failures**. The failing tests differed between runs: the rate limiter, `worker_perf`, metrics/HTTP, instrumentation, invitations.
- **The host was under memory pressure:** 358 MB free of 7.9 GB, with OneDrive sync busy on the repo folder. Suite time rose from 340 s to 445 s across the runs.
- **Several of the timed-out suites don't load any changed code** (the rate limiter, invitations).
- The Step 1 full run, on the same machine earlier, passed 1,068 / 0.
- **A clean full run is still outstanding.** I recommend repeating it with more free memory (and OneDrive sync paused) before committing.

**Requirement coverage**

| # | Requirement | Covered by |
|---:|---|---|
| 1, 2 | final job / document state | `[semantics]` final-state test (job, document, chunks, `embedding_version`, audit metadata); `pipeline.test.js` |
| 3 | intermediate removal safe | `[semantics]` mid-run visibility test (identical before and after) |
| 4 | lock strength | `[semantics]` NOWAIT lock matrix (identical before and after) |
| 5 | missing document | `[semantics]` soft-deleted document; `[repo]` soft-delete; mocked-null tests |
| 6 | concurrency | `worker_perf` two concurrent jobs; `pipeline` two workers claiming one job |
| 7 | duplicate delivery | `worker_perf`, `pipeline` |
| 8 | retry / rollback | `[semantics]` transient cases (nothing persisted, `stage` unchanged) |
| 9 | failed extraction | corrupt PDF (retry), empty PDF (permanent, `worker_perf`) |
| 10 | failed embedding | `[semantics]` embedding failure |
| 11 | failed Qdrant | `[semantics]` delete failure and upsert failure |
| 12 | tenant A vs B | `[semantics]` tenant-B message for a tenant-A job; `[repo]` tenant B cannot see or modify |
| 13 | RLS intact | FORCE on 8 tables; `runtime_role/*`; `security/isolation` |
| 14 | existing behaviour | targeted suites, RAG 21/21, full-suite assertions (0 assertion failures) |

## I. RLS and tenant-isolation verification
- **Unchanged:** RLS and FORCE (asserted: 8 FORCE tables), policies, roles, grants and `withTenantTransaction` (`SET LOCAL ROLE documind_app`, transaction-local `set_config`). The merged statement runs in the same tenant transaction as before.
- **The new repository function obeys RLS.** Under tenant B, `markProcessing` on tenant A's document returns `null`, and the raw UPDATE matches 0 rows. Tenant A's document is unchanged.
- **The worker's tenant checks are unchanged:** a job is looked up under the message's organisation, and a mismatch is dead-lettered with nothing claimed (test).
- **No new statement runs outside a tenant transaction,** and no owner or BYPASSRLS connection is used by application code. Tests use the owner connection only for fixture setup in `documind_test`, as the existing suites do.

## J. Limitations and unresolved risks
1. **A clean full-suite run has not been achieved,** because of host memory pressure (H). There are no assertion failures, and all affected suites pass when re-run.
   - **Resolved (2026-12-07/08):** clean full runs were achieved with more free memory: 1,081 passed / 0 failed / 31 skipped (P1-2 verification), then 1,086 / 0 / 31 with the connection-loss fix (§L).
2. **The production saving is an estimate.** The measured 0.97 s comes from a local latency simulation.
3. **Update count is 5, not the target 4** (C): a deliberate choice of the strictly equivalent statement.
4. **The frontend's `embedding` / `indexing` labels remain unreachable,** as they already were. Showing real progress would be a behaviour change (committed intermediate states) and is out of scope.
5. **Benchmark artefacts** (harness, results) live only in the session scratchpad (`…\scratchpad\p12\`), not in the repo.
6. **Leftover local image tag** from Step 1: `documind-worker:step1-instrumentation-check`.
7. **Neither Step 1 nor Step 2 is committed or deployed.** The production worker (started 2026-12-05 19:22 UTC, 0 restarts) still runs the old code.
   - **Update (2026-12-08):** this is still true. The worker has since restarted twice on its own (host suspend/resume crashes; see `WORKER-RESTART-INCIDENT-REPORT.md`). It runs the same old image: `RestartCount` 2, started 2026-12-07 04:13 UTC.

## K. Recommended next optimisation
Following the audit's sequence (§11), next is **P1-5: batched Qdrant upserts.** It removes the latent failure for large documents: a single request body above Qdrant's default 32 MB limit, at an estimated ~2,000+ chunks. It is low risk and adds no statements, and it can be tested with mocked large uploads.

After that, **P1-1** (BEGIN + SET ROLE + set_config in one round trip) is the next-largest latency saving: about −1.7 s per job (estimate), plus 2 fewer statements per API request. It needs the security tests described in the audit first.

Awaiting your explicit approval before implementing any further optimisation.

---

## L. Addendum (2026-12-08): PostgreSQL connection-loss crash fix (separate from P1-2)
This change is **not part of P1-2**. It came out of the worker restart investigation (`WORKER-RESTART-INCIDENT-REPORT.md`, §18 has the full detail). It is recorded here because it shares the uncommitted working tree with P1-2 and its test results supersede §H's full-suite status.

- **Root cause:** an unhandled PostgreSQL pool connection error while a connection was in use. `pg-pool` detaches its error listener during checkout and the application attached none, so a connection that died mid-use (after a host suspend/resume) crashed Node. This happened twice in production on 2026-12-06/07; Docker restarted the worker both times.
- **Fix:** `backend/src/db/index.js` only.
  - A permanent `client.on('error', …)` handler is attached in the existing `pool.on('connect', …)`, active only while the client is checked out (tracked via `acquire`/`release`).
  - The pending or next query rejects, and the callers' existing rollback, catch and retry paths handle it. `release()` evicts the broken client.
- **Duplicate error suppression:** the FATAL `terminating connection …` message and the socket's `Connection terminated unexpectedly` are reported once per client.
  - It logs `PostgreSQL connection lost while in use` and increments the existing `db_query_errors_total{operation="connection"}` once.
  - Idle-client errors stay with the existing `pool.on('error')` handler, also once.
- **Regression tests:** `backend/tests/processing/pg_connection_loss.test.js`, 5 tests using `pg_terminate_backend` on `documind_test`:
  - raw checkout;
  - idle client;
  - `withTenantTransaction`;
  - outbox relay;
  - worker mid-job (→ `retrying`, document `uploaded`, 0 chunks).
- **Negative control:** with only the handler line removed, **4 of 5 tests fail** with `Unhandled error … Connection terminated unexpectedly`, the original production crash. The idle test passes either way, as expected. The file was restored with an identical SHA-256.
- **Full backend suite** (one run, unchanged Jest configuration): **1,086 passed, 0 failed, 31 skipped** (51 suites passed, 3 skipped); 407.2 s; no timeouts; `git diff --check` clean.
- **P1-2 is unaffected.** That run had 0 failures, and the skipped count was unchanged at 31, so the P1-2 suites (`worker_perf`, `worker_p12_semantics`) ran and passed. The run log has no per-suite lines, so this is inferred from the totals. Statement counts (22 per successful job) are unchanged, because the fix adds no SQL.
- **Production is unchanged** and still runs the old code (image `documind-worker:render`, built 2026-12-05). Nothing is committed, pushed, built, deployed or restarted.
