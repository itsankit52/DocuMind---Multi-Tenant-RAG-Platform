# Phase 4.9: Infrastructure and Cost Optimization

Date: 2026-12-09 · Baseline: `main` = `e44f743` (production API and worker).

**Labels:**

| Label | Meaning |
|---|---|
| [P] | Production, read-only observation |
| [L] | Local measurement |
| [C] | Calculated |
| [D] | Documented by a provider or in the repository |
| [A] | Assumption |
| [U] | Unknown |

All measurements here were read-only. No infrastructure, plan or environment variable was changed.

## 1. Phase summary

The platform runs at **zero recurring infrastructure cost** today, on free tiers:
- Render free web service and static sites;
- a self-hosted worker container on your PC;
- Cloudflare Workers AI free allocation;
- free tiers for Qdrant, RabbitMQ, Backblaze B2 and Redis (assumed for each, [A]; see section 2).

At current traffic none of these is near a limit except one: **database compute hours once the database moves to Neon**. That depends on the worker maintenance interval, which is temporarily 5 min. It **must go back to 30 min before or at the Neon cut-over**, or Neon's compute never suspends.

No paid service is recommended.

## 2. Repository and runtime findings

| Component | Finding |
|---|---|
| Worker container | Image `documind-worker:phase4.4-e44f743` is 368 MB [P], with `node_modules` 98.1 MB (measured in 4.4). Running: **52.4 MiB RAM, 0.63 % CPU** idle [P]; healthy, 0 restarts. |
| Docker VM | 3.68 GiB total. The worker uses about 1.4 % of it [P]. |
| Maintenance runs | Every 5 min; each takes **3.0–3.3 s** [P] (16:54, 16:59, 17:04 UTC). Results: 0 relayed, 0 recovered, no backlog. Most of that time is round trips to the remote database [A]. |
| Production traffic | Very low. Only 2 job-performance log lines in the worker's whole log history [P]. |
| Old rollback images and containers | Four stopped `-prev-*` containers. Four older 368–412 MB images (`p44-local-test`, `phase3-local-20261209`, `render`, plus `phase4.2-e75a6cb`, the current rollback). |
| `render.yaml` | `TRUST_PROXY: '1'` and production `NODE_ENV` are declared [D]. Static asset caching: `/assets/*` immutable for 1 year, `index.html` max-age 0 [D] (verified in the 4.8 review). |
| Qdrant payload (4.5 P2) | Upsert bodies are **33.5 % smaller** for real Cloudflare vectors [P measurement of one real call; L for the encoding]. This lowers request bytes and time to the Qdrant free cluster. Stored vectors are bit-identical. |

### Neon compute projection

These figures are from the 4.4 cost investigation [C]/[D]. Neon free tier: 100 CU-hours per month; compute suspends after 5 min idle.

| Maintenance interval | Database wakes | Projected CU-hours/month (worker) |
|---|---|---|
| 5 min (current, Render-hosted database) | Never suspends on Neon (the interval equals the 5-min suspend window) | about 182, allowance exhausted around day 16 [C] |
| 30 min (planned at cut-over) | 48 per day | about 31 [C] |

### Deadline: the free Render Postgres expires on 2026-12-28 [D]

That is 19 days from this report. **The Neon cut-over is therefore time-bound, not optional.** Without it, the production database stops on 2026-12-28.

## 3. Changes

No infrastructure changes. The code changes that bear on cost belong to other phases:
- 4.5 P2: smaller Qdrant upserts.
- 4.6: bounded publish wait. A stalled broker no longer holds an API request open, which on Render free also holds an instance busy.

## 4. Test results

Not applicable. All measurements were read-only commands:
- `docker stats --no-stream`
- `docker inspect`
- `docker image ls`
- `docker logs --since 2h`

## 5. Performance and cost results

| Item | Value | Label |
|---|---|---|
| Worker idle memory | 52.4 MiB | [P] |
| Worker idle CPU | 0.63 % | [P] |
| Maintenance run duration | 3.0–3.3 s | [P] |
| Qdrant upsert body | −33.5 % | [P]/[L] |
| Neon CU-hours at 30 min | about 31/month | [C] |
| Monthly spend | $0 | [D], plan pages; actual bills [U] |

## 6. Recommendations

None of these is applied; each needs your approval.

1. **At the Neon cut-over, set `WORKER_MAINTENANCE_INTERVAL_MS=1800000`.** This is already in the runbook and is required for the free tier. Then check Neon usage the next day (target below 1.5 CU-hours/day idle).
2. **Prune old local images and containers after the 4.4 build has run stably for a few days.** Keep `phase4.4-e44f743` and `phase4.2-e75a6cb`; consider removing `p44-local-test`, `phase3-local-20261209` and the stopped `-prev-phase3`/`-prev-16bbbe9`/`-prev-a442014`/`-prev` containers. About 1.1 GB of disk, mostly shared layers [A]. This is destructive, so it needs explicit approval.
3. **Add a mid-month Neon usage check** to the runbook (a manual console look).
4. **Render free API cold starts** (about 30–60 s after 15 min idle [D]) are the largest user-visible latency at this traffic level. The only fix is a paid instance. **Not recommended now**; noted for when there are real users.
5. **No change to the Qdrant, RabbitMQ, B2 or Cloudflare plans.** Usage is far below free limits at current traffic [A]: no production usage dashboards were queried.

## 7. Security and regression

No changes, so no regression risk.

## 8. Git and deployment status

| Step | Status |
|---|---|
| Local | Report only |
| Commit | No |
| Push | No |
| Deploy | No |
| Production verification | Read-only observations listed above |

## 9. Next step

Do the Neon cut-over per `NEON-MIGRATION-RUNBOOK.md`, with the 30-min interval. Then measure CU-hours for 24 h.
