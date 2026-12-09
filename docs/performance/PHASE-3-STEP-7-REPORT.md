# DocuMind — Phase 3, Step 3.7: Redis and caching

- **Date:** 2026-12-09 · **Status:** reviewed; **no change** — no candidate cache passed both the measurement test and the security rules.
- Nothing committed, pushed or deployed. Production Redis was not inspected or changed.

Labels: **[L]** local · **[P]** production · **[C]** code.

## 1. Existing Redis use **[C]**

| Use | Keys | TTL | Tenant / security | Failure mode |
|---|---|---|---|---|
| Rate limiting | `ratelimit:<route>:<org>:<user>` and login/IP keys | window length, created atomically with the counter (`SET NX EX`) | per tenant + user | covered by `rate_limit_failure` tests |
| OAuth state | `PREFIX + sha256(state)` | 600 s, one-time (`GETDEL`) | bound to the browser cookie | fail-closed |
| Question-embedding cache | `rag:qemb:v1:<org>:<sha256(model + question)>` | 3,600 s | tenant in the key; **only the vector** is cached, never chunks, documents or answers, so retrieval stays live under Qdrant filters and RLS | fail-open (250 ms timeout) |

Metric already present: `rag_query_embedding_cache_total{result}` (hit/miss/error). Production Redis is memory-capped with `volatile-ttl` eviction (per the cache's design notes); every DocuMind key has a TTL, so all are evictable. Local dev Redis: 1.8 MB used **[L]**.

## 2. Candidates evaluated

| Candidate | Repetition | Decision | Reason |
|---|---|---|---|
| User + membership lookups per request (L3) | 2 indexed reads per authenticated request | **Rejected** | Explicitly excluded (you rejected auth/membership caching). A stale entry would keep a removed member's or demoted admin's access until expiry. |
| Organization metadata | read inside the membership check only | Not cached | Same rows as membership; no separate repeated read. |
| Document lists / metadata | polled every 3 s by the frontend while documents process | Not cached | Changes exactly while it is polled (status transitions); invalidation would have to follow the worker. Polling is reduced at the source in Step 3.8 instead. |
| Configuration | already in process memory (`env.js`) | — | Nothing to cache. |
| AI answers | — | **Not cached** | Rule: not without versioning and invalidation per document set and permission; answers depend on the tenant's current documents. |
| Embedding cache stampede (two identical questions at once both call the provider) | rare | Deferred | Costs at most one duplicate embedding call; a lock would add a Redis round trip to every miss. |

## 3. Result

No new cache. The only clearly repetitive per-request reads (auth and membership) are security-sensitive and excluded; the rest either change while they are read or are already in memory. The existing three uses are tenant-scoped, TTL-bounded and evictable.

## 4. Tests

No code changed in this step. The Redis suites (`redis_isolation` 12/12, `rate_limit_failure`, `rate_limiter_logging`, embedding-cache tests) passed in the complete run after Step 3.3 and are re-run in Step 3.10.
