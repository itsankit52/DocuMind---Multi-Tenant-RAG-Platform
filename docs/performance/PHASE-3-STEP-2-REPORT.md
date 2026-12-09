# DocuMind — Phase 3, Step 3.2: PostgreSQL bounded waits (H3, H4)

- **Date:** 2026-12-09
- **Scope (approved):** H3 (pool and statement bounds) and H4 (delete/rename while a document is processing), option A.
- **Status:** implemented, measured locally and regression-tested: full backend suite **64/64 files, 1,230 passed, 0 failed, 31 skipped** (run after Steps 3.2 + 3.3, see §5).
- **Not done:** nothing committed, pushed, deployed or migrated. No production database, Render or Neon change. No schema change.

All measurements are **local** (laptop, Docker PostgreSQL 16, `documind_test`). None is a production measurement.

---

## 1. Problems (from the Step 3.1 audit)

| # | Problem | Evidence |
|---|---|---|
| H3 | The pool had only `connectionString` and `max`: a request waited **forever** when all connections were busy; no `statement_timeout`, `lock_timeout` or idle-in-transaction limit; no TCP keep-alive. | `src/db/index.js` (before); production worker: 199 of 2,312 SELECTs over 1 s |
| H4 | While the worker processes a document it holds the document row lock for the whole job; an API delete or rename waited for the job to finish with **no limit**, holding an API pool connection. | `processor.js` `markProcessing`; production job of 1,095 chunks took 36.2 s |

The worker's long job transaction is deliberate (the row lock is the liveness signal for stale-job recovery) and is unchanged.

---

## 2. Changes

| File | Change |
|---|---|
| `backend/src/config/env.js` | New optional settings (milliseconds, validated integers, `0` = off): `DB_POOL_CONNECTION_TIMEOUT_MS` (10000), `DB_API_STATEMENT_TIMEOUT_MS` (15000), `DB_API_LOCK_TIMEOUT_MS` (5000), `DB_API_IDLE_TX_TIMEOUT_MS` (60000). |
| `backend/src/db/index.js` | `poolOptionsFor()`: `connectionTimeoutMillis`, `keepAlive` (initial delay 30 s), `application_name` = `documind-api` / `documind-worker`. |
| `backend/src/db/transaction.js` | `transactionLimitStatements()`: `SET LOCAL statement_timeout / lock_timeout / idle_in_transaction_session_timeout` for API tenant transactions, sent **inside the existing single preamble round trip** (also on the parameterised fallback path). The worker process role gets none. Only non-negative safe integers are ever spliced into SQL. |
| `backend/src/utils/AppError.js` | `AppError.fromDatabaseLimit()`: `55P03` → 409 "The resource is busy. Please retry."; `57014` → 503 "The request took too long. Please retry."; pool wait expired → 503 "The service is busy. Please retry shortly." The SQLSTATE stays server-side. Also used by `AppError.from`. |
| `backend/src/middleware/error-handler.js` | Raw (non-operational) errors of those three kinds are mapped as above instead of the generic 500. Everything else unchanged. |
| `backend/src/middleware/auth.js` | A database-limit error during the user lookup returns the 503/409 instead of **401 "please log in again"** (otherwise pool exhaustion would have logged users out). Other errors keep the existing 401. |
| `backend/src/documents/document.service.js` | Delete and rename: a lock timeout returns **409 "This document is being processed. Try again when it has finished."** (option A). The transaction is rolled back; nothing changes. |
| `backend/tests/security/db_limits_p32.test.js` | New: 22 tests (§5). |
| `backend/tests/security/tenant_preamble.test.js` | Two assertions updated to pin the new exact preamble (the limits now sit between `SET LOCAL ROLE` and the tenant setting). Not loosened. |

Footprint (source): 6 files, +86 / −8 lines. Largest touched file: `document.service.js`, 459 lines.

### Not changed (by scope)

- The worker's job transaction, statement count (11 per job) and pool idle timeout (P2-3 stays deferred).
- Transactions that do not use `withTenantTransaction` (refresh tokens, Google sign-in, organization admin paths — the latter already set a 5 s `lock_timeout`).
- Indexes, migrations, L1–L9 from the audit.

---

## 3. Behaviour changes (user-visible)

| Situation | Before | After |
|---|---|---|
| Delete or rename a document while the worker processes it | Waits until the job ends (any length), then succeeds | **409 after ≈ 5 s**, document unchanged; the user retries after processing |
| All pooled connections busy | Request waits forever | **503 after 10 s** |
| A single API statement runs longer than 15 s | Runs to completion | Cancelled, **503** |
| API transaction left idle > 60 s (a bug) | Holds locks indefinitely | Server ends the session |

No API contract, success response, RBAC rule or RLS behaviour changed.

---

## 4. Security

- RLS, FORCE RLS, `SET LOCAL ROLE documind_app` and the transaction-local tenant setting are unchanged; the limits are added after the role and before the tenant setting in the same transaction.
- All three limits are `SET LOCAL`: they end at COMMIT or ROLLBACK. Tests check the **same pooled connection** (same backend PID) is back to the server defaults afterwards.
- Only integers from the validated configuration are spliced into SQL; strings, negatives, fractions, NaN and undefined are skipped (tested).
- Error responses never include driver text or SQLSTATEs (tested).
- Neon: `SET LOCAL` works with direct and pooled (transaction-mode) connections; `keepAlive`, `connectionTimeoutMillis` are client-side; `application_name` is a standard startup parameter.

---

## 5. Tests

### New: `tests/security/db_limits_p32.test.js` — 22/22 passed

- Pool options (bounded wait, keep-alive, application name per process); default values.
- Worker gets no limits; `0` switches a limit off; 5 malicious/invalid values never reach SQL.
- Limits travel in the single preamble round trip (3 calls: preamble, query, COMMIT).
- Inside an API transaction: `15s` / `5s` / `1min`, role `documind_app`, tenant set.
- After COMMIT and after ROLLBACK: same connection back to `0` / `0` / `0`.
- Fallback (non-canonical tenant) path applies the same limits.
- Worker process role: no limits.
- RLS still isolates tenant A from tenant B.
- `statement_timeout` → `57014` → 503.
- Pool exhausted → authenticated `GET /api/documents` returns 503 in < 3 s (not a hang, not a 401); 200 afterwards.
- Delete during processing → 409 with the document message after 4.5–9 s (default 5 s timeout); not deleted; no audit row; succeeds after the lock is released.
- Rename during processing → 409; filename unchanged; succeeds afterwards.
- Reads of the locked document are not blocked.
- Error handler mapping; other errors unchanged.

### Full backend suite (one file at a time, memory check before each)

| Run | Files | Passed | Failed | Skipped |
|---|---|---|---|---|
| First 51 files (incl. `db_limits_p32`, documents, worker suites, `error_responses`, `hardening_documents`) | 51 | 973 | 0 | 31 (credential-gated, as in Phase 2) |
| Remaining 12 files | stopped before `security/invitations_preview_post.test.js` at 0.78 GB free | — | — | — |
| **Complete re-run after Steps 3.2 + 3.3** | **64 / 64** | **1,230** | **0** | 31 (same credential-gated tests) |

The complete re-run includes `tenant_preamble` (31/31, with the two updated assertions), `isolation` (29/29), `redis_isolation`, `chat_stream` and all invitation/organization suites.

---

## 6. Measurements (local)

Method: `scratchpad/p3/measure-p32.js` against the unchanged baseline worktree (`f696821`) and the working tree, same database and conditions. The "worker" is simulated by a second connection holding the document row lock for 8 s.

| Measurement | Before (`f696821`) | After (Step 3.2) |
|---|---|---|
| Delete during processing (lock held 8 s), 3 runs | 200 after **8,064 / 8,038 / 8,052 ms** (waits for the lock) | 409 after **5,035 / 5,018 / 5,013 ms**; document not deleted |
| One authenticated request with all 20 connections busy | **No response within 20 s** (client cap; unbounded) | **503 after 10,018 ms** |

Overhead of the limits on every API tenant transaction — A/B in one process, alternating blocks, 2,000 transactions per arm, two runs:

| | Median | p95 |
|---|---|---|
| Limits on | 1.798 / 1.760 ms | 3.316 / 2.712 ms |
| Limits off | 1.751 / 1.734 ms | 3.033 / 2.987 ms |

**Difference: +0.03–0.05 ms median; p95 within noise.** No extra round trip (verified by the call-count test). An earlier single-run comparison suggested +0.7 ms; the A/B run shows that was noise.

---

## 7. Rollback

Set any of the new settings to `0` to switch that bound off (no code change); or revert the six source files. No data or schema to roll back.

## 8. Remaining for Step 3.2

1. ~~Run the 12 pending backend test files~~ — done (complete re-run, 64/64).
2. Commit with Phase 2 (requires approval).
