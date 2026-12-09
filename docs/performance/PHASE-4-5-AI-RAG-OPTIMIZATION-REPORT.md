# Phase 4.5: AI and RAG Optimization

Date: 2026-12-09 · Baseline: `main` = `e44f743` · Labels: [P] production, [L] local, [S] simulated, [C] calculated, [D] documented, [A] assumption, [U] unknown.

## 1. Phase summary

I reviewed the whole RAG path: question embedding, the tenant-scoped cache, Qdrant search, the PostgreSQL RLS cross-check, context assembly, LLM streaming and persistence. I also reviewed the document embedding and upsert path in the worker.

The path is already well tuned:
- a tenant-scoped query-embedding cache;
- `withPayload:false` searches;
- bounded upsert batches;
- an SSE stream that sends the first token early.

Production traffic is too low to justify retrieval or model tuning. Production worker logs contain only 2 job-performance lines [P].

Two changes were approved and implemented:

| ID | Change | Why |
|---|---|---|
| **P1** | One `rag.chat.timing` log line per chat stream, with stage durations and counts (no text, no identifiers) | Production chat latency cannot currently be broken down without paid tooling. This makes any later tuning evidence-based. |
| **P2** | Qdrant upsert bodies encode each vector value in its shortest float32 round-trip form | Qdrant stores float32. The previous JSON sent full float64 digits, so about a third of each body was bytes Qdrant throws away. |

## 2. Repository findings

| Area | Finding |
|---|---|
| Models | LLM `@cf/meta/llama-3.3-70b-instruct-fp8-fast` (max_tokens 256, temperature 0). Embeddings `@cf/baai/bge-base-en-v1.5` (768 dimensions, CLS pooling, batch 50, concurrency 2) [L] |
| Retrieval | Qdrant `organization_id` and `embedding_version` filters, limit 2×K; then a PostgreSQL RLS cross-check; trimmed to K = 5. Context capped at 15,000 characters; history is the 10 most recent messages, at most 4,000 characters [L] |
| Real embedding call [P] | 528 ms HTTP for one question. Values average 17.6 characters in JSON and are already float32-exact. As JSON, the vector is 14,317 bytes; in shortest float32 form it is 9,525 bytes (−33.5 %). Stored vectors are bit-identical (one approved real call) |
| Phase 4.3 job [P] | For a 281-chunk document: Qdrant upsert 6.1 s for 4.16 MB (14.8 kB per point); embedding 2.1 s; B2 3.4 s; chunk insert 2.5 s. The upsert was the largest stage |
| Quality note | A follow-up question is embedded without the conversation history, so "what about the second one?" retrieves poorly. This is a product and quality change, not a performance one, and is not implemented |

## 3. Changes

| File | What | Why / benefit | Risk |
|---|---|---|---|
| `backend/src/vector/upsert-batches.js` | `float32Shortest(x)` returns the shortest decimal that rounds to the same float32 (6–9 significant digits). `serializePoint` sends vectors in that form and reads `p.vector` once. Both are exported | Upsert bodies are 33.5 % smaller on real vectors [P/L]; −40 % in simulation [S]. The batch byte limits now fit more points per request | Very low. Qdrant stores float32, and a fuzz test showed every one of 1,992,135 random float32 bit patterns round-trips exactly [L] |
| `backend/src/rag/query-embedding-cache.js` | An optional `stats` argument receives the cache result: `hit`, `miss` or `off` | Feeds the timing log | None: the argument is optional |
| `backend/src/rag/retrieval.service.js` | An optional `stats` argument receives `encodeMs`, `searchMs`, `verifyMs` and `hits` | Production breakdown of retrieval stages | None: numbers only, and only when a caller passes `stats` |
| `backend/src/rag/rag.service.js` | Passes `stats` through to retrieval | — | None |
| `backend/src/conversations/chat-stream.service.js` | `runStream` is now a wrapper that always logs one `rag.chat.timing` line from `finally` (the existing body moved to `_runStream`). See the field list below | Measured production latency per stage, at zero cost | Low. Logging is wrapped in `try/catch` and cannot affect the stream. SSE events and API responses are unchanged. The file is 494 lines, under 500 |
| Tests | New: `tests/rag/qdrant_float32_encoding.test.js`, `tests/streaming/chat_timing_log.test.js`. Updated: `qdrant_upsert_batches.test.js` and `qdrant_upsert_orchestration.test.js` now compare against the float32-shortest form; the boundary test uses 24-dimension points so three points still exceed the 1 KiB floor | — | — |

**Fields in the `rag.chat.timing` line:**

| Group | Fields |
|---|---|
| Outcome | `outcome`, `code` |
| Durations | `totalMs`, `prepareMs`, `groundingMs`, `encodeMs`, `searchMs`, `verifyMs`, `llmFirstOutputMs`, `chatFirstOutputMs`, `generationMs` |
| Cache result | `queryCache` |
| Counts and sizes | `hits`, `chunks`, `contextChars`, `historyChars`, `replyChars` |
| Generation | `finishReason` |

Field names avoid the logger's redacted words (token, question, answer, content, embedding, vector, prompt).

## 4. Test results [L]

All tests ran sequentially against `documind_test`, Redis db15 and the test queues, with a free-RAM gate of at least 0.8 GB (observed 0.90–1.21 GB). The command was `bash …/scratchpad/p3/run-p42.sh <name> <files>`.

**Batch 1 (`p45-focused`):**

| File | Result |
|---|---|
| tests/rag/qdrant_float32_encoding.test.js (new; includes a real local-Qdrant round-trip) | 6/6 passed |
| tests/rag/qdrant_upsert_batches.test.js | **2 failed**, 28 passed (see below) |
| tests/rag/qdrant_upsert_orchestration.test.js | 12/12 passed |
| tests/processing/worker_upsert_batches.test.js | 5/5 passed |
| tests/streaming/chat_timing_log.test.js (new) | 5/5 passed |
| tests/queue/api_publish_timeout.test.js (Phase 4.6) | 4/4 passed |
| tests/rag/query_embedding_cache.test.js | 9/9 passed |
| tests/rag/retrieval_payload_p34.test.js | 3/3 passed |
| tests/rag/rag.test.js | 23/23 passed |
| tests/streaming/chat_stream.test.js | 18/18 passed |
| tests/streaming/chat_stream_failures.test.js | 16/16 passed |
| tests/processing/worker_maintenance_backlog.test.js | 6/6 passed |
| tests/documents/documents.test.js | 32/32 passed |

**What the two failures were:** both were real and both came from P2.
1. The boundary test assumed three 8-dimension points exceed 1,024 bytes. With the smaller encoding they are 1,011 bytes. I fixed the test data.
2. The laziness test counted two reads of `vector` per point. That was a genuine inefficiency in the new `serializePoint`, which I fixed in the code.

**Batch 2 (`p45-rerun`), after the fixes:**

| File | Result |
|---|---|
| qdrant_upsert_batches | **30/30 passed** |
| qdrant_float32_encoding | 6/6 passed |

The relay-dependent files are listed in the Phase 4.6 report; all passed.

**Not executed in this phase:** the remaining backend files. The full suite last ran 72/72 on `e44f743` (Phase 4.4). See the final report for the coverage statement.

## 5. Performance results

| Metric | Before | After | Label |
|---|---|---|---|
| Vector JSON for one real 768-d Cloudflare embedding | 14,317 B | 9,525 B (−33.5 %) | [P] input, [L] encoding |
| Upsert body per point, simulated 768-d | 16.7 kB | 10.0 kB (−40 %) | [S] |
| Stored vector and search score | — | Identical (bit-for-bit, local Qdrant) | [L] |
| Encoding cost | — | about 0.22 ms per 768-d vector | [L] |
| Production upsert wall time | 6.1 s for 281 chunks | **Not measured.** The change is not deployed. Expected to drop roughly with body size [A] | [U] |
| Production chat stage latency | not observable | available once P1 is deployed | [U] |

## 6. Security and regression

- The timing log carries no text, document names or user/organisation/conversation identifiers. A test asserts this, and also that no field comes out `[REDACTED]`.
- No change to retrieval filters, RLS, the cache key scope, prompts or SSE events.

## 7. Git and deployment status

| Step | Status |
|---|---|
| Local changes | Done |
| Commit | No |
| Push | No |
| Deploy | No |
| Production verification | Not started |

**Deploying needs:**
- P1: the API (Render auto-deploys on push).
- P2: the worker image (manual rebuild and container swap).

## 8. Next step

After approval: commit, push (deploys the API, which carries P1), and rebuild the worker (which carries P2). Then collect a few days of `rag.chat.timing` lines before any decision on top-K, context size, `max_tokens` or the model.
