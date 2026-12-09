# DocuMind — Production Worker Restart Incident Report

- **Prepared:** 2026-12-07, about 04:45 UTC (10:15 IST)
- **Scope:** container `documind-render-worker` (image `documind-worker:render`), running on the home Windows PC.
- **Method:** read-only. The evidence is:
  - `docker inspect`, `docker logs`, `docker stats`;
  - Docker Desktop host logs;
  - the Windows System event log and `powercfg` queries;
  - HTTP GETs to the worker's own `/health/ready` and `/metrics` inside the container;
  - DNS lookups and TCP open/close probes (no protocol traffic);
  - reading the source code and `node_modules`.
- **Not done:** no SQL, no RabbitMQ publish or consume, no container, Docker, configuration or code changes. No hostnames, URLs or credentials are recorded here.

> **Update (2026-12-08):** remediation item 1 (§15) is **implemented and tested locally** in `backend/src/db/index.js`, but **not committed or deployed**. Production still runs the old code and can still crash this way on a host suspend/resume. See §18.

Labels used below: **[F]** verified fact · **[S]** strongly supported conclusion · **[H]** hypothesis · **[U]** unknown.

---

## 1. Incident summary
- The worker **process crashed twice**, both times with the same uncaught Node.js exception: `Unhandled 'error' event … Error: Connection terminated unexpectedly`, emitted by a `pg` `Client`. **[F]**
- Docker's `unless-stopped` policy restarted the container within about 1–4 s each time. `RestartCount` is 2, matching the two crashes. **[F]**
- Both crashes happened **seconds after a Windows Modern Standby or sleep transition** on the host PC. **[F]**
- The mechanism, from code reading **[S]**:
  - `pg-pool` removes its error listener from a client while that client is checked out.
  - If the client's TCP connection dies during that window, which is what happens to long-lived sockets across a host suspend, the `'error'` event has no listener and Node terminates the process.
- **No document job was in flight** at either crash, and no job loss or duplication is evident. **[F]** for the logs and metrics, **[S]** for "no loss".
- The worker is currently **healthy and consuming**. **[F]**

### Corrections to my previous report
1. **"Exited with code 0" was wrong evidence.**
   - Docker resets `State.ExitCode` to 0 whenever a container starts. A running container's `ExitCode: 0` therefore says nothing about the previous exit. **[F, Docker behaviour]**
   - The real exit codes were not retained. Node exits with code 1 on an uncaught exception, so code 1 is the likely value. **[S]**
2. **"Restart at about 22:39 UTC" was wrong.** The container restarts were at **20:59 UTC on 6 Dec** and **04:12:59 UTC on 7 Dec**. At 22:39 the worker retried *inside* the running process; the container did not restart. **[F]**

## 2. Restart timeline (UTC / IST = UTC+5:30)

| UTC | IST | Event | Source | Label |
|---|---|---|---|---|
| 12-06 18:39:35 | 12-07 00:09:35 | Last processing job completed successfully; none after this | worker log | F |
| 12-06 19:03:32 | 00:33:32 | Last power-source-change event before the crash (laptop on battery or AC) | System log, Kernel-Power 105 | F |
| 12-06 20:58:56 | 02:28:56 | System **enters Modern Standby** | Kernel-Power 506 | F |
| 12-06 20:59:01 | 02:29:01 | Exits standby, re-enters standby | Kernel-Power 507 / 506 | F |
| 12-06 20:59:07 | 02:29:07 | System session transition | Kernel-Power 566 | F |
| **12-06 20:59:08.138** | **02:29:08** | **Crash 1:** `Unhandled 'error' event`, `Connection terminated unexpectedly` (`pg/lib/client.js:204` → `_handleErrorEvent`) | worker log | F |
| 12-06 ~20:59:09 | 02:29:09 | Container restarted by Docker (restart 1); new process | worker log (new worker id) | F |
| 12-06 20:59:11.8 | 02:29:11 | Start-up DB check: `getaddrinfo ENOTFOUND <db-host>`; retry scheduled in 2 s | worker log | F |
| 12-06 20:59:12 | 02:29:12 | Windows: "Connectivity state in standby: **Disconnected**" | Kernel-Power 172 | F |
| 12-06 21:04:33–21:04:44 | 02:34 | Brief wake, then "Disconnected, reason: Policy Setting" | Kernel-Power 507 / 506 / 172 | F |
| 12-06 22:39:36 | 04:09:36 | Exits standby, network connected | Kernel-Power 507 / 172 | F |
| 12-06 22:39:38 | 04:09:38 | The 2 s retry fires about 1 h 40 m late (timers were frozen); DNS lookup fails again; retry in 4 s | worker log | F |
| 12-06 22:39:42–45 | 04:09:42 | Retry: PostgreSQL connected. Windows logs "entering sleep" at 22:39:42 | worker log; Kernel-Power 42 | F |
| 12-06 22:39:48 | 04:09:48 | RabbitMQ `Unexpected close`; consumer start fails; retry in 8 s | worker log | F |
| 12-06 22:39:49 → 12-07 04:12:45 | 04:09 → 09:42 | **Host suspended about 5 h 33 m** (system clock corrected from 22:39:49 to 04:12:45) | Kernel-General 1 | F |
| 12-07 04:12:46–49 | 09:42:46 | Exits Modern Standby; "returned from a low power state" | Kernel-Power 507; Power-Troubleshooter 1 | F |
| 12-07 04:12:54.7 | 09:42:54 | The 8 s retry fires about 5.5 h late: "Starting … worker" | worker log | F |
| **12-07 04:12:56.619** | **09:42:56** | **Crash 2:** the same `Unhandled 'error' event`, `Connection terminated unexpectedly` | worker log | F |
| 12-07 04:12:59.27 / 04:13:00.30 | 09:42:59 / 09:43:00 | Container `FinishedAt` / `StartedAt` (restart 2) | `docker inspect` | F |
| 12-07 04:13:12–15 | 09:43:12 | PostgreSQL connected, RabbitMQ connected, listening on `documind.document.process` | worker log | F |
| 12-07 04:35:40–04:36:31 | 10:05–10:06 | 3 of 5 health checks return HTTP 503; healthy again from 04:36:14 and continuously from 04:37:19 | Docker health log | F |

## 3. Container state and exit-code evidence (as of 04:36–04:38 UTC)

**[F]**

| Field | Value |
|---|---|
| Name / image | `documind-render-worker` / `documind-worker:render` |
| Image ID | `sha256:b1c18821e20a…`, built 2026-12-05 19:22:26 UTC (unchanged since deployment) |
| Created | 2026-12-05 19:22:43 UTC |
| StartedAt / FinishedAt | 2026-12-07 04:13:00.30 / 04:12:59.27 UTC |
| RestartCount | **2** |
| OOMKilled / Error | false / empty |
| ExitCode | 0 (reset by Docker on start; **not** the previous exit code) |
| Restart policy | `unless-stopped`, MaximumRetryCount 0 |
| Entrypoint / command | `/sbin/tini --` / `node src/worker.js` (tini passes the child's exit code through) |
| Health check | `wget /health/ready` every 15 s, timeout 5 s, 5 retries, 60 s start period |
| Memory / CPU limits | none set (container can use the full Docker VM, 3.68 GiB) |
| Logging | `json-file`, no rotation options |
| Previous container `documind-render-worker-prev` | exited 2026-12-05 19:22:41 (the planned replacement), policy `no` |

**Docker events:**
- `docker events` for the incident window returned **nothing**. The daemon keeps only a small in-memory event buffer, which the health-check exec events fill quickly. **[S]**
- **The die and start events themselves are not available.** **[U]**

## 4. Relevant log sequence (redacted)

The crash trace is identical both times:

```
node:events:505
    throw er; // Unhandled 'error' event
Error: Connection terminated unexpectedly
    at Connection.<anonymous> (/app/node_modules/pg/lib/client.js:204:73)
    at Socket.<anonymous> (/app/node_modules/pg/lib/connection.js:64:12)
Emitted 'error' event on Client instance at:
    at Client._handleErrorEvent (/app/node_modules/pg/lib/client.js:422:10)
Node.js v24.23.0
```

| What the task asked for | Crash 1 | Crash 2 |
|---|---|---|
| Last normal log line before the exit | 18:39:35, job completed (then 2 h 20 m of silence; the worker was idle) | 22:39:48, "Worker dependencies unavailable; retrying" (attempt 4, 8 s delay) |
| First connection error | the crash itself | 22:39:38, DNS `ENOTFOUND` |
| Retry attempts | none (crashed immediately) | yes: attempts 2–4 (DNS failure, RabbitMQ close) |
| Fatal error | uncaught `pg` Client `'error'` | uncaught `pg` Client `'error'` |
| Shutdown signal or graceful-shutdown log line | **none** (`Worker shutdown requested` / `Worker stopped cleanly` never logged) | **none** |
| RabbitMQ / PostgreSQL reconnect | only after the container restart | in-process retries, then crashed on the first run after resume |

- **No SIGTERM or SIGINT was received.** The worker logs `Worker shutdown requested` on either signal, and that line never appears. **[F]**
- **Earlier connection drops on 6 Dec were survived without a crash** **[F]**:
  - 01:00:20: `PostgreSQL idle client error` was handled by `pool.on('error')`.
  - 17:25–17:40: around 30 start retries and `Outbox relay run failed: Connection terminated unexpectedly` were all handled.
  - Those errors hit idle clients or clients still connecting, which have handlers. Neither crash involved those paths.

## 5. PostgreSQL connectivity findings
- **Now** **[F]**: three probes from inside the container: DNS resolves (1 address, 3–113 ms), TCP connects in 265–287 ms (≈ the known 0.29 s RTT). The worker's metrics show 2 idle pool connections, 0 waiting.
- `WORKER_DATABASE_URL` is set and points at the same host as `DATABASE_URL`. **[F]** (compared inside the container; values not printed)
- **During the incidents:** the connection drops coincide with host suspend and resume. Nothing points to a database-side outage. **[S]**
- Render-side logs were not checked (doing so would mean accessing Render). **[U]**

## 6. RabbitMQ connectivity findings
- **Now** **[F]**: DNS resolves (2 addresses), TCP on 5671 connects in 66–85 ms; the worker reports `queue_connected 1` and the consumer is up.
- **During the incidents** **[F]**:
  - 22:39:48: `Unexpected close` while the host was going back to sleep (Kernel-Power 42 at 22:39:42).
  - 01:00:19 on 6 Dec: another close. The worker's reconnect path handled it without crashing.
- **RabbitMQ did not cause either crash.** The crashing object was a `pg` Client. RabbitMQ errors have handlers: `connection.on('error')` and `channel.on('error')`, plus the `'close'` → reconnect logic in `src/worker.js`. **[S]**

## 7. DNS findings
- `getaddrinfo ENOTFOUND` for the database host is confirmed **[F]**:
  - 6 Dec at 01:02:22, 01:02:24, 02:56:52, 20:59:11 and 22:39:38 UTC.
  - Each failure fell inside or right after a standby window where Windows reported connectivity **Disconnected** (for example 20:59:12, Kernel-Power 172).
- **Interpretation** **[S]**: these failures come from the network being off during standby, not from a DNS provider fault. They were handled by retry and did not crash the process.
- DNS resolves normally now. **[F]**

## 8. Windows and Docker Desktop findings
- **The host is a laptop that uses Modern Standby (S0 low-power idle, network connected) and hibernate** (`powercfg /a`). Frequent power-source changes show it moving between battery and AC. **[F]**
- The idle sleep timeout (`STANDBYIDLE`) is **0 (never)** on both AC and DC. **[F]**
  - So these standby entries were **not idle-timeout sleeps**. The likely triggers are lid close, power button, display-off or a manual sleep. **[H]**
  - The events I read do not record which. **[U]**
- **Standby windows** **[F]**:
  - 6 Dec 02:57 → 17:25 (≈ 14.5 h);
  - 20:58:56 → 22:39:36, with a brief wake at 21:04;
  - 22:39:42 → 7 Dec 04:12:46 (≈ 5.5 h).
- **Docker Desktop and the engine did not restart** **[F]**:
  - The other containers (local Postgres, Redis, RabbitMQ, Qdrant, MinIO) have been up 35 h.
  - No engine restart appears in `com.docker.backend.exe` logs around either crash.
- WSL vEthernet NIC reconnects at 17:30 and 17:37 on 6 Dec are not at the crash times. **[F]**
- No Windows resource-exhaustion events were found in the window. **[F]**

## 9. Memory and resource findings

**Now** **[F]**
- Worker: 53 MiB RSS (102.9 MB `process_resident_memory_bytes`), CPU 0.6 %.
- Cgroup peak since the last start: 72.5 MB.
- No container memory limit (`memory.max` = `max`).
- Docker VM: 3.68 GiB, 16 CPUs.
- Host: 785 MB free of 7,896 MB.

**Historical OOM evidence** **[F]**
- `OOMKilled=false`.
- Cgroup `memory.events`: `oom 0`, `oom_kill 0`. These counters are per cgroup, and the cgroup persists across restarts of the same container.
- The crash output is a JavaScript exception, not a SIGKILL.

**Memory pressure did not cause either restart.** **[S]**

**Historical CPU and memory metrics** are not available; no time-series monitoring is running. **[U]**

## 10. Worker code-level findings

| Area | Finding | Label |
|---|---|---|
| Pool idle errors | `pool.on('error')` (`src/db/index.js`) logs and continues | F |
| **Checked-out client errors** | When a client is checked out, `pg-pool` 3.14.0 removes its error listener (`node_modules/pg-pool/index.js:344`, `_acquireClient`) and only re-adds it on release (`:385`). **The app adds no listener of its own**: `pool.on('connect')` only wraps `client.query`. So a socket that dies while a client is checked out emits `'error'` with no listener, and the process crashes. | F |
| Who checks out clients in the worker | `withTenantTransaction` (job lookup, claim, processing, job recovery) and the **outbox relay** (`src/queue/outbox.relay.js`, every 15 s, `BEGIN … COMMIT` on a checked-out client) | F |
| `pool.query` (health check, start-up check, recovery candidates) | safe: `pg-pool` attaches its own `onError` while the query runs | F |
| Errors while connecting | safe: delivered to the connect callback (this is why the 6 Dec retries did not crash) | F |
| `process.on('uncaughtException' / 'unhandledRejection')` | **none** in `src/`, so Node's default applies: print and exit (code 1) | F |
| `process.exit` | only inside `shutdown()`: 0 after a clean SIGTERM/SIGINT shutdown, 1 on a shutdown error or timeout | F |
| Signals | SIGTERM and SIGINT → graceful drain (20 s), then exit 0 | F |
| Reconnection | in-process: start-up retries with capped exponential backoff (1→30 s); RabbitMQ `'close'` → resubscribe. **There is no recovery from the uncaught `pg` error; that path relies on a Docker restart.** | F |
| Pool options | only `max` is set (default 20). `keepAlive` is off and `idleTimeoutMillis` is the default 10 s. Idle-timeout timers freeze during suspend, so stale idle clients survive the suspend and are handed out on resume. | F (config) / S (behaviour) |
| Could a transient network failure cause exit code 0? | **No.** Exit 0 happens only after a received SIGTERM/SIGINT, which logs `Worker shutdown requested` (never seen). A network failure can cause an **uncaught exception and an exit with code 1** in the path above. | S |

**Which code path held the client at the crash** **[H]**: most likely the **outbox relay**. It is the only periodic checked-out-client user. Its 15 s interval timer was due on resume (it runs even while the consumer is down), and at both crashes no job was being processed (no lookup, claim or processing log lines). The stack trace does not name the caller, so this cannot be proven from the logs.

## 11. Job integrity and recovery findings
- **In flight at the crashes: none.**
  - The only `Processing Job` lines in the entire log are 8 jobs on 5–6 Dec, the last completed at 18:39:35 on 6 Dec. **[F]**
  - At crash 2 the consumer had not been running since 22:39:48, so no message could have been delivered. **[F]**
- **Since restart 2** (worker metrics, process started 04:13) **[F]**:
  - queue depth is 0 on `main`, `retry` and `dlq`;
  - `queue_messages_consumed_total` 0;
  - no `Recovered abandoned processing job` and no `Outbox relay: republished` log lines.
  - So no upload was waiting during the outage. Production SQL was not used to confirm this.
- **If a crash ever hits mid-job** (code reading) **[S]**:
  - The processing transaction is never committed; PostgreSQL rolls it back when the connection drops.
  - The message was consumed with `noAck:false` and prefetch 1, so RabbitMQ requeues it on connection close.
  - On redelivery, `claimJob` will not reclaim a `processing` job until its lock is older than `JOB_LOCK_TIMEOUT_MINUTES` (30). That delivery is acked as `skipped`. The **stale-job recovery sweep** (every 60 s) then requeues the job through the outbox after 30 minutes, or fails it after `MAX_PROCESSING_ATTEMPTS`.
  - Net effect: **a delay of about 30 minutes and one extra attempt, not loss.**
  - Duplicate deliveries are idempotent: completed jobs are acked as duplicates (covered by tests).
  - The claim's earlier committed `processing`/`attempts` update does remain.

## 12. Most likely root cause
**[S], high confidence:**
1. **Trigger:** the host PC suspended and resumed (Modern Standby/sleep). TCP connections to the remote PostgreSQL did not survive the suspend.
2. **Defect:** on resume, a client was checked out from the pool for a transaction. Most likely the outbox relay **[H]**, possibly a stale idle client whose 10 s idle timer was frozen. Its dead socket ended, and `pg` emitted `'error'` on a Client with no listener, because `pg-pool` detaches its listener during checkout and the app adds none.
3. **Result:** Node's default handler for an unhandled `'error'` event terminated the process. Docker's `unless-stopped` policy restarted the container about 1–4 s later, and the worker recovered.

## 13. Alternative possible causes (considered)

| Alternative | Verdict |
|---|---|
| Database-side outage, failover or restart on Render | Not supported. Both drops coincide to within seconds with local power transitions; other drops on 6 Dec were survived. Render logs not checked. **[U]** |
| RabbitMQ disconnect | Not the crash cause: the crashing object is a `pg` Client, and RabbitMQ errors are handled. **[S]** |
| DNS failure | Real but secondary: handled by retry, and it was not present at either crash moment. **[S]** |
| OOM / memory pressure | Ruled out: no OOM kill (`OOMKilled=false`, cgroup `oom_kill 0`); exception output, not SIGKILL. **[F]** |
| Docker daemon or Desktop restart | Ruled out: the other containers stayed up for 35 h. **[F]** |
| Deliberate stop or SIGTERM | Ruled out: no shutdown log line; `docker stop` would not trigger a policy restart. **[F]** |
| Deployment or code change (including Step 1/P1-2) | Ruled out: image unchanged since 2026-12-05; the uncommitted local changes are not in the image. **[F]** |

## 14. Confidence and supporting evidence
- **High:** the process died from an uncaught `pg` Client `'error'`; Docker restarted it. Evidence: stack trace ×2, `RestartCount` 2, timing.
- **High:** host suspend and resume triggered it. Evidence: crashes 12 s after standby entry and 7 s after resume; clock jumps; retry timers firing hours late.
- **High:** the code path. Evidence: `pg-pool` listener removal on checkout, no app-level client listener, and the error-type match (`Connection terminated unexpectedly` from `client.js:204` on an established connection).
- **Medium:** that the outbox relay specifically held the client. It is inferred, not proven.
- **Unknown:**
  - the exact exit codes (not retained);
  - Docker die/start events;
  - what triggered the host suspends;
  - Render-side database logs;
  - the cause of the 04:35–04:36 health-check 503s. Hypothesis **[H]**: the readiness DB probe (2 s timeout) was slow; `db_query_errors` stayed at 0 and no RabbitMQ loss was logged. The 503 response body was not captured.

## 15. Recommended remediation (not implemented; each needs your approval)
1. **Code fix (primary, small).** In `src/db/index.js`, inside the existing `pool.on('connect', client => …)`, add a permanent `client.on('error', …)` that logs and counts the error.
   - **Status (2026-12-08):** approved and implemented locally; tests pass; not deployed. Testing showed `pg-pool` already evicts a broken client on a plain `release()`, so no `release(err)` change was needed. Details in §18.
   - A dead checked-out client then fails its in-flight query normally (the caller's existing catch, rollback and retry paths) instead of crashing the process.
   - Also release broken clients with `release(err)` so the pool discards them.
   - **Tests required:** kill the backend connection of a checked-out client (for example `pg_terminate_backend` against `documind_test`) and assert that the process survives, the transaction rejects, and the client is evicted. Cover the withTenantTransaction, outbox relay and worker paths.
   - The API (`src/server.js`) shares `src/db`, so it benefits equally.
2. **Pool hardening (optional).** `keepAlive: true` (and possibly a shorter `idleTimeoutMillis`) to detect dead sockets sooner. Measure first, given the 0.29 s RTT.
3. **Host policy (your decision).** A production worker on a laptop stops completely whenever the PC sleeps (≈ 14.5 h, 1.7 h and 5.5 h windows on 6–7 Dec), during which no documents are processed.
   - Options: keep it on AC with lid-close set to "do nothing"; or move the worker to an always-on host (this is where the real availability risk lies).
   - No power settings were changed.
4. **Restart policy:** keep `unless-stopped`; it worked as intended. Optionally add log rotation (`max-size`/`max-file`) to the json-file driver when the container is next recreated (a configuration change, needs approval).
5. **Do not** add a catch-all `uncaughtException` handler that keeps running: it would hide real faults. Item 1 is the targeted fix.

## 16. Is immediate action necessary?
**No emergency.**
- The worker is healthy (readiness 200; RabbitMQ consumer up; Postgres up), the queues are empty, and there's no evidence of lost or duplicated jobs.
- Docker restarts the process within seconds.
- The defect will recur on the next suspend and resume while a client is checked out. If that happens mid-job, the job is delayed by about 30 minutes, not lost.
- **The bigger operational issue is the host sleeping, which halts all processing.** Recommendation: schedule fix 1 as the next engineering item, ahead of or alongside P1-5, and decide the host power policy.

## 17. Safe monitoring recommendations (read-only)
- `docker inspect documind-render-worker --format '{{.RestartCount}} {{.State.StartedAt}} {{.State.Health.Status}}'`. Alert if the restart count increases.
- `docker logs --since <time> documind-render-worker 2>&1 | grep -c "Unhandled 'error' event"` (should stay 0 after fix 1).
- Worker `/metrics` (private address only): `queue_depth{queue="main"|"retry"|"dlq"}`, `queue_connected`, `db_query_errors_total{operation="connection"}`, `processing_jobs_recovered_total`.
- Windows: `Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-Kernel-Power'; Id=42,107,506,507}` to correlate sleeps with restarts.
- A Docker health-log check for repeated 503s: `docker inspect … --format '{{json .State.Health.Log}}'`.

---

**Production-change statement** **[F]**:
- No container was restarted, stopped or rebuilt, and no Docker or Windows configuration, environment variable, code or Git state was changed.
- No SQL was run against Render or Neon, and no RabbitMQ message was published or consumed.
- Readiness and metrics were read through the worker's HTTP endpoints; DNS and TCP probes opened and closed sockets only.

---

## 18. Addendum (2026-12-08): connection-loss crash fix, implemented locally

### Root cause (as fixed)
- The crash was an **unhandled PostgreSQL pool connection error while a connection was in use** (checked out from the pool).
- `pg-pool` detaches its own `'error'` listener from a client during checkout, and the application attached none. A connection that died mid-use therefore emitted `'error'` with no listener, and Node terminated the process (§10, §12).

### Fix: `backend/src/db/index.js` (about 20 lines; no other application file changed)
- **Permanent handler:** in the existing `pool.on('connect', …)`, every new pool client gets a permanent `client.on('error', …)` handler.
- **Checkout tracking:** `pool.on('acquire')` and `pool.on('release')` set and clear a per-client flag, so the handler acts only while the client is checked out.
- **Idle clients:** still reported once, by the existing `pool.on('error')` handler (`PostgreSQL idle client error`); there's no double reporting.
- **Effect:** a dead in-use connection now makes the pending or next query reject. The callers' existing paths handle it:
  - `withTenantTransaction` → rollback attempt and rethrow;
  - the outbox relay → rejection caught by its interval loop;
  - the worker → classified as transient → retry with backoff.
- **Broken clients are discarded:** `release()` evicts the client, because `pg-pool` removes clients that are no longer queryable.
- **Duplicate error suppression:** a lost connection can emit twice: the server's FATAL `terminating connection due to administrator command`, then the socket's `Connection terminated unexpectedly`. A per-client flag reports only the first.
- **Logging and metrics:** one `logger.error('PostgreSQL connection lost while in use', { error })` line per lost connection, and one increment of the existing `db_query_errors_total{operation="connection"}`. That is the same metric and label the idle-client handler already uses; no new metric was added.
- **Unchanged:**
  - `withTenantTransaction` and tenant-context propagation;
  - RLS and roles;
  - pool options (`max` only; no `keepAlive` or `idleTimeoutMillis` change);
  - the outbox relay, the processor, the restart policy, timeouts, environment variables and Docker configuration.
- **Not added:** a process-wide `uncaughtException` handler (§15 item 5).

### Regression tests: `backend/tests/processing/pg_connection_loss.test.js` (5 tests, new)
Each test kills a real backend connection with `pg_terminate_backend` against `documind_test`.

| # | Case | Asserts |
|---:|---|---|
| 1 | Raw checkout (`pool.connect`, `BEGIN`, kill) | no crash; next query rejects; logged exactly once; metric +1; client evicted (`totalCount` −1); pool still serves queries |
| 2 | Idle client killed | reported once by the idle handler, **not** by the in-use handler |
| 3 | `withTenantTransaction` (kill inside the callback) | rejects instead of crashing; the next tenant transaction works and runs as `documind_app` |
| 4 | Outbox relay (kill during `fetchPendingEvents`) | `relayPendingOutbox()` rejects (which the loop catches); logged once; pool usable |
| 5 | Worker mid-job (kill right after `markProcessing`) | delivery → `retry`; job `retrying` / `text_extraction` / attempts 1; document still `uploaded`; 0 chunks |

**Negative control:**
- I removed only the `client.on('error', …)` line and ran the file. **4 of 5 tests failed** with `Unhandled error. (Error: Connection terminated unexpectedly …)` and `(error: terminating connection due to administrator command …)`, reproducing the production crash.
- Test 2 (idle) passed, as expected, because that path was already handled.
- The file was restored afterwards; its SHA-256 before and after was identical (prefix `9d4eae691a1342df`). With the handler, 5/5 pass.

### Full backend suite (with the fix, one run, `documind_test`, unchanged Jest configuration)

| Measure | Result |
|---|---|
| Suites | 51 passed, 3 skipped (54) |
| Tests | **1,086 passed, 0 failed, 31 skipped** (1,117) |
| Time | 407.2 s; no timeouts |
| `git diff --check` | clean |
| Host memory at start | 785 MB free |

The 1,086 figure is the earlier clean run's 1,081 plus the 5 new tests.

### Production status
- **Unchanged.** Nothing is committed, pushed, built or deployed.
- `documind-render-worker` still runs image `documind-worker:render` (built 2026-12-05) with the **old code**: `RestartCount` 2, started 2026-12-07 04:13:00 UTC, healthy at the last check.
- Until a deployment is separately approved, a host suspend/resume can still crash it, after which Docker restarts it (§1, §16).
- Host power policy (§15 item 3) is unchanged and still needs your decision.
