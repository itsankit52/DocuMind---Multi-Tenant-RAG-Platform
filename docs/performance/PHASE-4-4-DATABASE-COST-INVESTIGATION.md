# DocuMind — Phase 4, Step 4.4: Database Load and Neon Cost Investigation

- **Date:** 2026-12-09
- **Production source:** `e75a6cb` (API and worker)
- **Method:** read-only. Code inspection; two read-only database samplers (`default_transaction_read_only=on`); worker logs; Neon documentation. Nothing was changed, restarted or connected to Neon.

Labels:
- **[P]** measured in production
- **[C]** calculated from code, configuration or measured counters
- **[A]** assumption
- **[D]** from Neon's documentation (fetched 2026-12-09)

## 1. Executive summary

1. **Idle activity measured now: about 1,800 transactions per hour** [P].
   - Measured over 20.5 minutes with the API asleep, at 30 per minute.
   - The worker produces about 9 per minute: readiness 4, outbox relay 4, recovery sweep 1.
   - Render's own monitoring produces about 21 per minute: short sessions by its management role, about 2 per minute.
   - Phase 4.3's figure of about 4,400 per hour was a 3-day average that includes API-awake periods and real traffic, not an idle rate.
2. **On Neon, Render's monitoring disappears, but the worker alone keeps the database awake.**
   - Its readiness check runs every 15 s and its relay every 15 s.
   - Neon suspends only after 5 minutes without activity [D]. With activity every 15 s, the compute never suspends: about **182 CU-hours/month** at 0.25 CU [C], against **100 CU-hours/month** [D].
   - **When the allowance runs out, Neon suspends the project until the next month** [D]. That would be a full outage around day 16, not just a cost.
3. **The runbook's A1 settings are safe and sufficient for the free tier.** A1 means relay and sweep every 30 min, and the worker's Docker health check on `/health/live`.
   - Projected: about **31 CU-hours/month** for the worker [C], plus API use. Light use is about 35–45 CU-hours/month [C][A].
   - Production evidence supports A1: the relay has **never republished an event** in any worker container since 4 Dec [P]. All uploads used the direct publish.
   - Phase 3.3 re-claim handles the common abandoned-job case at once, so the sweep is a rare fallback.
4. **Three small code changes would make A1 safer and deterministic** (§8). None change features, RLS or queue semantics.
   - Run relay and sweep once at worker startup and after a RabbitMQ reconnect, to catch up quickly after outages.
   - Run both in one shared tick, guaranteeing a single wake-up per interval.
   - Make the worker image's health check non-database (`/health/live`) by default.

## 2. Database activity inventory

| # | Source | File / function | Frequency | Statements / transactions each | Needed while idle? | Blocks Neon scale-to-zero? |
|---|---|---|---|---|---|---|
| 1 | Worker readiness (Docker `HEALTHCHECK`) | `src/observability/worker-server.js` (`/health/ready` → `checkDb`: `pool.query('SELECT 1')`); `Dockerfile` worker stage | every 15 s (Docker) | 1 / 1 | No. Docker does not act on unhealthy (restart policy `unless-stopped` ignores health). | **Yes** |
| 2 | Outbox relay | `src/queue/outbox.relay.js` `startOutboxRelay` → `relayPendingOutbox` | every `OUTBOX_RELAY_INTERVAL_MS` = 15 s | idle: 3 (`BEGIN`, `SELECT … FOR UPDATE SKIP LOCKED`, `COMMIT`) / 1 | Only after a failed direct publish. Never happened in production [P]. | **Yes** |
| 3 | Stale-job recovery sweep | `src/workers/job-recovery.js` `startJobRecovery` → `recoverStaleJobs` (`worker_stale_job_candidates()`) | every `JOB_RECOVERY_INTERVAL_MS` = 60 s | idle: 1 / 1. Per candidate: 1 tenant transaction (+ preamble, update, outbox, audit). | Fallback only: lost or dead-lettered messages and expired locks | **Yes** |
| 4 | Worker startup | `src/workers/document.worker.js` `start()` | once per (re)start | 1 / 1 (`SELECT current_database(), now()`) | — | No |
| 5 | Job processing | `src/workers/processor.js` | per RabbitMQ delivery (queue-driven, no polling) | 11 / 2 per successful job [P] | Real work | Only while working |
| 6 | RabbitMQ consumer | `src/queue/rabbitmq.service.js` | push delivery | 0 | — | No |
| 7 | API readiness | `src/observability/health.js` `DEFAULT_CHECKS.postgres` (`SELECT 1`), result cached `READY_CACHE_MS` = 5 s | each Render health check while the API is awake (path `/health/ready`, `render.yaml`) | 1 / 1, at most once per 5 s | While awake: correct readiness | Yes, **while the API is awake** |
| 8 | API background tasks | `src/server.js` | none (no timers touch the database; the API runs no relay or sweep) | 0 | — | No |
| 9 | API requests (auth, membership, tenant context) | middleware + `withTenantTransaction` | per user request | about 5–7 statements / 1–2 transactions per request (Phase 3.10) [C] | Real work | Only during use |
| 10 | API idle connections | `src/db/index.js` pool idle timeout 10 s | — | — | — | No (closed after 10 s) |
| 11 | Render platform monitoring | outside DocuMind (management role) | about 2 sessions per minute [P] | about 10 transactions per session [C] | — | **Not present on Neon** |

Not database activity: the rate limiter (Redis), SSE heartbeats (in memory) and Qdrant/B2/Cloudflare health checks.

## 3. Transaction accounting

### 3.1 Measured idle period [P]

20.5 minutes, 12:43–13:03 UTC, API asleep (no API connection seen).

| Activity | Per hour | Transactions each | Transactions/hour | Statements/hour | Confidence | Evidence |
|---|---|---|---|---|---|---|
| Worker readiness | 240 | 1 | 240 | 240 | High | Docker interval 15 s (image config) |
| Outbox relay | 240 | 1 | 240 | 720 | High | `outbox_events` scans +82 in 20.5 min = 240/h [P] |
| Recovery sweep | 60 | 1 | 60 | 60 | High | `document_processing_jobs` scans +20 in 20.5 min = 59/h [P] |
| **Worker subtotal** | | | **540** | **1,020** | High | |
| Render monitoring | about 120 sessions | about 10 | about 1,260 | — | Medium | short sessions of the management role seen every ~30 s [P]; transaction remainder [C] |
| **Measured total** | | | **2,117 (about 1,800 base + spikes)** | | | `pg_stat_database` delta, own snapshots subtracted [P] |

Per-minute series: 30 transactions in most minutes [P]. Single spikes reached 39–110, likely Render maintenance or monitoring.

**Connections:**
- 23 different worker connections opened in 20.5 minutes [P], about 67 per hour.
- When relay and readiness overlap, a second connection opens and closes again after the 30 s idle timeout. Each costs a TLS handshake (about 2 s from the PC) but no extra transactions.

**Active compute time:** Render's database is not metered by compute time. On Neon, any of the above every 15 s keeps the compute permanently active (§6).

### 3.2 Reconciliation with Phase 4.3's figure of about 4,400 per hour
- That figure was `pg_stat_database` since the database restart on 6 Dec divided by elapsed time: a **3-day average**, not an idle rate.
- Of it, about 1,800/h is the idle base above [P]. The rest comes from:
  - API-awake periods: readiness up to 720/h plus requests [C].
  - Real traffic: 1,835 logged requests and 29 jobs over 5 days [P].
  - Today's audit sessions.
- The remainder **cannot be split exactly** without per-statement statistics (`pg_stat_statements` is not installed). It doesn't affect the Neon conclusion, because the dominant idle sources are identified and measured.

## 4. Worker polling analysis

### 4.1 Current settings (image defaults; none set in the production environment [P])
| Setting | Value | Effect |
|---|---|---|
| `OUTBOX_RELAY_INTERVAL_MS` | 15,000 | 240 transactions/h |
| `JOB_RECOVERY_INTERVAL_MS` | 60,000 | 60 transactions/h |
| Docker health check | `/health/ready` every 15 s (Dockerfile) | 240 transactions/h |
| `DB_POOL_IDLE_TIMEOUT_MS` (worker) | 30,000 (Phase 4.2) | idle connections close after 30 s |
| `JOB_LOCK_TIMEOUT_MINUTES` | 30 | a job counts as abandoned after 30 min |

### 4.2 Is `OUTBOX_RELAY_INTERVAL_MS=1800000` safe?
- **Role of the relay:** republishing upload or reprocess events whose direct publish failed (broker down, or API crash between commit and publish). A duplicate delivery is harmless, because `claimJob` lets exactly one delivery process a job.
- **Production evidence [P]:**
  - 0 republished events across all 5 worker containers since 4 Dec.
  - The API never logged "Direct RabbitMQ publish failed".
  - The 1,956 "relay run failed" lines were database-outage periods (home IP not on the allow list), not publish failures.
- **Cost of 30 min:** an upload whose direct publish failed waits up to 30 min plus the 30 s minimum age, instead of about 45 s. Nothing is lost; the event stays `pending` in PostgreSQL.
- **Verdict: safe.**
  - The delay applies only to an already-failed path.
  - It's shortened by recommendation R1: relay at startup and after a reconnect, where most such failures cluster.

### 4.3 Is `JOB_RECOVERY_INTERVAL_MS=1800000` safe?
- **The sweep handles** jobs abandoned with no redelivery, i.e. the message was acked, lost or dead-lettered, and stale `pending`/`queued`/`retrying` jobs. It acts only after the 30-minute lock timeout.
- **Phase 3.3** already re-claims a job **at once** on broker redelivery (worker stopped, crashed or lost its connection) [C], with tests. That's the common case.
- **Cost of 30 min:** the worst-case recovery for the rare case goes from about 31 to about 60 minutes. Attempts and limits, `FOR UPDATE SKIP LOCKED`, RLS and the per-job tenant transaction are unchanged.
- Production evidence [P]: 0 recoveries were ever needed. The 490 "sweep failed" lines were the same database outages.
- **Verdict: safe**, with R1 (sweep at startup) shortening recovery after a worker restart.

### 4.4 Can the worker avoid idle polling altogether?
- **Processing is already queue-driven:** RabbitMQ pushes deliveries and nothing polls for work [C].
- **The relay and sweep cannot be event-driven without a new mechanism:**
  - The worker can't know about a `pending` outbox row without reading PostgreSQL.
  - `LISTEN/NOTIFY` would hold a connection open, which is unsafe for scale-to-zero (unknown on Neon [D]).
  - So long intervals plus catch-up runs at startup and reconnect (R1) are the proportionate design.
  - Activity-aware adaptive polling (fast after recent work, slow when idle) was considered and **not recommended**: complexity without evidence of need, since the relay has never been needed.
- **Readiness:** an active database probe every 15 s is incompatible with scale-to-zero, whatever its timeout. Moving Docker's health check to `/health/live` (A1 / R3) keeps:
  - Liveness monitoring by Docker.
  - `/health/ready` for on-demand checks, including its rate-limited failure log (Phase 4.2).
  - Database failures visible in job and relay errors.
  - What it loses: Docker's "unhealthy" status no longer reflects the database. Docker never acted on it anyway.

## 5. API idle activity analysis

- **No timers:** the API process has no timers that touch the database, and no relay or sweep (`src/server.js`) [C].
- **When the API is asleep** (Render free plan: after 15 min without inbound traffic), it makes **no** database activity. Confirmed: no API connection during the 20.5-minute measurement [P].
- **While awake**, Render's health check calls `/health/ready`. The PostgreSQL `SELECT 1` runs at most once per 5 s: at most 720 transactions/h [C]. So the database stays awake for each usage session plus about 15 minutes of API idle, plus Neon's 5 minutes.
- **Idle connections:** the API pool closes them after 10 s, and the worker's after 30 s, so neither holds connections while idle.
  - Neon's documentation doesn't say whether an idle open connection blocks suspension [D: not found].
  - The current timeouts make the question moot.
- **Changing the API readiness check is not recommended:**
  - Caching the PostgreSQL result longer than 5 minutes would let Neon sleep while the API is awake, but readiness would then report a database state up to 5 minutes old.
  - Saving: at most 20 minutes of compute per usage session. Not worth weakening readiness accuracy now.

## 6. Neon CU-hour projection

Inputs:
- [D] 100 CU-hours/month per project; suspend after 5 minutes of inactivity (fixed on Free); suspended computes accrue nothing; exhausting the allowance suspends the project until the next billing period; reactivation takes a few hundred milliseconds.
- [A] Minimum compute 0.25 CU, autoscaling not raised by this load; 730 hours/month.

| Scenario | Database wake-ups | Active time | CU-hours/month |
|---|---|---|---|
| **Current settings** (relay 15 s, readiness 15 s, sweep 60 s) | never suspends | 730 h | **about 182** [C], exhausted around **day 16** → project suspended |
| Only intervals at 30 min, Docker health still `/health/ready` | readiness every 15 s keeps it awake | 730 h | about 182 [C] (A1 needs both parts) |
| **A1** (relay + sweep 30 min, Docker health `/health/live`), loops aligned | 48/day | about 48 × 5.1 min = 4.1 h/day | **about 31** [C] |
| A1, loops not aligned (2 wakes per interval) | 96/day | about 8.2 h/day | about 62 [C] |
| API use, per hour of active use | — | use + about 20 min (15 API idle + 5 Neon) | about 0.33 per session-hour [C] |
| **A1 + light use** (1–2 sessions per day, about 30 min each) | | | **about 35–45** [C][A] |
| A1 headroom | | | about 270 hours/month of API-awake time before 100 [C] |

**Alignment today:** the relay and the sweep are started one after the other in `run()`, so their timers currently fire together [C]. This isn't guaranteed if either start moves (e.g. behind a reconnect). Hence R2.

**Cold-start effects:**
- The first query after a suspension pays Neon reactivation (a few hundred ms [D]) plus a new TLS connection (about 2 s from the worker PC today [P]).
- That affects only the first relay or sweep tick, or the first upload after idle. Uploads are already asynchronous, so users don't wait on it.
- The API's first request after both API sleep and Neon suspension pays Render's cold start plus Neon reactivation.

**Connection churn:** A1 reduces it. Connections are opened per wake-up (2 per hour) instead of about 67 per hour today.

## 7. Root causes

1. Worker background loops were sized for responsiveness (15 s / 60 s) on an always-on database, not for a database billed by active time.
2. The worker image's Docker health check queries PostgreSQL every 15 s. It costs 240 transactions/h and is the single biggest blocker of scale-to-zero, because Docker never acts on it.
3. The loops have no catch-up runs at startup or reconnect. That's why shortening their intervals was the only way to recover quickly after outages.

## 8. Recommended optimizations (none implemented)

| ID | Change | Type | Why |
|---|---|---|---|
| **A1** (existing runbook decision) | `OUTBOX_RELAY_INTERVAL_MS=1800000`, `JOB_RECOVERY_INTERVAL_MS=1800000`, worker Docker health `/health/live` every 30 s | Environment and container flags on the **Neon** worker only (runbook §9b) | Brings the worker from about 182 to about 31 CU-h/month |
| **R1** | Run the relay and the sweep once immediately at worker start and after every successful RabbitMQ (re)connect, then on the interval | Code (`src/worker.js`) | Restores fast catch-up after outages, which is when relay and sweep matter, without idle cost |
| **R2** | One shared maintenance tick that runs relay, then sweep, sequentially, at one interval (`max(relay, recovery)` cadence logic kept configurable) | Code (`src/worker.js`, small helper) | Guarantees one database wake per interval (31 rather than 62 CU-h) |
| **R3** | Worker Dockerfile `HEALTHCHECK` → `/health/live` (interval 30 s) | Code (`backend/Dockerfile`) | Makes A1's health part the default, so a future container can't silently bring back the 15 s database probe |
| R4 (optional) | Document the cost model in `.env.example` (relay and sweep intervals, Neon note) | Docs | Prevents regressions |
| Not recommended | Disabling readiness or recovery; caching API readiness more than 5 min; adaptive polling; `LISTEN/NOTIFY` | — | Weakens reliability or adds complexity without evidence |

Defaults: keep the code defaults (15 s / 60 s) unless you decide otherwise. A1 sets the Neon values explicitly, as the runbook already does. Changing the defaults to 30 min is an alternative, but it would also slow the local development stack.

## 9. Risks and trade-offs

| Risk | Impact | Mitigation |
|---|---|---|
| Failed direct publish waits up to 30 min | That upload starts later; nothing lost | R1 catch-up at startup and reconnect; rare (0 events in production) |
| Abandoned job with lost message waits up to about 60 min | Rare; the document stays `processing` longer | Phase 3.3 re-claim covers redelivery at once; R1 sweep at startup |
| Docker "healthy" no longer reflects database reachability | Docker never acted on it | `/health/ready` remains; Phase 4.2 rate-limited failure log; job errors |
| Loops drift apart | Up to double the wake-ups (about 62 CU-h) | R2 |
| Neon idle-connection behaviour undocumented | Could keep the compute awake if pooled connections lingered | Pool idle timeouts 10 s / 30 s already close them; verify in the Neon console after cutover |
| Allowance exhausted anyway (heavy use) | Project suspended until next month | Runbook next-day check: more than 3 CU-h/day means investigate. Add a mid-month usage check. |
| Cold start on first query after idle | Hundreds of ms (Neon) + about 2 s TLS from the PC | Asynchronous paths only; API cold start already exists on Render |

RabbitMQ durability, retries (TTL queue, no database polling), idempotency (`claimJob`), RLS/FORCE RLS and the transaction-local tenant context are **unchanged by all recommendations**.

## 10. Expected cost reduction

| | Transactions/hour idle | Neon CU-hours/month |
|---|---|---|
| Today (worker only, excluding Render monitoring) | 540 [P] | about 182 [C] |
| A1 alone | about 4 (2 ticks × 1 transaction each; readiness removed) [C] | about 31 (aligned) to 62 (drifted) [C] |
| A1 + R1 + R2 + R3 | about 4 [C] | about 31 guaranteed + API use [C] |

## 11. Required tests (when implementing)

1. **Unit tests:**
   - R1: relay and sweep run once at start and after a reconnect, then only on the interval.
   - R2: one tick runs both sequentially; overlap guard; stop() clears it.
2. **Existing suites:** `tests/processing/job_recovery.test.js`, outbox relay tests, `tests/queue/rabbitmq_reliability.test.js`, `tests/processing/worker_p33_reclaim.test.js`, `tests/observability/worker_server.test.js`.
3. **Local idle measurement** (`documind_test`): run the worker with A1 values for 10 min; `pg_stat_database` delta should be about 1 transaction per tick plus startup. Compare with the default settings.
4. **Dockerfile:** the built image's `HEALTHCHECK` targets `/health/live`; the container becomes healthy without database access.
5. Full backend suite, one file at a time, memory-gated.

## 12. Separate production deployment plan (each step needs approval)

1. **Before 20 Dec**, if R1–R3 are approved:
   - Implement and test, then commit and push.
   - Build the worker image.
   - Replace the Render-database worker container (current procedure, stop timeout 30 s). Without A1, Render's database isn't billed by compute.
   - Verify: health, one upload, logs show startup relay and sweep runs.
2. **On 20 Dec (runbook §9b):** start the Neon worker container with A1 (`OUTBOX_RELAY_INTERVAL_MS=1800000`, `JOB_RECOVERY_INTERVAL_MS=1800000`; health check `/health/live` 30 s, which is redundant once R3 is in the image).
3. **Verification after cutover:**
   - Neon console usage: below 1.5 CU-h/day on idle days.
   - Database state: suspended between ticks.
   - Relay and sweep ran at startup.
   - The runbook's 11:20 IST outbox-drain check still holds: earlier with R1, because the relay runs at startup.
4. **Rollback:** restore the previous worker container (runbook R2). The intervals are environment-only and reversible.
5. Nothing on the API changes.

---
Measurement scripts and raw outputs (counters only) are in the session scratchpad and are not committed.
