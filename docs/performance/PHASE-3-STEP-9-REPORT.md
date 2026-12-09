# DocuMind — Phase 3, Step 3.9: Production observability and reliability

- **Date:** 2026-12-09 · **Status:** reviewed; the one missing signal (first-token latency, audit M2) was added in Step 3.6; reliability gaps H1, H3, H4 and M6 were closed in Steps 3.2, 3.3 and 3.6. No new service, dependency or cost.
- Nothing committed, pushed or deployed.

Labels: **[C]** code · **[P]** production.

## 1. Required metrics vs what exists (Prometheus format, `prom-client`, label rules enforced by tests)

| Required | Metric(s) | State |
|---|---|---|
| API request duration / error rate | `http_request_duration_seconds`, `http_requests_total{status_code}` (route templates, not paths) | existed |
| Database query duration / pool | `db_query_duration_seconds`, `db_query_errors_total`, `db_transaction_errors_total`, `db_pool_connections` | existed; pool waits now end in 503 after 10 s (3.2) |
| Worker job duration / stages | `document_processing_duration_seconds`, `…_stage_duration_seconds`, per-job perf summary log | existed |
| Worker memory | `process_resident_memory_bytes`, heap, event-loop lag (`collectDefaultMetrics`) + per-job peak RSS in the job summary | existed |
| Queue depth / retries | `queue_depth`, `queue_consumer_errors_total`, `document_processing_jobs_total{status}`, `…_recovered_total{outcome}` (+ `reclaimed`, 3.3) | existed / extended |
| Qdrant latency | `qdrant_request_duration_seconds`, `qdrant_requests_total` | existed |
| **AI first-token latency** | `llm_time_to_first_token_seconds`, `chat_time_to_first_token_seconds{context}`, `chat_stream_stage_duration_seconds{stage}`, `llm_finish_total{mode,reason}` | **added (3.6)** |
| AI provider errors / retries | `ai_provider_errors_total{operation,kind}`, `ai_provider_retries_total`, `embedding_*`, `llm_*` | existed |
| SSE failures | `sse_streams_total{outcome}`, `sse_stream_errors_total{code}`, `sse_streams_active` | existed |
| Dependencies | `dependency_up{dependency}`, `dependency_check_duration_seconds` | existed |

Label safety: all new labels are fixed enums; the 3.6 test asserts no organization or conversation id appears in the new series. `FORBIDDEN_LABELS` enforcement is unchanged.

## 2. Grafana, tracing

| Option | Decision | Reason (zero-budget policy) |
|---|---|---|
| Grafana / Prometheus server | Not added | Needs a persistent host and ≈ 200–400 MB RAM; the home-PC worker already runs near its limit. The `/metrics` endpoints work with Grafana Cloud's free tier or a local Prometheus when wanted — no code change needed. |
| Distributed tracing (OpenTelemetry) | Not added | Collector + backend cost memory/hosting; overhead on every call. |
| Correlation | Existing | `X-Request-Id` on every API request and in API logs; worker logs carry job and document ids (in logs only, never in metric labels), which link to the upload request. Propagating the request id through the outbox would change the message contract for a small gain — deferred. |

## 3. Reliability review

| Area | State |
|---|---|
| Liveness / readiness | `/health/live` (no dependencies), `/health/ready` (dependencies with timeout, cached); worker has its own `/health/live` and metrics server |
| Graceful shutdown | API drains; worker drains 20 s and leaves the job unacked → **now resumed in seconds on reconnect** (3.3, H1) |
| Timeouts | pool wait 10 s, API statement 15 s / lock 5 s / idle-in-transaction 60 s (3.2); Workers AI per-attempt 60 s and **non-streaming overall 90 s** (3.6); Qdrant per request; Redis cache 250 ms |
| Connection loss | Qdrant + Workers AI keep-alive pools with retry on network error (3.6); pg pool TCP keep-alive (3.2); RabbitMQ reconnect (existing, `rabbitmq_reliability` 11/11) |
| Retries | Workers AI bounded with backoff; streaming retries only before the first byte; no retry of a generation that produced output |
| Circuit breakers | Not added: one user-facing dependency path, failures already fail fast (503) and are rate-limited; a breaker would add state without a measured problem |

## 4. Recommended alerts (for whichever Prometheus is used; not configured — no hosting)

- `histogram_quantile(0.95, rate(chat_time_to_first_token_seconds_bucket[15m])) > 8`
- `rate(http_requests_total{status_code=~"5.."}[5m]) / rate(http_requests_total[5m]) > 0.05`
- `queue_depth > 20` for 15 min; `increase(document_processing_jobs_total{status="failed"}[1h]) > 3`
- `rate(llm_finish_total{reason="length"}[1d]) / rate(llm_finish_total[1d]) > 0.2` → revisit `max_tokens` (M7)

## 5. Tests

Covered by `tests/ai/ai_inference_p36.test.js` (metrics recorded, no identifiers) and the existing `tests/observability/*` suites, re-run in Step 3.10.
