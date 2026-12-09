# DocuMind — Phase 3, Step 3.5: RAG retrieval optimization

- **Date:** 2026-12-09 · **Status:** repeatable evaluation built and run; **no retrieval change was justified by it**, so retrieval logic is unchanged.
- Nothing committed, pushed or deployed. No real customer data used.

Labels: **[L]** local (offline, fake embeddings) · **[P]** production · **[C]** code.

## 1. Pipeline inspected

question → trim/length check → embedding (Redis-cached per tenant + model) → Qdrant search (tenant + version filter, `k × 2`) → score threshold → PostgreSQL cross-check under RLS (drops stale/deleted/foreign chunks) → sort, top `k` = 5 → context (≤ 15,000 chars, chunks ≤ 1,000 chars) → prompt → LLM (`max_tokens` 256) → citations from the same verified chunks.

## 2. Evaluation set (new, repeatable)

- `backend/tests/fixtures/rag-eval.dataset.js`: 3 synthetic documents × 4 pages, one fact per page with look-alike distractor pages; 12 questions, each with the page that holds the answer as ground truth. A second tenant holds look-alike documents with **different** answers.
- `backend/tests/rag/rag_eval.test.js`: uploads through the real API and worker, runs retrieval for each question, prints one `EVAL` line and asserts regression floors. Runs offline by default; with `CLOUDFLARE_LIVE_TESTS=1` the same test uses the real embedding model (**not run** — would need production credentials and quota approval).

## 3. Results **[L]** (offline: fake provider's hashed bag-of-words embeddings, a lexical proxy)

| Metric | Value |
|---|---|
| Recall@1 / @3 / @5 | **1.00 / 1.00 / 1.00** (12/12) |
| MRR | 1.00 |
| Citation attribution correct (answer chunk from the right document) | yes, 12/12 |
| Cross-tenant chunks in results | **0** |
| Chunks from foreign / unknown documents | 0 |
| Duplicate chunks in a result | 0 |
| Retrieval latency (embed + search + RLS check), local | median 8.7 ms, max 13.7 ms |

**Limits of this result:** the offline embeddings are lexical, so this proves the pipeline (filters, cross-check, ranking plumbing, attribution, isolation) and catches regressions; it does **not** measure the semantic quality of the production model. Answer faithfulness and token use cannot be measured offline (the fake LLM echoes context).

## 4. Decisions

| Option | Decision | Reason |
|---|---|---|
| Query normalization / expansion / classification | Not added | No miss to fix; expansion adds an LLM call to first-token latency. |
| Top-K, threshold | Unchanged (5, 0.0) | Recall@5 = 1.0; changing either can only lose answers here. |
| Duplicate removal / diversity | Unchanged | 0 duplicates (chunk ids are unique, PG cross-check returns each once). |
| Hybrid keyword + vector search | Deferred | Would need sparse vectors or PostgreSQL full-text plus a merge; no measured relevance problem. Re-evaluate with live-model runs of this set on real documents. |
| Reranking | Deferred | The prompt requires evidence of a relevance problem first; none found. A reranker adds a Workers AI call (latency, neurons). |
| Context token budget | Unchanged | Worst case 5 × 1,000 chars ≈ 1.3 k tokens + ≈ 230-token system prompt; well inside the model window. |
| `max_tokens` 256 (M7) | Unchanged, now measurable | Step 3.6 adds `llm_finish_total{reason}`; if production shows many `length` finishes, raise it then. Changing it blind would alter answer length and cost. |

## 5. Citation checks

Verified by the evaluation and existing suites: citations come only from chunks that passed the RLS cross-check (`rag.test.js` 23/23, `chat_stream.test.js` 18/18), the answer chunk belongs to the right document (12/12), and no tenant B chunk reaches tenant A (0 leaks).

## 6. Tests

`tests/rag/rag_eval.test.js` — **3/3 passed** (isolation and duplicates, attribution, Recall@5 ≥ 0.9 floor).
