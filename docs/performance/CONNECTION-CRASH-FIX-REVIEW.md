# PostgreSQL Connection-Crash Fix — Pre-Deployment Review

- **Date:** 2026-12-08 (UTC)
- **Type:** read-only review. No code, test, configuration or infrastructure was changed, and nothing was deployed or restarted.
- **Evidence:**
  - `git` (status, diff, show);
  - `node_modules` source (`pg` 8.23.0, `pg-pool` 3.14.0);
  - `docker inspect`, `docker images`, and read-only `docker exec` (checksums and `grep` of files in the running container);
  - existing test logs in the session scratchpad.
- **Labels:** **[F]** verified fact, **[S]** strongly supported, **[H]** hypothesis, **[U]** unknown.

---

## 1. Executive summary

**Root cause [F]**
- `pg-pool` removes its idle `'error'` listener from a client while the client is checked out (`node_modules/pg-pool/index.js:344`) and re-adds it only on release (`:385`).
- DocuMind attached no listener of its own. A connection dying while checked out therefore emitted `'error'` with no listener, and Node terminated the worker.
- This happened 3 times in production (2026-12-06 20:59, 2026-12-07 04:12 and 2026-12-07 05:39 UTC), each time right after the host PC suspended or resumed. Docker's `unless-stopped` policy restarted the worker each time.

**Proposed fix [F]** (`backend/src/db/index.js`, about 20 lines)
- A permanent `client.on('error')` listener is attached to every pooled client in the existing `pool.on('connect')` hook.
- It acts only while the client is checked out (flag set and cleared by `pool.on('acquire' / 'release')`) and reports once per client.
- It logs `PostgreSQL connection lost while in use` and increments `db_query_errors_total{operation="connection"}`.

**Review outcome: READY WITH CONDITIONS.**
- The implementation is correct for the `pg` / `pg-pool` versions running in production.
- It doesn't suppress errors callers need, and it is well covered by real-connection tests on the development tree.
- **However, the exact code that should be deployed has not yet been built or tested** (§6, §8):
  - Production runs commit `a442014`, and the local fix shares `db/index.js` with uncommitted Step 1 instrumentation.
  - The dedicated test file depends on the P1-2 function `markProcessing`.

## 2. Repository state [F]
- **Branch:** `perf/low-risk-optimizations`.
- **HEAD:** `50aa64961db50779f425354191a8c25b78eb1241` (`50aa649`). It is **not on any remote**. `a442014` is on `origin/main`.
- **Modified (uncommitted):**
  - `backend/src/db/index.js`
  - `backend/src/repositories/document.repository.js`
  - `backend/src/vector/qdrant.service.js`
  - `backend/src/workers/processor.js`
  - `backend/tests/observability/instrumentation.test.js`
  - `backend/tests/processing/worker_db_architecture.test.js`
- **Untracked:**
  - `backend/src/observability/job-perf.js`
  - `backend/src/vector/upsert-batches.js`
  - `backend/tests/observability/job_perf.test.js`
  - `backend/tests/processing/{pg_connection_loss, worker_p12_semantics, worker_perf, worker_upsert_batches}.test.js`
  - `backend/tests/rag/qdrant_upsert_{batches, orchestration}.test.js`
  - `deployprocess.pdf`, `docs/perf/`, `docs/performance/`
- **Fix present:** yes. `db/index.js` SHA-256 prefix `9d4eae691a1342df`, identical to the version tested on 2026-12-08.
- **Mixed changes in `db/index.js`.** Its diff against HEAD contains **two independent changes**:
  1. Step 1 instrumentation: `require('../observability/job-perf')` (an untracked file) plus per-job statement counting in `observeQuery`.
  2. The connection-crash fix.
- **Production image `documind-worker:render`** (`b1c18821e20a`, built 2026-12-05 19:22 UTC) **matches commit `a442014`**:
  - `src/db/index.js`, `src/db/transaction.js` and `src/worker.js` are byte-identical to `a442014` once line endings are ignored;
  - `src/workers/processor.js`, `src/queue/outbox.relay.js` and `package.json` match exactly;
  - it has no `POOL_OPTIONS` (Qdrant pooling from `50aa649`).
- **HEAD vs production:** `50aa649` differs from `a442014` in `package.json`/lock (removes `@qdrant/js-client-rest`, adds `undici`), `health.js`, `server.js`, `worker.js` and `qdrant.service.js`. **None of the files the fix touches or depends on changed** (empty diff for `src/db`, `metrics.js`, `logger.js`, `outbox.relay.js`, `src/workers`, `src/repositories`).

## 3. Implementation review

**Handler lifecycle [F]**
- **Attachment:** `pool.on('connect')` fires once per *new* physical client, in `_acquireClient` (`pg-pool:337`) before the client is handed out, so every pooled client gets exactly one permanent listener.
- **Clients that fail to connect** never reach `'connect'`. Their errors go to the connect callback, and callers already handle them (the start-up retry, the relay/sweep catch blocks).
- **Checkout flag:** `'acquire'` (`:340`) fires on every checkout and `'release'` (`:389`, `(err, client)`) on every release, including the internal checkout used by `pool.query`.
- **No leaks.** No reference to the client is kept outside the client itself (a closure and two Symbol properties). When the pool removes a client (`_remove` → `client.end()`), nothing in DocuMind retains it, so no memory is held. **[S]**

**Active (checked-out) connection termination [F]**
- `pg` emits `'error'`. The listener now exists, so there is no crash.
- `pg` also marks the client `_queryable = false` and rejects its active and queued queries; later `client.query()` calls reject with "Client has encountered a connection error and is not queryable".
- `release()` evicts the client (`pg-pool _release`: `!client._queryable` → `_remove`).
- Tests 1, 3, 4 and 5 show all of this with real terminated backends.

**Idle connection termination [F]**
- The handler returns early (the flag is false). `pg-pool`'s idle listener handles the error exactly as before (`PostgreSQL idle client error` once; client removed). Test 2 covers this.

**`pool.query` path [F]**
- This path was already crash-safe: `pool.query` attaches its own `once('error')` and releases with the error.
- The fix's listener was registered first, so it runs first: it now additionally logs the loss once. That is a new log line on this path, which is acceptable.

**Duplicate errors [F]**
- A terminated backend can emit twice: the FATAL `terminating connection due to administrator command`, then the socket's `Connection terminated unexpectedly`.
- The per-client `REPORTED` flag gives one log line and one metric increment (test 1 asserts exactly one).

**Error propagation [F]**
- The listener only logs and counts. It never resolves, retries or swallows a query result, and callers still receive rejections (asserted in tests 1, 3, 4 and 5).
- In `withTenantTransaction` (unchanged), the catch block's `ROLLBACK` also rejects on the dead client. That rejection **replaces** the original error as the thrown error. This was already the existing behaviour.
  - The message is "…not queryable". The worker classifies it as transient and retries, which is correct (test 5).
  - `finally { client.release() }` still runs.

**Potential risks** (none blocking)
- **(a) Possible second log after release [H].** After an in-use loss, `pg-pool`'s re-added idle listener could log `PostgreSQL idle client error` too, if a second `'error'` arrives after release but before `end()`. That would be double logging only, never a crash. Not observed in tests.
- **(b) Shared metric label [F].** `db_query_errors_total{operation="connection"}` is shared by idle and in-use losses, and the failed query also counts under its own `operation` label. One loss therefore raises the total by about 2. This is documented, not misleading per label.
- **(c) Other emitters [F].** The fix covers `pg` clients only. Other unhandled emitters, if any exist, are out of scope.

## 4. Test review
Dedicated file: `backend/tests/processing/pg_connection_loss.test.js` (5 tests). All use **real PostgreSQL connections** to `documind_test`, killed with `pg_terminate_backend`; nothing is mocked at the connection level.

| # | Validates | Real or mocked | Flakiness risk | Cleanup / isolation |
|---:|---|---|---|---|
| 1 | Raw checkout + `BEGIN`, backend killed → no crash; next query rejects; one log line; metric +1; `release()` evicts (pool `totalCount` −1); pool still works | real | low. It polls up to 2 s for `_queryable=false`; PostgreSQL delivers the FATAL immediately. | client released in the test; **but if an assertion fails before `release()`, the client stays checked out and `pool.end()` in `afterAll` can hang until Jest's hook timeout.** This was seen once during development. Test-only robustness gap. |
| 2 | Idle client killed → reported once by the pool's idle handler, not by the new handler | real (a second held client issues the kill) | low (polls up to 2 s for the log) | both clients released |
| 3 | Kill inside `withTenantTransaction` → rejects instead of crashing; the next tenant transaction works and runs as `documind_app` | real | low | the helper releases the client |
| 4 | Outbox relay: kill during `fetchPendingEvents` (spied) → `relayPendingOutbox()` rejects; one log line; pool usable | real connection; repository spy only decides *when* to kill | low | spies restored in `afterEach` |
| 5 | Worker mid-job: kill right after `docRepo.markProcessing` → delivery `retry`, job `retrying` (attempts 1), document `uploaded`, 0 chunks | real connection, real processor, local MinIO/Qdrant, fake Cloudflare | low–medium (a full worker run; it passed in every full run) | `truncateAll` before and after; one test object stays in the **test** bucket (same as other worker tests) |

- **Effect on other tests:** none observed. The file restores spies, truncates its data and ends its own pool. Jest runs in band, so no other suite shares its pool.
- **Negative control [F]** (2026-12-08):
  - With only the `client.on('error', …)` line removed, **4 of 5 tests failed** with `Unhandled error. (Error: Connection terminated unexpectedly …)` and `(error: terminating connection due to administrator command …)`, which is the production crash.
  - Test 2 passed, as expected, because the idle path was already handled.
  - The file was restored and its SHA-256 re-verified (log: `…\scratchpad\bench\pgloss-nofix.log`).
- **Full-suite evidence [F]:**
  - 2026-12-08, with the fix: **1,086 passed, 0 failed, 31 skipped** (51 suites passed, 3 skipped), 407 s.
  - Later the same day, with P1-5 added and `db/index.js` unchanged (`9d4eae…`): **1,133 passed, 0 failed, 31 skipped**.
  - `git diff --check` was clean both times.
- **Do these results match the current tree?** Yes for the **current working tree**: `db/index.js` and the test file are unchanged since those runs.
- **Missing verification:**
  - **Nothing has been tested on the tree that would actually be deployed** (`a442014` + fix only).
  - **Test 5 cannot run on that tree as written:** it spies on `docRepo.markProcessing`, which exists only with P1-2. At `a442014` the equivalent hook is `docRepo.findById`.
  - No test covers a loss on the readiness probe (`pool.query`) path; that path was already crash-safe.

## 5. Architecture compatibility

| Component | Compatible? | Reasoning |
|---|---|---|
| Pool behaviour (`pg` 8.23.0 / `pg-pool` 3.14.0) | **yes [F]** | production runs the same versions, with the same `connect`/`acquire`/`release` emits and the listener removal at line 344 (checked inside the running container) |
| Tenant isolation, RLS, FORCE RLS, transaction-local tenant settings, runtime roles | **yes [F]** | the fix runs no SQL, doesn't touch `withTenantTransaction`, `SET LOCAL ROLE`, `set_config` or connection strings, and only observes errors. Test 3 confirms the next transaction still runs as `documind_app`. A broken client is evicted, never reused, so no tenant setting can leak through it. |
| Worker retries and job recovery | **yes [F]** | a mid-job loss becomes a normal transient failure → `retrying` with backoff (test 5). A crash-time loss used to rely on the 30-minute stale-lock recovery; that path is unchanged and is now rarely needed. |
| Outbox relay | **yes [F]** | its existing catch logs `Outbox relay run failed`, and the interval keeps running (test 4) |
| Graceful shutdown | **yes [S]** | `pool.end()` sets `_ending`, so `pg` builds `Connection terminated` without emitting `'error'`; the listener stays silent. Signal handling in `worker.js` is unchanged. |
| Docker (`tini`, `unless-stopped`, health check) | **yes [F]** | no change to the entrypoint, restart policy or readiness. Restarts should become rarer, and the policy remains a backstop. |
| Readiness probe | **unchanged [F]** | `checkDb` is `pool.query('SELECT 1')`, which was already crash-safe. The intermittent 503s are a separate issue (§7). |
| Logs and metrics privacy | **yes [F]** | the logger serializes errors as `{type, message (redacted), code}`, with no stack, host or URL. The metric labels are only `operation` and `service`, with no tenant data. Volume is at most one line per lost checked-out client (pool max 20); the existing retry, relay and sweep logs are unchanged. |

## 6. Production deployment plan (not executed; requires separate approval)

**Exact deployment scope**
- **Deploy** what production runs today (`a442014`) **plus only the connection-crash fix**.
- **Exclude:**
  - Step 1 instrumentation: the `job-perf` import and counting lines in `db/index.js`, and `job-perf.js`;
  - P1-2 (`document.repository.js`, `processor.js`);
  - P1-5 (`qdrant.service.js`, `upsert-batches.js`);
  - the undeployed, unpushed `50aa649` (Qdrant pooling, dependency and health changes). That would need its own decision.
- **The fix hunk for `a442014:backend/src/db/index.js`:**
  - the `CHECKED_OUT` / `REPORTED` symbols and `onClientError()`;
  - `client.on('error', (err) => onClientError(client, err));` inside the existing `pool.on('connect')`;
  - `pool.on('acquire', …)` and `pool.on('release', …)`.
- **Tests:** add `pg_connection_loss.test.js`, with test 5's fault-injection hook changed from `docRepo.markProcessing` to `docRepo.findById` (call the original, then kill the backend), which is `a442014`'s equivalent point.

**Pre-deployment checks**
1. Work in a **separate git worktree** at `a442014` on a new branch (for example `fix/pg-client-error-handler`), so the current working tree and its uncommitted work are untouched. Creating the branch, committing and pushing each need your approval.
2. Apply the hunk. Verify that `git diff a442014 -- backend/src` shows **only** the fix, and run `git diff --check`.
3. On that worktree, against `documind_test` only (with the isolated test-environment wrapper):
   - run `pg_connection_loss.test.js` (about 15 s);
   - repeat the negative control;
   - run the full backend suite (about 7–10 min, roughly 1 GB RAM; best with OneDrive sync paused).
4. **Confirm the env file is current (done read-only today):**
   - `backend/.env.worker` has 33 variables, all identical to the running container's.
   - The only extra container variable is `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000`, which is passed with `-e`.
   - The env file is git-ignored. Never print it.
5. **Pick a quiet moment:** worker logs show no job in progress, and the queue depth metric is 0.

**Deployment sequence** (about 30–60 s of worker downtime; messages wait in RabbitMQ)
1. **Preserve the rollback image:** `docker tag documind-worker:render documind-worker:render-prev-a442014`. This is non-destructive. The existing `render-prev-42fee8e` image and stopped container `documind-render-worker-prev` are kept.
2. **Build from the worktree:**
   - `docker build -f backend/Dockerfile --target worker -t documind-worker:render-pgfix-<shortsha> backend`
   - then `docker tag … documind-worker:render`.
   - Record the image ID.
3. **Verify the image before running it**, without printing anything else:
   - `docker run --rm --entrypoint grep documind-worker:render-pgfix-<sha> -c "connection lost while in use" /app/src/db/index.js` should give 1.
   - Absence checks: `/app/src/observability/job-perf.js` and `/app/src/vector/upsert-batches.js` must **not** exist.
4. **Stop the old container:** `docker stop documind-render-worker`. SIGTERM triggers a graceful drain of up to 20 s.
5. **Keep it for rollback:** `docker rename documind-render-worker documind-render-worker-prev-a442014`.
6. **Start the new container:**
   - `docker run -d --name documind-render-worker --restart unless-stopped --env-file backend/.env.worker -e NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 documind-worker:render-pgfix-<sha>`
   - These are the same settings as today: no ports, bridge network, `json-file` logging.

**Post-deployment verification**
1. `docker inspect` shows the expected image ID, `RestartCount` 0, and health moving to `healthy` within the 60 s start period.
2. `docker exec … grep -c "connection lost while in use" /app/src/db/index.js` gives 1 inside the running container.
3. Logs show `PostgreSQL connected`, `RabbitMQ connected` and `listening for jobs on queue "documind.document.process"`.
4. Read-only GETs inside the container:
   - `/health/ready` returns `ready`, with `postgres: up` and `rabbitmq_consumer: up`;
   - `/metrics` shows `queue_connected 1` and the queue depths.
5. Upload one small non-sensitive PDF and follow it through claim, embedding, Qdrant indexing and `COMPLETED`; confirm `Ready` and a RAG answer in the UI.
6. Monitor for 24 h, including at least one host sleep and resume:
   - `RestartCount` stays 0;
   - `docker logs … | grep -c "Unhandled 'error' event"` stays 0;
   - any `PostgreSQL connection lost while in use` line is followed by normal recovery.

**Rollback plan**
- **Trigger:** the new container fails to become healthy, crashes, or a job fails abnormally.
- **Steps:**
  1. `docker stop documind-render-worker`
  2. `docker rename documind-render-worker documind-render-worker-failed-pgfix`
  3. `docker rename documind-render-worker-prev-a442014 documind-render-worker`
  4. `docker start documind-render-worker`
  5. Restore the tag: `docker tag documind-worker:render-prev-a442014 documind-worker:render`.
- **Cost:** about 30 s. The old image and container are untouched, and no data or schema change is involved.

## 7. Remaining risks (separate from the verdict)
1. **The deployable tree is untested** (`a442014` + fix + adapted test 5). This is the main condition.
2. **The host still sleeps.** The fix prevents the crash, but a sleep or resume still interrupts any in-flight job (now a normal retry) and stops processing while asleep. Host power policy is still undecided.
3. **The home IP can change again** (it happened on 2026-12-07). Connectivity is then lost until the allow list is updated; the fix doesn't help with that.
4. **Readiness flapping (separate investigation, not part of this deployment).** Intermittent 503s with Postgres up, for example on 2026-12-08 at 14:58 and 15:04–15:05 UTC. The suspected cause is the 2 s readiness DB probe timing out while a new TLS connection opens to Oregon after the 10 s pool idle timeout **[H]**; unconfirmed.
5. **Test-robustness gap.** If test 1 fails before `release()`, `pool.end()` hangs until the hook timeout. This is test-only and could be hardened with a `try/finally`, but not as part of this review.
6. **Minor observability caveats** (§3 a/b): a possible extra idle-error log after an in-use loss, and the shared metric label.
7. **The undeployed `50aa649`** (Qdrant pooling, dependency and health changes) has not been reviewed for production in this document.

## 8. Final verdict

**READY WITH CONDITIONS**

**Evidence for "ready":**
- The mechanism is verified in the source of the exact `pg-pool` version running in production.
- The listener lifecycle is correct: one permanent listener per client, active only while checked out, reporting once.
- Errors still propagate to callers.
- The idle path, tenant transactions, retries, relay, shutdown and Docker behaviour are unaffected.
- 5 real-connection tests pass; the negative control reproduces the production crash in 4/5; full suites pass (1,086 and 1,133, 0 failures) with the current `db/index.js`.

**Conditions before deployment:**
1. Build the deployable change as `a442014` + the fix hunk only, excluding Step 1 instrumentation, P1-2, P1-5 and `50aa649`.
2. Adapt test 5's injection point to `docRepo.findById` for that tree.
3. Run the dedicated tests, the negative control and the full suite **on that exact tree**.
4. Get explicit approval for the branch, commit and deployment, and follow §6, including the rollback preparation.

## 9. Approval required
- **No production changes were made during this review:**
  - no deploy, restart, stop, rebuild or tag;
  - no Render, environment, database, RabbitMQ, Qdrant or storage change;
  - no commit, push, branch switch, stash or reset.
- No source, test or configuration file was modified; only this report was created.
- The production checks were read-only: `docker inspect`, `docker images`, checksums and `grep` inside the container, and a key and value comparison of the env file without printing anything.
- **Deployment requires separate explicit approval**, as do the preparatory branch, commit and test steps in §6.
