# Phase 4.4 — Worker Maintenance Scheduler: Reliability Review (R1/R2/R3)

**Date:** 2026-12-09
**Scope:** read-only review of the uncommitted R1/R2/R3 implementation (`backend/src/workers/maintenance-scheduler.js`, `backend/src/worker.js`, worker `HEALTHCHECK` in `backend/Dockerfile`) before any production deployment.
**Nothing was changed by this review:** no code, environment variables, services, databases or existing reports.

**Labels**

- **[P]** measured in production (earlier phases: Phase 4.3 and the Phase 4.4 cost investigation).
- **[L]** measured locally (test stack, `documind_test`).
- **[C]** calculated from code and documented parameters.
- **[D]** from Neon's public documentation, as recorded in `PHASE-4-4-DATABASE-COST-INVESTIGATION.md`.
- **[A]** assumption.
- **[U]** unknown or not verifiable without production measurement.

No result in sections 1–6 is a measurement of the new scheduler in production; they were written before deployment. Section 0 records what happened afterwards.

---

## 0. Status update (2026-12-09, after the review)

Sections 1–6 are kept as written at review time. Since then:

**Fixes implemented, tested and committed**

| Item | Fix | Commit | Tests [L] |
|---|---|---|---|
| **R-1** backlog larger than one batch | While a batch comes back full, the relay and the sweep each fetch further batches in the same run, up to 10 per task (500 items); any remainder continues in one follow-up run 35 s later. Draining stops at shutdown | `2a29666` | Unit (drain, cap, stop) and integration: 120 events relayed in one run, each published once; 7 stale jobs recovered in one run; cap + follow-up |
| **R-2** hung publish blocks the run | Each relay publish waits at most 15 s for the broker confirm (`PUBLISH_TIMEOUT_MS`). On timeout the batch stops, unsent events stay `pending`, the transaction commits, and the sweep still runs. A late confirm leads to at most a duplicate publish, absorbed by the job claim | `2a29666` | Integration with a simulated stalled broker: relay returns within the limit, no transaction left open, sweep still recovers jobs |
| **R-3** events under 30 s old at a reconnect | A startup or reconnect run always schedules the single follow-up run (35 s), which relays them. The follow-up does not chain; interval runs are unchanged | `e44f743` | Unit (follow-up scheduling, no chain) and integration (event too young for the reconnect run is relayed by the follow-up) |

Mutation checks: disabling each fix makes its new tests fail.

**Full backend suite [L]:** 72 of 72 files, 1,299 passed, 0 failed, 31 skipped (the usual live-Cloudflare and runtime-role skips). This was run across three sequential runs on the same code, because of local memory limits; it was not one uninterrupted pass. The R-3 commit was verified with the focused maintenance tests (51 passed).

**Deployed to production** (with approval)

| Component | Version | Notes |
|---|---|---|
| Worker | image `documind-worker:phase4.4-e44f743`, built from `e44f743` | Same container settings as before, plus `WORKER_MAINTENANCE_INTERVAL_MS=300000` (5 min), the recommendation in §6 while production uses Render PostgreSQL. Health check `/health/live` every 30 s. Previous container kept as `documind-render-worker-prev-phase42` |
| API (Render auto-deploy on push) | `e44f743` | No API behaviour change |

**Production observations [P]** (single samples, an idle system):

| Run | Time (UTC) | Duration | Relayed | Recovered |
|---|---|---|---|---|
| Startup | 16:49:18 | 1.1 s | 0 | 0 |
| Follow-up | 16:49:57 | 3.3 s | 0 | 0 |
| First interval run | 16:54:20 | 3.3 s | 0 | 0 |

- `/health/ready`: `rabbitmq_consumer: up`, `postgres: up`. Docker health passing, 0 restarts.
- The old container shut down cleanly (exit 0, "Worker stopped cleanly").
- No new warnings; the PostgreSQL SSL-mode notice and PDF polyfill warnings also appeared on the old worker.
- Database activity and cost after the change have **not** been measured. No saving is claimed.

**Still open**

| Item | Status |
|---|---|
| **R-4** API-side publish failure does not trigger an early worker run | Accepted for now: bounded by the 5-minute interval. Moved to Phase 4.6 |
| API direct publish has no time limit (a stalled broker would hang upload/reprocess requests) | Found during the handoff review; pre-existing; moved to Phase 4.6 |
| After a publish timeout the broker channel is not reset (each later run waits up to 15 s until the connection drops) | Low; Phase 4.6 |
| R-5, R-6 (§3.3) | Unchanged, low |
| Passive "last successful maintenance run" monitoring signal (§4.2) | Not implemented |
| End-to-end upload through the new worker | Pending a manual check by the account owner |
| Neon cut-over | Set the interval back to 30 min (§6) |

---

## 1. Summary

| Question | Answer |
|---|---|
| Is 5 minutes a better balance than 30? | **No, on Neon.** Neon suspends only after 5 minutes of inactivity [D], so a 5-minute tick keeps the compute running almost permanently: about 182 CU-h/month [C], above the 100 CU-h Free allowance [D]. That ends with the project suspended until the next month, which is a far worse reliability outcome than a 30-minute recovery delay. **On the current Render PostgreSQL**, cost is flat, and a shorter interval (5 min) costs nothing and gives faster recovery. |
| Recommended interval | **30 min (the code default) for Neon. 5 min while production stays on Render PostgreSQL.** Both are configuration only (`WORKER_MAINTENANCE_INTERVAL_MS`). |
| Can jobs be lost? | **No path to permanent loss was found.** Every unpublished event stays `pending` in the outbox, and every abandoned job is eventually requeued or marked `failed` (visible, with Retry). |
| Can jobs wait longer than expected? | **Yes, in four cases** (§3.3): a backlog over 50 events or jobs per run, a hung broker publish blocking the shared run, events younger than 30 s at a reconnect run, and API-side publish failures that never trigger a worker reconnect. |
| Database monitoring | After R3, the worker makes **no periodic database probe**. Failure is detected by the API readiness check while the API is awake (seconds), by real job traffic (immediately), or by the next maintenance run (≤ interval). A passive "last successful maintenance run" signal is recommended (§4). |
| Deployment readiness | **Ready to deploy with conditions** (§6): choose the interval for the database actually in use, and fix two low-effort items before the Neon cut-over (publish timeout and backlog drain). |

---

## 2. Maintenance interval evaluation

### 2.1 What one maintenance run costs [C]

| Step | Database work |
|---|---|
| Outbox relay | 1 transaction: `BEGIN`, `SELECT … FOR UPDATE SKIP LOCKED`, `COMMIT` (plus one `UPDATE` per event) |
| Stale-job sweep | 1 autocommit query (`worker_stale_job_candidates()`), plus one tenant transaction per candidate |
| Connection | Usually a new connection per run: the worker pool closes idle clients after 30 s (`DB_POOL_IDLE_TIMEOUT_MS` default, Phase 4.2) and has no minimum size |

An idle run is **2 transactions, 4 statements, 1 connection** [C]. One idle run took 41 ms on the local test stack [L]. Neon (or Render) latency will differ [U].

### 2.2 Recovery delays per interval [C]

The definitions used:

- **Direct-publish recovery:** the API committed the job and its outbox event, but its publish to RabbitMQ failed. The relay republishes events older than 30 s. Worst case: the event becomes eligible just after a run, so the next run picks it up one interval later.
- **Abandoned-job recovery (sweep path):** a job whose message is gone (see §3.2 for when this happens). The sweep only takes jobs whose lock or last update is older than `JOB_LOCK_TIMEOUT_MINUTES` (30 min). The worst case is therefore 30 min + one interval, plus the 35 s follow-up that relays the new event.
- **Not affected by the interval:** a worker crash mid-job. RabbitMQ redelivers the unacked message when the consumer returns, and Phase 3.3 re-claims the job at once if no live transaction holds its row.

| Interval | Max direct-publish delay | Max abandoned-job delay (sweep path) | Per 50-item batch beyond the first |
|---|---|---|---|
| Before R2 (relay 15 s, sweep 60 s) | ≈ 45 s | ≈ 31.6 min | + 15 s / + 1 min |
| **5 min** | ≈ 5 min | ≈ 35.6 min | + 5 min |
| **10 min** | ≈ 10 min | ≈ 40.6 min | + 10 min |
| **15 min** | ≈ 15 min | ≈ 45.6 min | + 15 min |
| **30 min** | ≈ 30 min | ≈ 60.6 min | + 30 min |

**Context [P]:** in the measured production history, the outbox relay **never** republished an event. Every "relay run failed" or "sweep failed" line came from database-outage periods (Phase 4.4 cost investigation). Direct-publish failures have therefore not occurred in practice so far. The frequency of sweep recoveries in production was not measured [U].

### 2.3 Startup and reconnect behaviour (all intervals) [C][L]

- **Startup:** relay and sweep run as soon as the consumer is up. Verified locally with the real worker process and the Docker image [L].
  - The startup sweep only recovers jobs whose lock had **already expired**: a worker that was down for more than 30 minutes.
  - A job abandoned by a crash just before the restart is handled by broker redelivery (Phase 3.3), not by the startup sweep.
- **Reconnect:** when the worker's own RabbitMQ connection closes and reconnects, the run repeats. Verified locally by closing the connection through the management API [L].
- **Overlap:** events during a run are merged into one extra run. Interval ticks during a run are skipped.
- **The interval is anchored to process start.** Startup, reconnect and follow-up runs do not reset it, so a reconnect shortly before a tick causes two database wake-ups close together. This is minor.

### 2.4 Database activity and Neon CU-hours per interval

Neon facts [D]:

- 0.25 CU minimum compute.
- Suspends after 5 minutes without activity (fixed on Free).
- No charge while suspended.
- 100 CU-h/month allowance; when it is exhausted, the project is suspended until the next billing period.

Each wake-up therefore costs about 5 minutes of compute, whatever the query time. The fraction of time active is about min(1, 5 / interval) [C].

| Interval | Worker maintenance transactions/h [C] | Worker health check [C] | Neon compute (worker only) [C] | With light API use (§5) [C][A] |
|---|---|---|---|---|
| Before (15 s / 60 s / `/health/ready` 15 s) | 540 [P] | 240 of the 540 [P] | never suspends: **≈ 182 CU-h** | exhausted ≈ day 16 |
| **5 min** | 24 | 0 (`/health/live`) | ≈ 100 % active: **≈ 182 CU-h** | exhausted ≈ day 16 |
| **10 min** | 12 | 0 | ≈ 50 %: **≈ 91 CU-h** | ≈ 95–105: at or over the limit |
| **15 min** | 8 | 0 | ≈ 33 %: **≈ 61 CU-h** | ≈ 65–75 |
| **30 min** | 4 | 0 | ≈ 17 %: **≈ 30 CU-h** | ≈ 35–45 |

These figures are projections only. The CU-hour effect of R1–R3 has not been measured on Neon or anywhere else, and no saving is claimed.

### 2.5 Is 5 minutes a better balance than 30?

- **On Neon: no.**
  - A 5-minute interval matches Neon's suspend window, so the compute almost never sleeps. It costs the same as before R2 (≈ 182 CU-h) and still exhausts the allowance.
  - Exhaustion suspends the whole project, API included, for the rest of the month. Faster job recovery cannot compensate for that.
  - **10 minutes** is too close to the limit.
  - **15 minutes** is the shortest interval with real headroom, but that headroom shrinks with any growth in API use.
  - **30 minutes** keeps the most margin. It costs a longer recovery delay in two rare paths (failed direct publish, which has never happened [P], and lost messages); normal processing and crash re-claims are unaffected.
- **On Render PostgreSQL (current production): yes.** There is no CU billing there, so a 5-minute interval is free and recovers 6× faster than 30. Even the old 15 s / 60 s loops cost nothing extra there.

---

## 3. Job recovery safety

### 3.1 Mechanisms inspected

| Mechanism | Behaviour (code) | Assessment |
|---|---|---|
| Outbox write | Upload/reprocess writes the job and an outbox event in one transaction. The API then publishes directly and marks it published (`document.service.js:204`, `:339`) | Event is durable before any publish; a failed publish leaves it `pending` |
| Outbox relay | Events `pending` and older than 30 s, oldest first, `LIMIT 50`, `FOR UPDATE SKIP LOCKED`. Each publish waits for a broker confirm before `markPublished`. It stops at the first failed publish; the rest stay pending | At-least-once. A crash between confirm and `COMMIT` republishes once more, which `claimJob` absorbs |
| Publishing | Confirm channel, `persistent: true`, `waitForConfirms()` | Not marked published until the broker has accepted it. **No timeout** (see R-2) |
| Ack / nack | `prefetch 1`. Ack after processing. Permanent failures are marked `failed` and dead-lettered. Transient failures publish to the retry queue first, then ack. A failed retry publish means `nack(requeue)` | No ack before the outcome is durable |
| Retry on a closed channel | `republish` does nothing when the delivery channel is closed (`rabbitmq.service.js:256`) | Safe: the broker returns the unacked delivery to the queue and redelivers it |
| Claim | Conditional `UPDATE` (pending/queued/retrying, or `processing` with an expired lock). On redelivery, Phase 3.3 re-claims a `processing` job whose row lock is free | Exactly one delivery processes a job; duplicates are acked |
| Lock expiry | The processor holds the job row for the whole run. The sweep re-checks staleness under `FOR UPDATE SKIP LOCKED` | A slow live job is never recovered, even beyond 30 min |
| Stale-job sweep | Candidates via SECURITY DEFINER (ids only). Each job is handled in its own tenant transaction (RLS). Outcomes: requeue via outbox, `failed` at `max_attempts`, or `failed` if superseded | Tenant isolation preserved; verified [L] (integration test: recovered event keeps its own organization) |
| Shared scheduler | One run at a time per process. Interval ticks during a run are skipped; triggers during a run are merged into one extra run. A failing task does not stop the other. `stop()` waits for the running task | Verified by 18 unit, 5 integration and 3 process tests [L] |
| Several workers | Row locks make runs in different processes safe | Verified [L]: 3 simultaneous runs published each event once and recovered each job once |

### 3.2 When the sweep is the only safety net [C]

1. **Lost or dead-lettered message for a live job.** Example: lookup failures exhaust `JOB_LOOKUP_MAX_ATTEMPTS` and the message is dead-lettered while the job stays `queued`. The sweep requeues it 30 min + up to one interval later.
2. **Duplicate acked while the row was still locked.** The worker loses its broker connection mid-job. The redelivery arrives while the original run still holds the row, so it is acked as "already in progress". If that run then fails transiently, its retry publish is skipped because the channel is gone. The job stays `retrying` with no message, and the sweep requeues it.
3. **Worker down for longer than the lock timeout.** The startup sweep recovers the job at once (the lock has already expired).
4. **Message waits in the queue for more than 30 minutes** (deep backlog). The sweep treats the job as lost and requeues a duplicate. The claim prevents double processing. This is pre-existing behaviour and unchanged.

### 3.3 Where jobs can wait longer than expected (R-1, R-2, R-3 since fixed, see §0)

| # | Scenario | Effect | Severity |
|---|---|---|---|
| **R-1** | **Backlog larger than one batch.** The relay and sweep take at most 50 items per run, and a full batch does not trigger an immediate extra run | N events take ⌈N/50⌉ intervals. Example: 200 failed publishes take about 2 h at 30 min, versus 1 min with the old 15 s relay [C] | **Medium.** Rare (needs a broker outage during bulk upload), but the delay grows with the interval |
| **R-2** | **Hung publish blocks the whole run.** `publish()` waits for `waitForConfirms()` with no timeout. A broker that stalls without closing the connection (for example under memory-alarm flow control) keeps the relay waiting while holding a database transaction open. The sweep runs after the relay in the same run, and later ticks are skipped while a run is in progress | Sweep and later runs stall until the connection closes. Before R2 the sweep had its own timer and kept running. The open transaction also keeps the connection, and Neon, active | **Medium.** Low probability, but R2 introduced the coupling |
| **R-3** | **Reconnect run sees events younger than 30 s.** Events whose publish failed in the 30 s before the reconnect are too young for the immediate run, and no follow-up is scheduled for them | Up to one full interval of delay | **Low** |
| **R-4** | **API-side publish failure, worker unaffected.** The API (Render) and the worker (separate host) use separate broker connections. If only the API's publish fails, no reconnect trigger fires in the worker | Waits for the next interval (§2.2) | **Low–medium.** Depends on interval |
| R-5 | A per-candidate error ends the sweep | Remaining candidates wait one interval. Unchanged from before | Low |
| R-6 | No trigger when the database (rather than RabbitMQ) recovers | Failed runs during a database outage wait for the next interval. The API could not write new events during the outage either | Low |

**No scenario of permanent loss was found.** Every unpublished event persists as `pending`, and every job not `completed` or `failed` is eventually re-checked by the sweep. A permanently failed job is marked `failed` (with a document status the UI shows and can retry) and its message is kept in the DLQ.

### 3.4 Recommended fixes (status at review time; R-1, R-2 and R-3 have since been implemented, see §0)

| Fix | Addresses | Effort |
|---|---|---|
| Rerun the relay immediately while a run republished a full batch (50), and likewise for the sweep, with a cap per run | R-1 | Small: `followUpIf` style, scheduler already supports it |
| Time-limit `publish()` (for example 10–15 s on `waitForConfirms`), or give each maintenance task a time limit, so a stalled broker cannot block the sweep or hold a transaction open | R-2 | Small |
| After a startup or reconnect run, schedule the existing follow-up (35 s) when the relay found the broker had just returned | R-3 | Trivial |
| R-4: accept, or choose a shorter interval where cost allows (Render) | R-4 | Configuration only |

---

## 4. Database monitoring without frequent queries

### 4.1 What detects a database failure today (after R3)

| Mechanism | Queries the database? | Detects failure within | Notes |
|---|---|---|---|
| Worker Docker `HEALTHCHECK` (`/health/live`) | No | **Never** detects database failure (by design) | Liveness only. Docker never acted on "unhealthy" anyway (restart policy `unless-stopped`) |
| Worker `/health/ready` (on demand) | Yes, `SELECT 1` with a 5 s timeout | Immediately, when called | Semantics unchanged (consuming and database reachable). Nothing calls it periodically now |
| API `/health/ready` (Render health check) | Yes, result cached 5 s | ≈ 5–15 s, **only while the API is awake** | Render health checks the API while it runs; the API sleeps after 15 min without traffic (measured: no API database activity while asleep [P]) |
| Real job processing | Yes (its own work) | Immediately on the next job | Lookup errors retry and are eventually dead-lettered; logged |
| Maintenance run | Yes (its own work) | ≤ one interval (30 min default) | Logged as "Outbox relay run failed" / "Stale-job recovery sweep failed"; `worker.maintenance.run` shows `relayed: null` / `recovered: null` |
| Pool `error` events | No (passive) | When an open connection drops | Usually no connection is open while idle (30 s idle timeout) |
| Worker `/metrics` | No (RabbitMQ queue depths only) | — | No production scraper is known to be configured [U] |
| Neon or Render consoles | No | Provider-side | Whether Neon's own monitoring wakes the compute is undocumented here [U] |

**Bottom line:** while the system is idle and the API asleep, a database outage is first noticed at the next maintenance run (≤ 30 min) or when a user's request wakes the API, whichever comes first. That is the cost of letting the database sleep: with scale-to-zero there is no fully idle way to prove the database is up.

### 4.2 Recommendation

- **Keep the semantics:** `/health/live` = process alive (Docker); `/health/ready` = consuming and database reachable, run on demand with a real query. Never cache readiness for more than a few seconds (Phase 4.4 investigation).
- **Add a passive signal** (future code change, needs approval): record the time of the last successful maintenance run and the last database error, both without extra queries. Expose them in `/metrics` (for example a last-success timestamp gauge) and in the `/health/ready` body as information only. An alert on "no successful run for more than 2 × interval" then detects database or broker failure within about 60 min at the 30-min default, at zero extra database cost.
- **Do not add** an external uptime monitor that calls `/health/ready` on a schedule shorter than Neon's 5-minute window. It would undo R2/R3 on Neon.

---

## 5. Neon activity by source (idle system)

| Source | Before R1–R3 | After R1–R3 (30 min) | Notes |
|---|---|---|---|
| Worker outbox relay | 240 tx/h [P] | 2 runs/h, shared tick [C] | Plus a startup or reconnect run when they happen |
| Worker stale-job sweep | 60 tx/h [P] | in the same 2 runs/h [C] | One wake-up per run, not two (R2) |
| Worker Docker health check | 240 tx/h [P] | 0 [C] | R3 |
| Worker `/health/ready` | — | on demand only | |
| API readiness | up to 720 tx/h while awake [C]; 0 while asleep [P] | unchanged | Render: awake = active use + about 15 min |
| Render database monitoring | ≈ 1,260 tx/h [P] (role `postgres`) | — | Belongs to Render's managed PostgreSQL. Expected **not** to exist on Neon [A] |
| Idle connections | — | none expected | Worker pool closes idle clients after 30 s, API after 10 s; pool minimum 0; TCP keepalive sends no queries. Whether an open idle connection would block Neon suspend is undocumented [U] |

**API use estimate [C][A]:** two 30-minute sessions per day, each followed by about 15 min Render idle and 5 min Neon idle, is about 100 min/day of compute. That is about 50 h/month × 0.25 CU ≈ 12.5 CU-h, partly overlapping worker wake-ups. Total at 30 min ≈ 35–45 CU-h/month [C].

**Scale-to-zero compatibility:**

- 30 min: compatible, suspended about 83 % of idle time [C].
- 15 min: suspended about 67 %.
- 10 min: about 50 %.
- 5 min: effectively never suspended.

None of these is measured; confirm on Neon with the runbook's next-day check (below 1.5 CU-h/day idle, database shown suspended between ticks).

---

## 6. Recommendations

| Area | Recommendation |
|---|---|
| **Maintenance interval** | Keep the **30-minute** code default for Neon. While production stays on **Render PostgreSQL**, set `WORKER_MAINTENANCE_INTERVAL_MS=300000` (5 min) on the worker: no CU cost there, 6× faster recovery. Change back to 30 min at the Neon cut-over. Do not use 5 or 10 min on Neon. Use 15 min only if measured CU-h after migration shows more than 40 % headroom. |
| **Job recovery reliability** | No loss path found. Before the Neon cut-over, fix **R-2** (publish timeout) and **R-1** (drain full batches); optionally R-3. All small and in the scheduler or publish path; none changes the claim, retry or RLS logic. |
| **Database monitoring** | Keep `/health/live` for Docker (R3) and on-demand `/health/ready`. Add a passive "last successful maintenance run" metric and alert (2 × interval). Rely on API readiness while the API is awake. |
| **Deployment readiness** | **Ready to deploy after approval**, with these conditions: (1) choose the interval for the database actually in use; deploying with the 30-min default on Render PostgreSQL slows the two rare recovery paths for no cost benefit; (2) deploy as an image built from a reviewed commit, keeping the current container for rollback, as in previous phases; (3) the old `OUTBOX_RELAY_INTERVAL_MS` / `JOB_RECOVERY_INTERVAL_MS` settings are ignored after deployment, and the runbook's A1 values become redundant; (4) R-1/R-2 fixes before the Neon cut-over, not necessarily before this deployment. |

### Evidence

- **[L]** Full backend suite with R1–R3: 1,287 passed, 0 failed, 31 skipped (72 files), on `documind_test` with test queues.
- **[L]** New tests: 18 scheduler unit tests, 5 integration tests on the test database and queues, and 3 tests with the real worker process (startup run, reconnect run, image health checks). A mutation check showed the process test fails without the R1 trigger.
- **[L]** Local image: `HEALTHCHECK` = `/health/live` every 30 s. The container became healthy in about 10 s; the startup maintenance run took 41 ms; `docker stop` gave exit 0 with "Worker stopped cleanly".
- **[P]** Pre-change production figures are from `PHASE-4-3-PRODUCTION-BENCHMARK-REPORT.md` and `PHASE-4-4-DATABASE-COST-INVESTIGATION.md`.
- **[U]** Nothing in this report was measured in production after R1–R3; no production cost or reliability improvement is claimed.
