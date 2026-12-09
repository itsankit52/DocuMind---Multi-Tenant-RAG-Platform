# DocuMind — Phase 3, Step 3.6: AI inference and SSE optimization

- **Date:** 2026-12-09 · **Status:** three changes implemented, tested and measured (local / simulated).
- Nothing committed, pushed or deployed. No Cloudflare calls with credentials were made; one unauthenticated header check of a public Cloudflare endpoint (§2).

Labels: **[L]** local · **[S]** simulated network · **[P]** production · **[C]** code.

## 1. Changes

| # | File | Change |
|---|---|---|
| M3 | `src/ai/cloudflare-client.js` | One shared undici keep-alive pool for all Workers AI calls (embedding + LLM): idle connections kept 60 s (server hint honoured up to 120 s), 16 connections, 10 s connect timeout, TLS verification unchanged. Passed to `fetch` as `dispatcher`. |
| M6 | `src/ai/providers/cloudflare-llm.provider.js`, `src/config/env.js` | Non-streaming generation (`/api/rag/query`, non-streaming chat) gets **one overall deadline across retries**: `CLOUDFLARE_LLM_SYNC_DEADLINE_MS`, default 90 s (0 disables). Before: up to 4 attempts × 60 s + backoff ≈ 4 min. Errors still map to the existing 503. |
| M2 | `src/conversations/chat-stream.service.js`, `src/observability/metrics.js` | New metrics, bounded labels only: `chat_time_to_first_token_seconds{context=found\|none}` (request accepted → first token event), `llm_time_to_first_token_seconds` (provider request → first token), `chat_stream_stage_duration_seconds{stage=prepare\|grounding}`, `llm_finish_total{mode,reason=stop\|length\|other}`. SSE events and payloads are unchanged (an observing wrapper around `emit`). |

Retry rules are unchanged: streaming retries only before any byte is consumed; nothing re-runs a generation that already produced output.

## 2. Measurements

### Keep-alive after an idle gap **[S]**

Embedding call after 8 s idle, through a proxy adding 100 ms each way (connection set-up modelled as one round trip), 5 runs:

| Server behaviour | Before (`f696821`) | After |
|---|---|---|
| Sends `Keep-Alive: timeout=90` | 220 ms, 0 new connections | 221 ms, 0 new connections |
| Sends **no** timeout hint | **423 ms, 5/5 new connections** | **220 ms, 0 new connections** |

Production is the second case: `api.cloudflare.com` answers `Connection: keep-alive` with **no** `Keep-Alive` timeout header (checked 2026-12-09, unauthenticated request to `/client/v4/ips`). So fetch's default 4 s idle limit applied, and a chat question arriving after a pause paid a new TCP + TLS handshake **twice** (embedding, then LLM). Expected production saving: two handshakes per question after > 4 s idle (TLS adds a further round trip not modelled here). **Not measured in production.**

### Overall deadline **[L]**

| Scenario | Before | After |
|---|---|---|
| Provider keeps answering 503 (retryable) | all retries run (up to 4 attempts + backoff) | cut off at the deadline (test: 700 ms deadline → rejected in < 1.5 s with 5 retries configured) |
| Provider hangs | 60 s per attempt × up to 4 | cut off at the deadline (test: 500 ms → < 1.5 s) |

### First-token latency

Not measurable before this step (no metric, **[C]**). The new histograms make TTFT and its stages visible in production after deployment; no production TTFT figure is claimed. Production non-streaming RAG baseline (Step 3.1 audit, 5 questions): see `PHASE-3-STEP-1-AUDIT.md` §3.4.

### Prompt and tokens **[C]**

System prompt ≈ 940 characters (≈ 230 tokens), one copy, no duplicated instructions; context ≤ 5 chunks × 1,000 characters; `max_tokens` 256. Nothing removed: grounding and safety instructions stay. Token usage per answer is now partly observable via `llm_finish_total{reason="length"}` (answers cut by the limit).

## 3. Reviewed, deferred

| Item | Decision | Reason |
|---|---|---|
| M8 cancel embedding/search on client disconnect | Deferred | The stream already stops waiting (`raceAbort`) and never starts the LLM; the remaining waste is one cached-or-single embedding call and one search. Threading a signal through the embedding cache adds risk for little gain. |
| M1 overlap embedding with DB work / merge pre-stream transactions | Deferred | Needs production TTFT stage data (now collected) to show it matters; reordering touches tenant-check ordering. |
| L7 SSE backpressure | Deferred | Output ≤ 256 tokens per answer; no buffering problem observable. |
| Heartbeats | Unchanged | Existing heartbeat/abort handling covered by `chat_stream_failures` (16/16). |
| `max_tokens` | Unchanged | See Step 3.5 §4. |

## 4. Tests

| Suite | Result |
|---|---|
| New `tests/ai/ai_inference_p36.test.js` | **7/7 passed** — shared pool, connection reused after 5 s idle with no server hint, default deadline 90 s, deadline cuts retries, deadline cuts a hung call, 0 disables, chat stream records the four metrics with no identifiers and unchanged event order |
| `tests/ai/cloudflare_providers.test.js` | 30/30 |
| `tests/streaming/chat_stream.test.js` | 18/18 |
| `tests/streaming/chat_stream_failures.test.js` | 16/16 |

## 5. Production notes

- `CLOUDFLARE_LLM_SYNC_DEADLINE_MS` needs no setting (default 90 s).
- Rollback: revert the three files; no data or schema change.
