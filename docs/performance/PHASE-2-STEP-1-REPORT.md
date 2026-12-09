# DocuMind — Performance Phase 2, Step 1: Worker Instrumentation Report

- **Date:** 2026-12-07
- **Branch:** `perf/low-risk-optimizations` (HEAD `50aa649`; changes are uncommitted)
- **Scope:** measurement only. Nothing in processing, SQL, transactions, retries, concurrency or configuration changed.
- **Audit reference:** `docs/performance/PHASE-2-AUDIT.md`

---

## A. Files inspected

- `backend/src/workers/processor.js`
- `backend/src/workers/document.worker.js`
- `backend/src/db/index.js`
- `backend/src/db/transaction.js`
- `backend/src/observability/logger.js` (AsyncLocalStorage context, sanitiser, `SENSITIVE_KEYS`)
- `backend/src/observability/metrics.js`, `worker-server.js`
- `backend/src/worker.js`
- `backend/src/repositories/{job,chunk,audit,document}.repository.js`
- `backend/src/vector/qdrant.service.js`
- `backend/src/storage/minio.service.js`
- `backend/tests/setup.js`, `global-setup.js`, `helpers/fake-cloudflare.js`, `streaming/stream.helpers.js`
- `backend/tests/processing/{pipeline,job_recovery}.test.js`, `tests/fixtures/document.fixtures.js`
- `docs/performance/PHASE-2-AUDIT.md`

## B. Files changed

| File                                             | Change                                                                                                      |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `backend/src/observability/job-perf.js`        | **new**, 210 lines: per-job measurement record + dedicated AsyncLocalStorage                          |
| `backend/src/db/index.js`                      | +8 lines in the existing `observeQuery` wrapper: count and time each statement for the current job        |
| `backend/src/workers/processor.js`             | +46 / −19 lines: stage markers, `timed(...)` wrappers, one summary log per delivery (451 lines in total) |
| `backend/tests/observability/job_perf.test.js` | **new**: 20 tests                                                                                     |
| `backend/tests/processing/worker_perf.test.js` | **new**: 5 integration tests through the real processor                                               |
| `docs/performance/PHASE-2-STEP-1-REPORT.md`    | **new**: this report                                                                                  |

**Every one of the 19 lines removed from `processor.js` is re-added unchanged inside a `timed('<stage>', () => …)` wrapper.** No statement, argument, await order or control-flow branch differs.

**Not touched:**

- `withTenantTransaction`, the repositories, the SQL, the Dockerfiles and `.env*` files;
- the worker's polling and health checks;
- the audit report, `docs/perf/`, `deployprocess.pdf` and the migration runbook.

## C. Instrumentation architecture

```
processJob(payload)
  └ logger.runWithContext({ jobId })                     (existing, unchanged)
     └ jobPerf.runJob({ jobId }, _processJob, { onSummary: logger.info('worker.job.performance', …) })
          AsyncLocalStorage store = JobPerf record        (dedicated store; NOT the logger's context)
          ├ db/index.js observeQuery: jobPerf.current()?.countStatement(op) at call time,
          │                            addStatementTime(ns) when the statement settles
          ├ processor: timed('lookup' | 'claim' | 'processingTransaction' | …)  /  startStage / endStage
          └ finally: record.finish() → summary() → one log line → store released
```

- **Separate AsyncLocalStorage, not the logger's.** The logger copies only `requestId` and `jobId` from its context into each line. Keeping measurement state in a separate store means it can never leak into log lines or into another job's context. The logger and its context handling are unchanged.
- **Failure-proof.** Every helper is a no-op outside a job and is wrapped in try/catch. `runJob` returns `fn`'s result or rethrows its error unchanged. A failing `onSummary` is swallowed. There are no extra database queries or network calls, and no new dependency.
- **Safe contents.** The record holds only numbers, operation labels and stage names. `annotate()` accepts finite numbers only. `jobId` is kept only if it's a UUID string (the same internal ID every worker log line already carries).

## D. PostgreSQL statement counting

**Method**

- The count happens in `observeQuery` (`backend/src/db/index.js`) — the single wrapper already installed on `pool.query` and on every checked-out client's `query`.
- It counts at the same point as the existing `db_query_duration_seconds` metric: **promise-style calls only**. `pool.query` uses `client.query` with a callback internally, so each statement is counted exactly once (proven by a test).
- The job is identified when the call is made (`jobPerf.current()`), and that reference is captured in a closure for the timing callback. No global mutable counter exists.

**Includes**

- Every awaited statement the job issues: `BEGIN`, `SET LOCAL ROLE`, `SELECT set_config(...)`, domain queries, `COMMIT` and `ROLLBACK`.
- Statements in the retry-status and failure-record transactions.
- Labels (`select`, `insert`, `update`, `delete`, `begin`, `commit`, `rollback`, `set`, `with`, `other`) come from the leading SQL keyword. `set_config` counts as `select`.

**Excludes**

- Callback-style queries (none are issued by the worker path).
- Connection establishment (TCP/TLS/auth inside `pool.connect`); it shows up in stage time, not in the count.
- The outbox relay, stale-job recovery and the `/health/ready` `SELECT 1`. These run from timers and HTTP handlers created at startup, outside any job store, so they are never attributed (proven by a concurrency test with background queries).

**`postgresTimeMs`** = sum of client-observed statement durations (network round trip + execution). Statements in one job run sequentially, so the values don't overlap.

**Concurrency**

- Production runs with prefetch 1, but attribution doesn't rely on that.
- Tests run 3 measured jobs plus unattributed background queries interleaved, and 2 real `processJob` calls concurrently: each gets exactly its own count.

**Limitation:** a timer or socket *created inside* a job would carry that job's context. None exists in the worker path today. The pdf.js timeout timer issues no queries, and pooled connections opened during a job don't matter, because attribution uses the caller's context at query time.

## E. Memory measurement

- **When sampled:** `process.memoryUsage()` (`rss`, `heapUsed`, `heapTotal`, `external`, `arrayBuffers`) at job start, at **every stage end** (16 for a successful job) and at job end. Normally 17–18 samples per job. No timers, no per-chunk sampling.
- **`start` / `end`:** absolute snapshots. **`delta`** = end − start, per field.
- **`peakSampled`:** the highest value per field across those samples. Each field's maximum may come from a different sample.
- **`peakRssStage`:** the stage at whose end the RSS maximum was sampled.
- **This is not the true peak.** Allocations that rise and fall between two samples (e.g. a large `JSON.stringify` inside the Qdrant upsert, freed before the stage ends) are not captured.
- **`processMaxRssBytes`** = `process.resourceUsage().maxRSS` × 1024: the true process-lifetime RSS peak from the operating system. Not attributable to one job, and it never decreases.
- **Current memory** stays visible through the existing Prometheus gauges (`process_resident_memory_bytes`, `nodejs_heap_size_used_bytes`).
- **Nothing retained:** only numbers are stored, never buffers, texts, chunks or vectors. The record is released when the job's async context ends.

## F. Stage timing coverage

All durations use `process.hrtime.bigint()` (monotonic), reported in ms with 2 decimals. Stages that don't run are **omitted** (never 0).

| Stage key                                       | Boundary (existing code, unchanged)                                                           |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `lookupMs`                                    | tenant transaction with `jobRepo.findById`                                                  |
| `claimMs`                                     | tenant transaction with `jobRepo.claimJob`                                                  |
| `processingTransactionMs`                     | the whole main `withTenantTransaction` (connect → COMMIT/ROLLBACK)                         |
| `prepareMs`                                   | `lockForProcessing` + document `processing` UPDATE + document SELECT                      |
| `downloadMs`                                  | B2/MinIO `getObjectStream` + buffering (same boundary as the Prometheus `download` stage) |
| `extractionMs`                                | PDF/DOCX extraction (same boundary as Prometheus)                                             |
| `chunkingMs`                                  | `createChunks` (same boundary as Prometheus; normalisation is outside both)                 |
| `chunkPersistMs`                              | DELETE old chunks + bulk INSERT                                                               |
| `collectionCheckMs`                           | `qdrantService.ensureCollection` (cached after the first job)                               |
| `stageStatusUpdatesMs`                        | the two `stage: embedding/indexing` UPDATEs (sum) — the audit's P1-2 target                |
| `embedMs`                                     | `embeddingService.embedTexts`                                                               |
| `qdrantDeleteMs` / `qdrantUpsertMs`         | `deleteByDocument` / `upsertPoints`                                                       |
| `finalUpdateMs`                               | `markChunksEmbedded` → document `ready` → job `completed` → audit INSERT             |
| `retryStatusUpdateMs`                         | failure path: the `retrying` status transaction                                             |
| `failureRecordMs`, `failureQdrantCleanupMs` | failure path: the `failed` transaction, then vector cleanup                                 |
| `durationMs`                                  | from the start of `processJob` to the summary (all stages + the gaps between them)          |

**Failed stages**

- A stage that throws keeps its elapsed time and is listed in `failedStages`, together with the stages nested inside it, innermost first. For example, a B2 failure gives `["download", "processingTransaction"]`.
- An inner stage whose error surfaces only through the transaction is closed when the error reaches the transaction wrapper, so its duration includes the ROLLBACK round trip.

**Not measured separately**

- Normalisation (sub-millisecond).
- Building the Qdrant points (SHA-256 per chunk).
- Building the audit metadata.

They are included in `processingTransactionMs` and `durationMs`.

**Annotations (`counts`):** `attempt`, `fileBytes`, `pages`, `chunks`, `points` — numbers only.

**Naming note:** the logger redacts any field name matching `embedding|vector|content|token|…`. The keys are therefore `embedMs` and `points`, not `embeddingMs` and `vectors`. A test asserts `logger.sanitize(summary)` is unchanged, so nothing in the line is redacted.

## G. Example structured performance log

A local test run (`documind_test`, local MinIO and Qdrant, fake Cloudflare): a completed 2-page PDF, first job of the process.

- `collectionCheckMs` and `extractionMs` include one-time warm-up.
- The memory figures are the Jest process's, not the worker's.
- The worker process logs `"service": "documind-worker"`.

```json
{"timestamp":"2026-12-06T18:59:14.483Z","level":"info","service":"documind-api","environment":"test",
 "message":"worker.job.performance","jobId":"366bf3e5-e6e3-4d21-be5a-76bd4031a254",
 "event":"worker.job.performance","status":"completed","durationMs":533.7,
 "postgresStatements":25,
 "postgresByOperation":{"begin":3,"set":3,"select":6,"commit":3,"update":7,"delete":1,"insert":2},
 "postgresTimeMs":58.81,
 "stages":{"lookupMs":9.61,"claimMs":13.81,"prepareMs":4.7,"downloadMs":6.66,"extractionMs":237.63,
   "chunkingMs":0.4,"chunkPersistMs":8.83,"collectionCheckMs":161.36,"stageStatusUpdatesMs":6.9,
   "embedMs":16.54,"qdrantDeleteMs":10.45,"qdrantUpsertMs":21.54,"finalUpdateMs":10.6,
   "processingTransactionMs":501.45},
 "counts":{"attempt":1,"fileBytes":1178,"pages":2,"chunks":1,"points":1},
 "memory":{"start":{"rss":264040448,"heapUsed":97756168,"heapTotal":232804352,"external":18750786,"arrayBuffers":14855544},
   "end":{"rss":332079104,"heapUsed":184148128,"heapTotal":294301696,"external":21647849,"arrayBuffers":17490423},
   "peakSampled":{"rss":332079104,"heapUsed":184148128,"heapTotal":294301696,"external":21647849,"arrayBuffers":17490423},
   "peakRssStage":"finalUpdate",
   "delta":{"rss":68038656,"heapUsed":86391960,"heapTotal":61497344,"external":2897063,"arrayBuffers":2634879},
   "samples":17,"processMaxRssBytes":352776192}}
```

**Other outcomes from the same run**

| Status                       | Statements | `failedStages` / stages                                                              |
| ---------------------------- | ---------: | -------------------------------------------------------------------------------------- |
| duplicate                    |          5 | lookup only                                                                            |
| retried (B2 error)           |         22 | `["download","processingTransaction"]`; includes 1 ROLLBACK                          |
| failed (no extractable text) |         24 | `["processingTransaction"]`, with `failureRecordMs` and `failureQdrantCleanupMs` |

`status` uses the processor's existing outcome labels: `completed`, `retried`, `failed`, `duplicate`, `skipped`, `invalid`; `error` if `_processJob` throws.

## H. Tests executed and results

All runs used `documind_test` through the isolated test-environment wrapper (Redis db 15, test queues, test bucket and collection, fake Cloudflare). Nothing touched development or production.

| Run                                                                                               | Result                                                                                                            |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| New: `tests/observability/job_perf.test.js` (20) + `tests/processing/worker_perf.test.js` (5) | **25 / 25 passed**                                                                                          |
| Offline RAG regression (upload → worker → Qdrant → SSE → citations → isolation → deletion)  | **21 / 21 passed** (same as before the change)                                                              |
| Full backend suite (`npm test`)                                                                 | **1068 passed, 0 failed, 31 skipped** (49 suites; before: 1043 / 0 / 31 — the difference is the new tests) |
| Worker image build `--target worker` (tag `documind-worker:step1-instrumentation-check`)      | built; modules load and run in-image; syntax OK                                                                   |

**What the 13 requested test areas map to**

|    # | Area                             | Covered by                                                                            |
| ---: | -------------------------------- | ------------------------------------------------------------------------------------- |
| 1, 2 | statement counting, BEGIN/COMMIT | pool query = 1; tenant tx = 5 by operation; ROLLBACK counted; SQL error counted       |
|    3 | no double counting               | `pool.query` = 1; callback style = 0; processor total = 25, matching the code count |
| 4, 5 | concurrency / contamination      | 3 interleaved jobs plus background queries; 2 concurrent real `processJob` calls    |
| 6–8 | memory                           | structure, start/end/delta, per-field peak and peak stage, real `memoryUsage` path  |
|    9 | timing                           | fake monotonic clock (exact), real 60 ms operation, accumulation                      |
|   10 | failed jobs                      | B2 transient (retried) and permanent (failed) through the real processor              |
|   11 | missing / optional stages        | omitted keys; duplicate job has `lookupMs` only                                     |
|   12 | cleanup                          | store undefined after success and failure; a closed record ignores late calls         |
|   13 | behaviour unchanged              | job/document/chunk state asserted in the new tests; full suite; RAG regression        |

## I. Before/after behaviour comparison

- **Job and document states:** identical for completed, duplicate, retried and permanently failed jobs (asserted).
- **Settle calls:** ack / retry / ack + dead-letter, as before.
- **RAG regression:** same 21/21 results (answers, 5 citations each, SSE order, history, isolation, vector deletion).
- **Statement mix per successful job:** 25 = 3 BEGIN, 3 SET, 6 SELECT, 7 UPDATE, 2 INSERT, 1 DELETE, 3 COMMIT. Identical to the audit's code-derived count; now measured.
- **Prometheus metrics** (`document_processing_*`, `db_query_*`): unchanged names, labels and boundaries.

## J. Instrumentation overhead

Microbenchmark on the development laptop (2 runs, warm):

| Operation                                                                         | Cost                    |
| --------------------------------------------------------------------------------- | ----------------------- |
| statement attribution (`getStore` + count + time)                               | 0.04 µs                |
| `process.memoryUsage()`                                                         | 0.63 µs                |
| stage start/end with memory sample                                                | 2.0 µs                 |
| summary build                                                                     | 4.0 µs                 |
| **Estimated per job** (25 statements, 17 samples, 16 stage ends, 1 summary) | **≈ 38–47 µs** |

- That is under 0.001 % of an 8.8 s production job.
- On top: one JSON log line (about 1.5 KB) per job.
- AsyncLocalStorage propagation cost across the job's promises is **not separately quantified**. The backend suite time did not change materially (365 s), but it's not a precise measure.
- Production-hardware overhead is **not measured** (no deployment).

## K. RLS, tenant isolation, transactions and processing unchanged

- `withTenantTransaction`, `SET LOCAL ROLE documind_app`, the transaction-local `set_config`, FORCE RLS, the policies and the roles are untouched.
- No SQL text changed; no statement was added, removed or merged. The statement count is identical to the audit's.
- Transaction boundaries, job claiming and locking, retry and dead-letter logic, RabbitMQ ack/retry, embedding batches, Qdrant payloads and batches, B2 download, extraction and chunking: all unchanged.
- Concurrency (prefetch 1), polling intervals, health checks, environment variables, the API and the database schema: unchanged.
- The performance line contains no organisation, user or document IDs, file names, storage keys, document text, SQL or credentials (asserted by test).

## L. Limitations and unresolved items

1. **Sampled peak ≠ true peak** (see E). Use `processMaxRssBytes` for the real process peak; it isn't per job.
2. **Connection setup** isn't a statement. It shows only inside `lookupMs` / `processingTransactionMs` (relevant to audit item P2-3).
3. **Failed inner stages include the ROLLBACK round trip** when the error surfaces through the transaction.
4. **Overhead is measured on the laptop only;** AsyncLocalStorage propagation cost isn't isolated.
5. **Not deployed.** The production worker (`documind-worker:render`, started 2026-12-05 19:22 UTC, 0 restarts) still runs the old code, so production per-job numbers will be available only after a separately approved worker rebuild.
6. **Leftover image tag:** the local tag `documind-worker:step1-instrumentation-check` remains (about the same size as the worker image). It can be removed with `docker rmi documind-worker:step1-instrumentation-check` when no longer wanted.

**How to collect comparable measurements (after an approved rebuild of the worker):**

```bash
docker logs --since 24h documind-render-worker 2>&1 | grep '"message":"worker.job.performance"' > perf.jsonl
node -e "const l=require('fs').readFileSync('perf.jsonl','utf8').trim().split('\n').map(JSON.parse).filter(x=>x.status==='completed');
const med=a=>{a=[...a].sort((x,y)=>x-y);return a[Math.floor(a.length/2)]};
console.log('jobs',l.length,'median durationMs',med(l.map(x=>x.durationMs)),'statements',[...new Set(l.map(x=>x.postgresStatements))],
'median pgTimeMs',med(l.map(x=>x.postgresTimeMs)),'median txMs',med(l.map(x=>x.stages.processingTransactionMs)));"
```

- Compare medians of the same fixture documents (same `chunks` / `fileBytes`) before and after each optimisation, at the same commit apart from the change.
- For local before/after runs, use the WAN-latency proxy described in audit §13; without it, local round trips hide the effect.

## M. Recommended next step: P1-2

Implement **audit P1-2: drop the writes nobody can see inside the processing transaction.**

- Remove the two `stage: 'embedding' / 'indexing'` UPDATEs.
- Replace the document `processing` UPDATE + SELECT with one `SELECT … FOR NO KEY UPDATE` (same row-lock strength).

**Expected result, now directly checkable with this instrumentation**

- `postgresStatements` 25 → 22.
- `postgresByOperation.update` 7 → 4.
- `stageStatusUpdatesMs` disappears.
- `prepareMs` falls by one round trip.
- About 0.9 s less per production job (estimate: 3 × ~0.29 s).

Awaiting your explicit approval before implementing it.
