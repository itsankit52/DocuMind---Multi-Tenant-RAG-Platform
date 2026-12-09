# Phase 4.6: RabbitMQ and Queue Reliability

Date: 2026-12-09 · Baseline: `main` = `e44f743` · Labels: [P] production, [L] local, [C] calculated, [D] documented, [A] assumption, [U] unknown.

## 1. Phase summary

The queue design is sound:
- **Transactional outbox:** the job row and the outbox event are written in one transaction.
- **API publish:** after commit, the API publishes directly over a confirm channel.
- **Fallback:** the worker's relay publishes anything left pending.
- **Messages and queues:** messages are persistent; main, retry (TTL) and dead-letter (DLQ) queues are used.
- **Consumers:** prefetch is 1. `claimJob` makes processing idempotent, so duplicate deliveries are harmless.

Phase 4.4 bounded the **relay's** confirm wait at 15 s. The **API's** direct publish, on upload and reprocess, still waited with no limit. If the broker stalls without closing the connection (for example under a memory alarm, when RabbitMQ blocks publishers), the HTTP request would hang. This phase adds the same 15 s bound to the API path.

## 2. Repository findings [L]

| Item | Finding |
|---|---|
| Confirm channel | `createConfirmChannel`; `publish` resolves on the broker ack (`rabbitmq.service.js:60`) |
| Durability | `persistent: true` on main, retry and DLQ publishes. Queues are asserted with DLQ and retry TTL arguments |
| Consumer | `prefetch(1)` on a per-delivery channel. Delivery is pinned to the channel it arrived on, so reconnects are safe |
| Reconnect | Connection and channel `close`/`error` handlers reset state, and the worker's reconnect loop recreates both. A reconnect also triggers a maintenance run (Phase 4.4 R-1) |
| Publish waits | Relay: bounded at 15 s (4.4). **API direct publish: unbounded (fixed here)** |
| `blocked`/`unblocked` events | Not handled (`rabbitmq.service.js`). With the bounded waits this is now harmless: publishes time out and stay in the outbox [A] |
| R-4 (from 4.4): a failed API publish does not trigger a worker run | Still open. The event is picked up by the next maintenance run (5 min now, 30 min after the Neon cut-over). With the timeout, an upload is now delayed instead of the request hanging. Waking the worker would need a cross-process signal; not justified at current traffic |
| Channel reset after a timeout | Not implemented. A late confirm on the same channel is harmless. If the broker really is stuck, the connection's own heartbeat closes it, and the existing reconnect path recovers [A]. No evidence of need |
| Production queue state | Not queried in this phase. Phase 4.4 runs show `relayed:0, recovered:0, backlogRemaining:false` on every 5-min run, 16:54–17:04 UTC [P] |

## 3. Changes

| File | What | Why / benefit | Risk |
|---|---|---|---|
| `backend/src/queue/publish-timeout.js` (new, 27 lines) | `withPublishTimeout(promise, ms = 15000)`: rejects with `code: 'PUBLISH_TIMEOUT'`; swallows a late rejection so it is not unhandled; clears its timer | One shared implementation for both publish paths | Low |
| `backend/src/queue/outbox.relay.js` | Uses the shared helper instead of its private copy (same 15 s default; `PUBLISH_TIMEOUT_MS` still exported) | Removes duplicated code | None: behaviour unchanged, and the relay tests were rerun |
| `backend/src/documents/document.service.js` | Upload and reprocess wrap `rabbitmqService.publish` in `withPublishTimeout` | A stalled broker no longer hangs the request. The existing catch logs "Direct RabbitMQ publish failed", the event stays `pending`, and the relay publishes it | Low. A confirm that arrives late can produce one duplicate message, which `claimJob` absorbs |
| `backend/tests/queue/api_publish_timeout.test.js` (new) | 3 unit tests, plus 1 integration test: real API and database, broker stalled by a spy, then the relay publishes the event | — | — |

## 4. Test results [L]

| File | Result |
|---|---|
| tests/queue/api_publish_timeout.test.js | 4/4 passed. The upload returned 201 after about 15 s; the event was `pending` and became `published` after the relay ran |
| tests/documents/documents.test.js | 32/32 passed |
| Relay-dependent files: `job_recovery`, `pg_connection_loss`, `worker_maintenance_scheduler`, `worker_maintenance_backlog`, `security/audit_fixes` | All passed: `job_recovery` 9/9, `pg_connection_loss` 5/5, `worker_maintenance_scheduler` 27/27, `worker_maintenance_backlog` 6/6, `worker_maintenance_integration` 6/6, `security/audit_fixes` 16/16, `security/hardening_documents` 23/23 |

## 5. Performance results

No throughput change; this is a reliability bound.
- Worst-case API upload time when the broker is stalled: **unbounded → about 15 s** [L].

## 6. Security and regression

- No change to queue names, arguments, message format, consumer or retry logic.
- The test purges only queues whose names contain "test".

## 7. Git and deployment status

| Step | Status |
|---|---|
| Local changes | Done |
| Commit | No |
| Push | No |
| Deploy | No |

Deploying needs the API (push) and the worker (rebuild, for the relay refactor).

## 8. Next step

- Revisit R-4 only if production shows uploads waiting on the relay. The P1 timing log and worker `relayed>0` counts would show this.
- Optional: log the RabbitMQ `blocked`/`unblocked` events for visibility.
