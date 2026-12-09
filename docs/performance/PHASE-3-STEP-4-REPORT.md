# DocuMind — Phase 3, Step 3.4: Qdrant search optimization

- **Date:** 2026-12-09 · **Status:** one small change implemented and tested; everything else reviewed and left unchanged with reasons.
- Nothing committed, pushed or deployed. No production collection read or changed. No destructive collection change.

Labels: **[L]** local · **[P]** production · **[C]** code/config.

## 1. Inspection

| Item | Current state | Source |
|---|---|---|
| Vectors | 768-dim, Cosine (`@cf/baai/bge-base-en-v1.5`) | **[C]** `qdrant.service.js:136-185` |
| HNSW | m 16, ef_construct 100, full_scan_threshold 10,000, indexing_threshold 10,000 (Qdrant defaults) | **[L]** test collection config |
| Payload indexes | `organization_id`, `document_id`, `embedding_version` (keyword) — exactly the fields used by filters | **[C]**/**[L]** |
| Search filter | mandatory `organization_id` + `embedding_version`; limit `k × 2` = 10; threshold applied after search | **[C]** `retrieval.service.js` |
| Upsert | bounded batches (P1-5) with retry | **[C]** |
| Delete | by `document_id` filter | **[C]** |
| Connection | undici keep-alive pool (75 s idle) | **[C]** |
| Size | production ≈ 1–2 k points per collection; local test 1,153 points, `indexed_vectors_count` 0 (below the 10,000 threshold, so searches are exact full scans) | **[P]** Step 3.1 · **[L]** |

## 2. Bottleneck

None measurable in Qdrant itself. Production search time is dominated by the network round trip to Qdrant Cloud (≈ 200 ms on a warm connection, Phase 1), not by the search. Below 10,000 points Qdrant scans exactly, so **recall is 100 % by construction**; HNSW parameters have no effect yet.

## 3. Change: retrieval asks for ids and scores only (L6)

`retrieval.service.js` passed no `withPayload`, so Qdrant returned each hit's full payload, which retrieval never reads: the point id *is* the chunk UUID, and content and metadata come from the PostgreSQL cross-check under RLS. Now `withPayload: false` (`with_vector` was already false).

| Measurement (local Qdrant, 1,153 points, tenant filter, limit 10, 2 × 200 searches) | `with_payload: true` | `with_payload: false` |
|---|---|---|
| Response size | 3,503 bytes | **619 bytes (−82 %)** |
| Median latency | 4.6 / 13.9 ms | 13.8 / 13.9 ms |
| p95 latency | 27.8 / 27.7 ms | 27.9 / 27.4 ms |

**[L]** Latency is unchanged within noise locally (loopback). Over the WAN to Qdrant Cloud, 2.9 KB less per search is a small saving; **not measured in production**. The value is bandwidth and parsing, not a claimed latency gain.

Preserved: vector ids, payload contract (still written in full by the worker), tenant and version filters, retry behaviour, dimension, metric.

## 4. Reviewed, not changed

| Option | Decision | Reason |
|---|---|---|
| HNSW m / ef_construct / ef | Unchanged | Below the indexing threshold searches are exact; tuning has no effect until > 10 k points per collection. Re-evaluate with the Step 3.5 evaluation set at that point. |
| More payload indexes (status, tenant_id) | Not added | No query filters on them. `tenant_id` is `organization_id`. |
| Quantization / on-disk vectors | Not added | ≈ 3 MB of vectors per 1 k points; memory is not a constraint on Qdrant Cloud free tier at this size; quantization would trade recall for nothing measurable. |
| Search limit `k × 2` | Unchanged | Over-fetch is needed for the PG cross-check that drops stale/deleted hits. |
| Score threshold | Unchanged (0.0) | Step 3.5 shows no irrelevant hits ranking above answers; raising it risks "not found" answers. |
| Segment optimization | Unchanged | 8 segments, defaults; no measured cost. |

## 5. Tests

- New `tests/rag/retrieval_payload_p34.test.js` — **3/3 passed**: the search request carries `with_payload:false`, `with_vector:false` and the tenant filter; Qdrant returns ids and scores only; results still carry content, document and score from PostgreSQL; tenant B never receives tenant A chunks.
- `tests/rag/rag.test.js` — **23/23 passed** (includes cross-tenant rejection in the PG cross-check).

## 6. Rollback

Remove the `withPayload: false` line in `retrieval.service.js`.
