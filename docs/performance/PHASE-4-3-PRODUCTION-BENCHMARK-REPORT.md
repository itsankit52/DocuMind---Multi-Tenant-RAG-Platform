# DocuMind — Phase 4, Step 4.3: Production Performance Benchmark Report

- **Date:** 2026-12-09
- **Production source:** `e75a6cb` (API, Render), `e75a6cb` (worker, `documind-worker:phase4.2-e75a6cb`); frontend `97bfec3`
- **Method:** read-only. No code, configuration, data, queue or deployment changes. No load tests.

Labels used throughout:
- **[P]** production measurement
- **[L]** local benchmark
- **[S]** simulated (local stack with injected network delay)
- **[C]** calculated from configuration or measured counters

## 1. Executive summary

1. **Too little production traffic since Phase 2/3 for a statistical before/after.**
   - Phase 2+3 production period: 135 API requests [P] and 2 worker jobs [P].
   - Pre-Phase-2 baseline: 944 requests and 24 successful jobs [P].
   - Every comparison below is indicative only. None supports a production improvement claim, except the worker readiness fix (Step 4.2).
2. **API latency inside Render is low.**
   - Read endpoints: median 4–6 ms, p95 under 60 ms [P], in both periods.
   - The API and PostgreSQL are both in Oregon. Phase 2's round-trip savings therefore matter little for the API in production. They were measured with a simulated 145 ms delay [S].
   - What users wait for is mostly geography: about 0.5 s to first byte from India for a trivial endpoint [P].
3. **The worker's cost is network transfer from the home PC, not SQL round trips.**
   - The only fully instrumented production job: 281 chunks, 18.9 s [P].
   - Time split: Qdrant upsert 6.1 s (4.2 MB), B2 download 3.4 s, chunk insert 2.5 s, embedding 2.1 s.
   - SQL statements per job: **11** [P]. This matches the Phase 2 target (22 → 11).
   - The same document took 17.9 s on the pre-Phase-2 worker [P]: one sample each, no measurable difference.
4. **Embedding got faster for that document:** 3.7 s → 2.1 s [P], n = 1 each. Qdrant upsert time rose; the payload size is the likely factor, to be confirmed.
5. **Worker readiness (Step 4.2) improved** [P]:
   - Failures: 4/20 → 0/20.
   - Slowest check: 2,389 → 467 ms.
6. **The largest production risk found is cost, not speed.**
   - The idle system runs about 4,400 database transactions per hour [P], from health checks and polling.
   - On Neon this would stop scale-to-zero: about 180 CU-hours/month against a 100 CU-hour free allowance [C].
   - This must be settled in Step 4.4, before the 20 Dec cutover.
7. **Unavailable:**
   - Time to first token, LLM/RAG stage timings and SSE failure counts. They exist only on the API's protected `/metrics` endpoint, and nothing stores them.
   - Endpoint latency from Render's metrics API (paid plans only).
   - Redis INFO (internal network only).

## 2. Measurement period

| Source | Window (UTC) |
|---|---|
| API request logs (Render) | 2026-12-04 18:23 → 2026-12-09 12:19. This is the full retained history: 3,101 lines, 1,835 requests. |
| Worker job logs (5 containers, current and previous) | 2026-12-04 → 2026-12-09 12:22 |
| Render resource metrics (hourly) | 2026-12-08 12:00 → 2026-12-09 12:35 |
| Database statistics | Counters since the database restart on 2026-12-06 09:19; read 2026-12-09 ~12:30 |
| Dependency probes, readiness samples | 2026-12-09 11:39–12:37 |

## 3. Data sources

1. **Render API logs** (`GET /logs`, paginated, read-only).
   - Kept per request: method, route template, status and `durationMs`.
   - Durations are measured inside the Node process. They exclude Render's proxy, TLS, cold starts and client network.
   - No paths, IDs, users or bodies were stored.
2. **Render deploy list.** Maps log periods to commits:

   | Commit | Deployed (UTC) |
   |---|---|
   | `c789b89` / `42fee8e` | 4–5 Dec |
   | `a442014` (pre-Phase-2 baseline) | 5 Dec 19:22 |
   | `97bfec3` (Phase 2+3) | 9 Dec 10:42 |
   | `e75a6cb` | 9 Dec 12:19 |

3. **Worker logs.**
   - The Phase 3 image logs a structured `worker.job.performance` record: stages, SQL statement count, memory.
   - Older images only log start, embedding and completion lines. Their timings are derived from those timestamps (start → embedding start → embedding end → completed).
4. **Read-only database session.**
   - Opened with `default_transaction_read_only=on`.
   - Read: `pg_stat_database`, `pg_stat_activity` (counts only), `pg_stat_user_tables`, `pg_stat_user_indexes`.
5. **Render metrics API** (hourly): PostgreSQL and Redis CPU, memory and connections; API memory.
6. **Dependency probe from the worker container.**
   - Requests, run sequentially:
     - 10 Qdrant searches filtered to a random organization id (0 results, no tenant data).
     - 5 B2 `HEAD` requests on the bucket.
     - 3 Cloudflare model listings (no inference).
     - Passive RabbitMQ queue checks.
   - The probe was deleted afterwards.
7. **Readiness samples** (Step 4.2): 20 samples, 15 s apart, before and after the fix.

## 4. API benchmarks [P]

### 4.1 Totals by deployed version (server-side `durationMs`)

| Period | Requests | 2xx / 3xx / 4xx / 5xx | 5xx rate | ≥ 10 s | Median | p95 | p99 | Max |
|---|---|---|---|---|---|---|---|---|
| `c789b89`+`42fee8e` (4–5 Dec) | 748 | 461 / 130 / 151 / 6 | 0.8 % | 0 | 5 ms | 1,480 ms | 2,580 ms | 4,902 ms |
| `a442014` (5–9 Dec), baseline | 944 | 778 / 106 / 60 / 0 | 0 % | 0 | 6 ms | 1,149 ms | 2,062 ms | 4,714 ms |
| `97bfec3` (9 Dec, 97 min) | 135 | 101 / 22 / 12 / 0 | 0 % | 0 | 4 ms | 471 ms | 3,028 ms | 3,852 ms |
| `e75a6cb` (9 Dec) | 8 | 4 / 1 / 3 / 0 | 0 % | 0 | 5 ms | — | — | 78 ms |

- **Timeouts:** no request lasted 10 s or longer in any period.
- **5xx errors:** the only six were upload failures on 4–5 Dec during initial storage configuration. There were none from 5 Dec onwards.
- **4xx responses:** expected ones only: expired refresh tokens, unauthenticated `/auth/me` and invalid logins. 4xx counts are not error rates.
- **Totals mix very different endpoints.** Overall percentiles are dominated by login and chat; use §4.2.

### 4.2 Endpoint latency

Median / p95 / max in ms, with n in brackets. Routes with fewer than 3 requests in a period are omitted.

| Endpoint | Baseline `a442014` | Phase 2+3 `97bfec3` |
|---|---|---|
| `GET /api/documents` | 6 / 36 / 104 (129) | 5 / 18 / 72 (23) |
| `GET /api/conversations` | 5 / 58 / 369 (72) | 5 / 41 / 80 (12) |
| `GET /api/organizations/:id/members` | 5 / 14 / 100 (85) | 5 / 9 / 11 (9) |
| `GET /api/auth/me` | 5 / 31 / 116 (100) | 2.5 / 6.5 / 7 (10) |
| `GET /api/documents/:id` | 6 / 16 / 93 (84) | — |
| `GET /api/conversations/:id/messages` | 6 / 12.5 / 106 (56) | — |
| `GET /api/documents/:id/download` | 128 / 315 / 344 (55) | — |
| `POST /api/auth/login` | 1,476 / 1,650 / 1,796 (15) | 1,481 and 1,587 (2) |
| `POST /api/auth/register` | 1,444 / 1,579 / 1,603 (9) | — |
| `POST /api/documents` (upload to B2) | 1,420 / 3,898 / 3,911 (12) | 3,852 (1) |
| `POST …/messages/stream` (whole SSE stream) | 1,899 / 4,098 / 4,714 (14) | 2,049 and 3,532 (2) |
| `DELETE /api/documents/:id` | 243 / 626 / 632 (6) | 407 / 1,210 / 1,396 (5) |

Notes:
- Read endpoints look the same in both periods. A difference of 1 ms or so is noise at n = 9–23.
- **Login and registration (about 1.4–1.5 s)** are argon2 password hashing on Render's free CPU. This is by design: hashing deliberately costs CPU to resist brute force. It is not a defect, and it is not changed here (see Step 4.7).
- **Chat stream durations** are end to end: retrieval, LLM generation and the full stream. Time to first token is not available (§11).
- **Document delete** in the Phase 2+3 period: the 5 deletes happened within 31 s. One of them targeted a document whose reprocessing job had started 6 s earlier, so its lock wait is expected (Phase 3's 5 s lock limit, a 409 if exceeded). Deletes also remove all the document's vectors. With n = 5 there's no evidence of a regression; recheck when more data exists.
- **User-perceived latency** [P]: 5 × `GET /health/live` from the development PC (India) gave a time to first byte of 0.45–0.55 s. That is network and TLS to Oregon. Cold starts on Render's free plan (sleep after 15 min idle) add more on the first request; this is not separately measurable from the logs.

### 4.3 Redis behaviour [P]
- "Redis client error (rate limiter): Connection timeout" appears once at some API startups: 4 times in 5 days, across all versions. Redis then connects and reports `up`.
- Render metrics, last 25 h, hourly:
  - CPU 0.0013 cores
  - memory 3.0–3.3 MB
  - active connections median 0, max 1
- `INFO` (hit rate, operations, evictions): **UNAVAILABLE**. The instance accepts only connections from inside Render's network.

## 5. Worker benchmarks [P]

### 5.1 The two production jobs on Phase 3 code (structured performance record)

| | 281-chunk PDF, 125 pages, 2.5 MB: completed | 24-page scanned PDF, 3.9 MB: failed (no text) |
|---|---|---|
| Total | **18,875 ms** | 12,110 ms |
| SQL statements | **11** (2 transactions) | 13 (includes the failure record) |
| Time in SQL | 4,941 ms | 3,545 ms |
| Lookup and claim | 1,083 | 3,040 (first job after a restart, fresh connection) |
| Prepare | 556 | 537 |
| B2 download | 3,383 | 3,955 |
| Text extraction | 1,050 | 1,751 |
| Chunking | 6 | — |
| Chunk insert (PostgreSQL) | 2,469 | — |
| Qdrant collection check | 1,303 (once per process) | — |
| Qdrant delete of old vectors | 209 (overlapped) | 802 (cleanup) |
| **Embedding** (281 texts) | **2,094** | — |
| **Qdrant upsert** (2 requests, 4.16 MB) | **6,075** | — |
| Final update | 296 | 1,369 (failure record) |
| Worker memory (RSS) | 117 → 161 MB, process max 170 MB | 107 → 158 MB |

### 5.2 Production jobs on pre-Phase-2 code (4–8 Dec, from log timestamps)

| Document size | Jobs | Total median (range) | Before embedding | Embedding | After embedding |
|---|---|---|---|---|---|
| 1 chunk | 12 | 7,492 ms (6,396–8,618) | 3,898 | 742 | 2,852 |
| 4–71 chunks | 9 | 11,361 ms (8,340–12,852) | 5,448 | 1,228 | 3,616 |
| 281 chunks | 1 | 17,907 ms | 10,155 | 3,692 | 4,060 |
| 1,095 chunks | 2 | 34,076 ms (32,001–36,150) | 12,498 | 11,423 | 10,156 |

### 5.3 Rates and queues [P]
- **Outcomes:** 24 of 26 parsed old-code jobs succeeded, plus 2 Phase 3 jobs. Failures: 3 in total, all the same scanned PDF ("no extractable text"), which is a permanent and correct failure.
- **Retries:** none in any period.
- **Queues at 12:30 UTC:** main 0, retry 0, dead-letter 3 (those three failures); 1 consumer.
- **Queue waiting time: UNAVAILABLE as a metric.**
  - Nothing records publish-to-claim time per job.
  - Indirect evidence: the reprocess at 11:32:22 was claimed at 11:32:26 (about 4 s), and the upload at 11:35:37 at 11:35:38 (about 1 s) [P].
- **Worker resources** (idle, 12:3x UTC): CPU 0.5 %, memory 57 MB.
  - During jobs: RSS up to 161–170 MB (§5.1).
  - No CPU figure exists for job runs.

## 6. AI and RAG benchmarks

| Metric | Result | Label |
|---|---|---|
| Embedding, 281 texts (Phase 3 code, concurrency 2) | 2,094 ms (about 7.5 ms per text) | [P] n = 1 |
| Embedding, same document on old code | 3,692 ms | [P] n = 1 |
| Embedding, 1,095 texts on old code | 10.0–12.8 s | [P] n = 2 |
| Cloudflare model listing (no inference) | 575 ms first call, then cached | [P] |
| Qdrant search, 5 nearest, no payload, random organization filter | median 195 ms, min 181, max 859 (first call) | [P] n = 10 |
| Qdrant collection info | median 163 ms | [P] n = 5 |
| Chat stream, whole duration | baseline median 1.9 s, p95 4.1 s (n = 14); Phase 2+3 2.0 s and 3.5 s (n = 2) | [P] |
| Time to first token, LLM latency, retrieval latency inside the API, RAG errors, SSE failures, citation counts | **UNAVAILABLE** (§11) | — |

Notes:
- The Qdrant timings are measured from the home PC. The API runs in Oregon, so its Qdrant latency depends on where the Qdrant cluster is; it isn't measurable here.
- Collection state:
  - 352 points (after users deleted 5 documents at 11:32 UTC), status green.
  - HNSW index not built yet (indexing threshold 10,000 points), so searches are exact. That's fine at this size.
  - Payload indexes exist on `organization_id`, `document_id` and `embedding_version`.
- **SSE failures** [P]: one "Chat stream failed / PERSISTENCE_ERROR" on 4–5 Dec (early version). None since.

## 7. Database benchmarks [P]

| Metric | Value |
|---|---|
| Server | PostgreSQL 16.16, Render free plan, `max_connections` 100, `shared_buffers` 64 MB |
| Size | 14 MB database (disk 72 MB incl. WAL) |
| Fresh connection from the worker PC | 1,971 ms (see Step 4.2: 1.7–2.0 s) |
| `SELECT 1` on an open connection | 253–268 ms (10 samples): the network round trip from India to Oregon |
| Cache hit ratio | 100.00 % |
| Transactions since 6 Dec 09:19 (3 d 3 h) | 332,018 committed, 25 rolled back: **about 4,400 per hour** |
| Deadlocks, temp files, conflicts | 0 / 0 / 0 |
| Connections now | 3 (API 1, worker 1 idle, this audit 1); transactions older than 60 s: 0 |
| Render metrics, last 25 h | CPU median 0.007 cores; memory 38–48 MB; active connections median 0, max 2 |
| Slow-query evidence | `pg_stat_statements` is not installed → **UNAVAILABLE**. No API request reached 10 s. |
| Pool acquisition time | No metric → **UNAVAILABLE** (the `db_pool_connections` gauge exists only on the worker; idle: total 1–3, waiting 0) |

Table observations:
- All tables are tiny: the largest is `document_chunks` with 3,102 rows and 4.6 MB.
- Sequential scans on small tables (`documents`, `outbox_events`, `document_processing_jobs`) are the planner's correct choice at this size, so no index work is justified.
- 13 indexes have never been used, mostly primary keys and unique constraints that must stay. One looks redundant: `users` has three email indexes (`users_email_key`, `idx_users_email`, `uidx_users_email_normalized`), each 16 kB. It has negligible cost and is not worth a migration now.
- `document_chunks` shows as many updates as inserts (3,149 each): every chunk row is written twice. That's an extra write per chunk to investigate in Step 4.4, not a confirmed problem.

## 8. Infrastructure benchmarks [P]

| Component | Result |
|---|---|
| RabbitMQ | connect 659 ms from the PC; main 0, retry 0, dead-letter 3; consumers: main 1 |
| Qdrant | green; search median 195 ms and collection info 163 ms from the PC |
| Backblaze B2 | `HEAD` bucket median 299 ms (295–1,027); download 2.5 MB in 3.4 s and 3.9 MB in 4.0 s (about 6–8 Mbit/s effective) |
| Cloudflare AI | model listing 575 ms; provider errors in logs since 4 Dec: none recorded |
| Redis | see §4.3 |
| Worker container | idle CPU 0.5 %, memory 57 MB of a 3.7 GB Docker VM; 0 restarts since replacement |
| API container | memory 53 MB (one Render sample; CPU series empty while the service sleeps) |
| Worker readiness | before the fix 4/20 failed (median 474 ms, max 2,389 ms); after 0/20 (median 342 ms, max 467 ms) |

## 9. Comparison with Phase 2, Phase 3 and Step 4.2

| Claim from the earlier report | Earlier evidence | Production evidence now | Verdict |
|---|---|---|---|
| SQL statements per job 22 → 11 (Phase 2) | [S]/[L] | 11 statements on a real job [P] | **Confirmed in production** |
| Small-document job −47 % (7,938 → 4,183 ms) | [S], simulated delays | Production baseline small jobs: median 7,492 ms [P]. This matches the simulated "before". No small production job yet on new code. | **Not yet measurable** |
| Embedding faster with connection reuse | [S] (423 → 220 ms per call) | 281 texts: 3,692 → 2,094 ms [P] (n = 1 each) | Consistent, not conclusive |
| 1,095-chunk embedding about 12.5 s in production | [P] in Phase 3 | 10.0–12.8 s on old code [P] | Matches |
| API latency −28 % (218 → 156 ms with 5 ms delay) | [S] | Production reads median 5–6 ms in both periods [P]. The API ↔ database delay in production is far below the simulated one. | **No measurable production effect.** Real latency is already low. |
| Qdrant response −82 % bytes (Phase 3.4) | [L] | Production search median 195 ms from the PC; API-side retrieval timing unavailable | Unverified |
| Time to first token (Phase 3.6 metric) | metric added | Not collectable | **Unavailable** |
| Worker readiness flapping (Step 4.2) | 4/20 [P] | 0/20 [P] | **Improved in production** |

## 10. Production bottlenecks (by evidence)

1. **Idle database activity (cost).**
   - Measured: about 4,400 transactions per hour [P] with almost no users.
   - Known sources [C]:
     - Worker: readiness check every 15 s (240/h), outbox relay every 15 s (240/h), job-recovery sweep every 60 s (60/h or more).
     - API: readiness `SELECT 1` on Render's ~4 s health checks while awake (up to ~900/h).
   - The rest is not yet attributed (Step 4.4).
   - On Neon, any query at least every 5 minutes prevents scale-to-zero. Always-on compute at 0.25 CU is about 182 CU-hours/month, against the 100 CU-hour free limit [C]. **This blocks a ₹0 Neon cutover unless addressed.**
2. **Worker uploads and downloads from the home connection.**
   - Qdrant upsert 6.1 s for 4.16 MB (about 14.8 kB per point).
   - B2 download 3.4–4.0 s.
   - Together over half of a large job's time [P].
3. **Database round trip from the PC is about 260 ms per statement [P].**
   - The 11 statements cost 4.9 s.
   - The single 281-row chunk insert alone took 2.5 s: a large payload over a slow uplink.
4. **First job after a worker restart** pays a fresh database connection (~2 s) and the Qdrant collection check (1.3 s). These happen once per process.
5. **Login and registration about 1.5 s** (argon2 on free CPU). This is by design; it's in the security domain and not to be changed for speed.

## 11. Unavailable metrics

| Metric | Why | How it could be obtained (₹0) |
|---|---|---|
| Time to first token, LLM and RAG stage durations, AI provider errors and retries, SSE stream failures, citation counts, Qdrant latency from the API | They exist only in the API's Prometheus registry. `/metrics` returns 403 publicly (correct), and nothing scrapes or stores it. Free-plan restarts and sleeps reset it. | (a) Log one structured line per chat stream with stage timings, which Render keeps; a code change for Step 4.5 approval. (b) A one-off authorized scrape with the metrics token, run by you. |
| Endpoint p95/p99 from Render | `http-latency` metrics need a paid plan ("not allowed for plan: Hobby") | API logs already give per-endpoint durations (§4) |
| Queue waiting time | Not recorded per job | Add publish-to-claim time to the worker's performance record (code change) |
| Redis INFO (hit rate, operations, evictions) | Instance reachable only inside Render | Render metrics give CPU, memory and connections (§4.3) |
| Slow queries, mean statement time | `pg_stat_statements` not installed; installing it is a database change | Neon has it enabled by default; measure after the cutover |
| Pool acquisition wait time | No metric | Low value at current load (waiting = 0) |
| Worker CPU during jobs | Only idle snapshots | `docker stats` sampling during a job |
| Phase 2+3 latency at meaningful sample sizes | Only 135 requests and 2 jobs since deployment | Repeat this report after more real use (same scripts) |

## 12. Recommended optimization opportunities (none implemented)

In order of value, each for a separate approval:

1. **Step 4.4 (before 20 Dec): stop idle polling from keeping Neon awake.**
   - Measure the polling sources exactly.
   - Then evaluate:
     - Longer idle intervals for the outbox relay and recovery sweep when nothing is pending.
     - Readiness checks that reuse recent successful database activity instead of a new query.
     - The API's readiness `SELECT 1` cadence.
   - Verify against the 100 CU-hour budget.
   - No migration.
2. **Step 4.5: measure the Qdrant upsert payload.**
   - 14.8 kB per point is large for a 768-dimension vector (about 6–8 kB as JSON).
   - If the payload duplicates chunk text that retrieval no longer reads (Phase 3 search uses `withPayload:false`), trimming it would cut upload time.
   - Needs a compatibility check of every payload reader first.
3. **Step 4.5: log per-stream chat timings** (time to first token, retrieval, generation) as one structured line, so production AI latency becomes measurable at ₹0.
4. **Step 4.4: explain the double write per chunk** (`document_chunks` updates equal inserts), and whether the chunk insert can carry less data over the slow uplink.
5. **Worker:** record queue waiting time in the per-job performance record.
6. **No action justified:**
   - API read endpoints: already 4–6 ms.
   - Database indexes: tables too small.
   - Login hashing: security.
   - Worker memory: 170 MB peak.

---
Raw inputs (sanitized aggregates only) were kept in the session scratchpad and are not committed.
