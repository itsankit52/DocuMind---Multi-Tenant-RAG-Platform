# Phase 2 Performance Optimization — Completion Report

**Status:** Implementation complete; verification partially complete (benchmark and Docker builds pending).
**Date:** 2026-12-09
**Base commit:** `f696821` (`main`, 5 commits ahead of `origin/main` `a442014`, not pushed)
**Phase 2 changes in this report:** uncommitted working-tree changes on top of `f696821`
**Deployment:** none. Nothing committed, pushed or deployed for P1-1, P1-3, P1-4, P2-1, P2-2.

> All measurements in this report are **local or simulated**. None is a proven production improvement.
> Production gains depend on real network latency between the worker and the database, which has not been measured.

---

## 1. Summary

Phase 2 reduces the number of database round trips made by the document-processing worker for each
document, and overlaps or trims work that does not need to be sequential. Round trips dominate job time
when the worker and the database are on different networks (Render worker → managed PostgreSQL / Neon).

| Metric | Audit baseline | After Phase 2 |
|---|---|---|
| PostgreSQL statements per successfully processed document | 25 | **11** (−56 %) |
| Median job time, small document, simulated 145 ms one-way PG delay | 6,918 ms (22 statements, `f696821`) | **3,464 ms** (−50 %) |

No API contract, business rule, security boundary or user-facing behaviour was changed.

---

## 2. Optimizations

### Committed (local `main`, not pushed)

| ID | Commit | Change | Statements |
|---|---|---|---|
| Step 1 | `9426fb6` | Per-job performance instrumentation (stage timings, statement counts by operation, AsyncLocalStorage) | — |
| P1-2 | `ba3a199` | Dropped writes nothing reads from the processing transaction | 25 → 22 |
| P1-5 | `f696821` | Qdrant vector upserts in bounded batches (memory and request-size bound for large documents) | — |

### Uncommitted (this report)

| ID | Change | Files | Statements |
|---|---|---|---|
| P1-1 | Tenant transaction preamble (`BEGIN; SET LOCAL ROLE documind_app; set_config(...)`) sent as **one** round trip. Only used when the tenant id is a canonical UUID and the setting name matches a strict pattern; values are escaped with `client.escapeLiteral`. Otherwise the original three parameterised statements are used. | `src/db/transaction.js` | 22 → 16 |
| P1-3 | Job lookup and job claim merged into one transaction (`lookupClaim` stage). A failure after the claim started is rethrown instead of falling into the lookup-retry path. | `src/workers/processor.js` | 16 → 14 |
| P1-4 | Final writes merged into one statement (data-modifying CTEs): document → `ready`, chunks → embedded, job → `completed`, audit-log insert. If the document was deleted meanwhile (`ready_count = 0`) the transaction throws and nothing is written. | `src/repositories/job.repository.js`, `src/workers/processor.js` | 14 → 11 |
| P2-1 | When a document has no previous chunks, the Qdrant old-vector delete runs concurrently with embedding instead of after it. If embedding fails, the worker waits for the delete before rethrowing; delete failures are recorded with `failStage`. | `src/workers/processor.js`, `src/observability/job-perf.js` | (overlap) |
| P2-2 | Chunk insert `RETURNING` no longer sends the full chunk text back; the worker re-attaches the content it already holds. | `src/repositories/chunk.repository.js` | (less data) |

Diff footprint (tracked files): 7 files, +191 / −71. `processor.js` is 494 lines (under the 500-line limit).

### Deferred

| ID | Reason |
|---|---|
| P2-3 | Neon scale-to-zero / cold-start check — to be done after the Neon cutover. |
| `updateJobStatus` `RETURNING *` | Failure path only; low value. |

### Observations (pre-existing, not changed; need separate approval)

- The PostgreSQL pool has no `connectionTimeoutMillis`.
- A failed `ROLLBACK` on a lost connection can mask the original error.
- The API's user and membership lookups could be folded into one query (API-side candidate).

---

## 3. Security and correctness guarantees

Unchanged:

- Row-level security with `FORCE` on all 8 tenant tables.
- Every tenant transaction runs as `documind_app` (no BYPASSRLS, no owner role).
- The tenant setting is transaction-local (`set_config(..., true)`) and does not survive `COMMIT` or `ROLLBACK`.
- Row locking and claim semantics.
- The audit log still receives `DOCUMENT_PROCESSING_COMPLETED` for every processed document.
- Database permissions: none loosened. Migration files untouched.

New tests that pin these guarantees: 61, all passing (section 4).

---

## 4. Verification results

All tests ran against the local `documind_test` database (127.0.0.1:5433), Redis db 15 and test queues /
bucket / collection only. Tests ran one file at a time with an available-memory check before each file
(stop threshold 0.8 GB), because the machine had about 1 GB of free RAM.

| Check | Result |
|---|---|
| New Phase 2 tests | **61/61 passed** |
| Worker suites (17 files) | **210/210 passed** |
| Runtime-role tests (temporary local role passwords, reset to NULL afterwards) | **26/27 passed** — 1 outdated test, see 4.2 |
| Full backend suite (62 files) | **1,194 passed, 0 failed, 31 skipped** |
| Offline RAG regression | **21/21 passed** |
| Frontend tests (Vitest 5.0.1, 19 files) | **192/192 passed** |
| Frontend build (Vite) | **Succeeded** — 304 modules, no warnings; output to a scratch directory, `frontend/dist` not overwritten |
| Reduced benchmark | **Not run** — insufficient memory |
| Docker image builds | **Not run** — insufficient memory |

### 4.1 New tests

| Change | File | Tests |
|---|---|---|
| P1-1 | `backend/tests/security/tenant_preamble.test.js` | 31/31 |
| P1-3 | `backend/tests/processing/worker_p13_lookup_claim.test.js` | 12/12 |
| P1-4 | `backend/tests/processing/worker_p14_finalize.test.js` | 6/6 |
| P2-1 | `backend/tests/processing/worker_p21_parallel_delete.test.js` | 8/8 |
| P2-2 | `backend/tests/processing/chunk_insert_p22.test.js` | 4/4 |

P1-1 coverage includes: one round trip; role is `documind_app` without BYPASSRLS; RLS isolation between
tenants; WITH CHECK rejection (42501); no tenant setting leak after `COMMIT` or `ROLLBACK` on the same
backend connection; preamble failure rolls back; malicious tenant ids fall back to the parameterised path
(22P02); uppercase UUIDs; `FORCE` RLS on 8 tables.

Updated existing tests: `tests/observability/job_perf.test.js` and `tests/processing/worker_perf.test.js`
(statement counts and stage names now 11 per success, 3 per duplicate, 11 per retry).

### 4.2 Runtime-role failure (pre-existing, not caused by Phase 2)

- **Failing test:** `tests/runtime_role/api_role.test.js` test 6, "inside tenant A, organization B is invisible and immutable".
- **Error:** `permission denied for table audit_logs` (42501).
- **Cause:** the test (last changed in `c789b89`, 2026-12-04) expects `DELETE FROM audit_logs` for another
  tenant to affect 0 rows. Migration `016_narrow_router_policies.sql` (`a442014`, 2026-12-06) deliberately
  revokes `UPDATE, DELETE ON audit_logs FROM documind_app` to make the audit log append-only. PostgreSQL checks
  table privileges before RLS, so the statement is now rejected outright.
- **Not a Phase 2 regression:** the same error occurs with the original three-statement preamble.
- **Current behaviour already asserted:** `tests/security/hardening_documents.test.js` (lines 246–248) checks
  that `documind_app` has no UPDATE/DELETE and does have INSERT on `audit_logs`; it passes.
- **Verdict:** the test expectation is outdated; the implementation is correct and stricter.
- **Recommended fix (not applied, needs approval):** remove the audit-log `DELETE` from the combined
  transaction in test 6 and add a separate assertion that the `DELETE` is rejected with 42501.
- Migration permissions were not modified.

### 4.3 Skipped tests (31)

| File | Skipped | Reason |
|---|---|---|
| `ai/cloudflare_live.test.js` | 8 | Needs live Cloudflare AI credentials. Not run in this verification. |
| `runtime_role/api_role.test.js` | 8 | Needs login-role passwords; covered by the separate runtime-role run (4.2). |
| `runtime_role/runtime_role.test.js` | 7 | Same. |
| `runtime_role/worker_role.test.js` | 8 | Same. |

### 4.4 Offline RAG regression (21/21)

Offline mode uses the local AI stand-in (no live Cloudflare calls); it tests the pipeline, not answer quality.

- PDF and DOCX documents reach `ready`.
- 5 questions answered, each with citations only from tenant A, and streaming events in order
  `start → token → citation → done`.
- Chat history stored (5 questions + 5 answers).
- Tenant B gets no citations or tenant-A facts, and gets HTTP 403 opening a tenant-A document.
- Deleting documents removes their vectors (0 remaining).

The first attempt returned HTTP 429 at login because the backend suite had left login rate-limit keys in
test Redis db 15. The keys were left to expire on their own (not cleared) and the rerun passed.

---

## 5. Performance measurements (local / simulated only)

Environment: Windows 11 laptop, 7.7 GB RAM, Docker Desktop (PostgreSQL 16, Qdrant, Redis local).
Simulated WAN: in-process TCP delay proxy adding a one-way delay in each direction.

### 5.1 Effect of Phase 2 (small document, PG one-way delay 145 ms)

| Version | Statements / job | Median job time |
|---|---|---|
| Baseline `f696821` | 22 | 6,918 ms |
| + P1-1 | 16 | 5,035 ms |
| + P1-1 … P1-4 | 11 | 3,464 ms |

The saving tracks the statement count (about 2 × 145 ms per removed round trip). With no added delay the
difference is within noise.

### 5.2 Partial baseline matrix (before the run was stopped for low memory)

Baseline (`f696821`) only; no optimized counterpart was measured, so these are **not** a comparison.

| Size | Local median | Peak RSS (sampled) | Simulated (PG 145 / Qdrant 150 / AI 180 ms) |
|---|---|---|---|
| Small | 61.97 ms | 147.8 MB | 7,890 ms |
| Medium | 171.57 ms | 207.1 MB | 8,460 ms |
| Large | 616 ms | 274 MB (maxRSS 308 MB) | not measured |

### 5.3 Not yet run

The approved reduced benchmark (small 5 + 5, medium 3 + 3, large 2 + 2 runs; API latency on three
endpoints; serial; identical conditions) has not been run. It needs about 2 GB of free RAM so that memory
pressure does not distort timing and so baseline and optimized runs share the same conditions.

---

## 6. Docker images

Not built. Plan once memory allows: build API and worker images with new unique local tags
(`documind-api:phase2-local-<id>`, `documind-worker:phase2-local-<id>`), without overwriting `:render`,
`:render-pgfix-16bbbe9` or `:render-prev-*`, and without starting or replacing any container.

---

## 7. Operational notes from verification

- An orphaned baseline benchmark process (from the matrix run stopped for low memory) held an open
  transaction on `documind_test` and blocked the first P1-1 test run (31 setup timeouts, not test failures).
  The process was stopped with approval; the test database rolled back and the rerun passed 31/31.
- The production worker container stayed `running` / `healthy` with 0 restarts throughout.
- No `.env` file, migration, database role (beyond temporary local test passwords, reset to NULL),
  production database, Neon resource or Render service was touched.

---

## 8. Remaining work before release

1. Run the reduced benchmark (needs about 2 GB free RAM).
2. Build the API and worker Docker images with unique local tags.
3. Decide on the outdated `api_role` test 6 fix (4.2).
4. Optionally run `ai/cloudflare_live.test.js` with live credentials.
5. Review and commit the Phase 2 changes (not done; requires explicit approval).
6. Push and deploy through the normal release gate (requires separate explicit approval).
7. After the Neon cutover: P2-3 and a production latency measurement to confirm the real-world gain.
8. Remove the temporary `wt-before` baseline worktree (junction first, never the real `backend/node_modules`).
