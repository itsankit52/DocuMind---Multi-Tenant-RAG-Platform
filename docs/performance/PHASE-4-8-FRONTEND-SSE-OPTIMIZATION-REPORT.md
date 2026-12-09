# Phase 4.8: Frontend and SSE Optimization

Date: 2026-12-09 · Baseline: `main` = `e44f743` (frontend static sites still serve `97bfec3` / `a442014`) · Labels: [P] production, [L] local, [C] calculated, [D] documented, [A] assumption, [U] unknown.

## 1. Phase summary

I reviewed the SSE client, chat rendering, API request patterns, polling, cleanup, bundle and hosting cache headers.

**The SSE client is correct and needs no change.** It handles:
- chunk-split frames and CR/LF variants;
- UTF-8 split across chunks;
- heartbeats, plus a 60 s idle watchdog;
- terminal events and abort on Stop, conversation switch and unmount;
- the one-time 401 refresh with the same idempotency key.

Auth refresh de-duplication, stale-response guards, timer and listener cleanup, route-level lazy loading, and the cache headers for hashed assets are also sound.

I applied four low-risk changes:
- two avoidable re-render costs during streaming;
- one silent polling failure;
- one misleading comment.

The larger items (token batching, a stable React key, history pagination, vendor chunking) are recommendations below.

## 2. Repository findings [L]

| ID | Finding | Evidence | Action |
|---|---|---|---|
| B2 | `MessageContent` was not memoized. `canRetry` flips at the start and end of every turn, so **every** message's Markdown was re-parsed twice per turn | `MessageContent.jsx`, `ChatPage.jsx:138` | **Fixed** |
| B3 | `formatDateTime`/`formatTime` built a new `Intl` formatter on every call. The sidebar formats every row on each streaming render | `utils/format.js` | **Fixed** (cached formatters) |
| C1 | After 5 failed background polls, document polling stopped and **showed nothing**: silent loads never set an error, so documents stayed "Processing" until a reload | `useDocuments.js:64,105` | **Fixed**: the error is shown once polling gives up. A single failed poll stays silent |
| A | The `useChat` comment said the backend "persists nothing for that turn". In fact the question is saved before generation starts, so Retry after a failure shows the question twice in history | `useChat.js:7-8`; `chat-stream.service.js` | **Comment corrected**. Changing the behaviour would change the SSE/API contract; that needs a decision |
| B1 | Markdown is re-parsed over the full answer for each streamed chunk, which is quadratic in answer length | `useChat.js`, `MessageContent.jsx` | Recommendation: batch tokens once per animation frame. Answers are capped at 256 LLM tokens today, so the cost is small [C] |
| B4 | An assistant message remounts when the stream finishes (React key changes from the local id to the server id) | `ChatPage.jsx:138` | Recommendation: keep a stable key |
| C2 | The document-details page stops polling after one failed silent load; it also polls in hidden tabs and has no stale-response guard | `DocumentDetailsPage.jsx:39-66` | Recommendation (needs `documentApi.get` to accept a signal) |
| D1 | `GET /conversations/:id` returns the whole history with no limit | backend `conversation.service.js` | Recommendation: an API addition, medium risk |
| Bundle | Lean dependencies. Every signed-in page is lazy-loaded. No `manualChunks`, so each deploy invalidates the React vendor code too | `vite.config.js` | Recommendation: vendor chunk split |
| Errors | No top-level error boundary around Layout/Auth/eager pages; a render error there shows a white page | `App.jsx` | Recommendation |
| Hosting | `/assets/*` immutable for 1 year; `index.html` max-age 0; SPA rewrite correct | `render.yaml:205-224` [D] | None. A missing old-hash asset may receive `index.html` under the immutable header [U]; only matters after a rollback |

## 3. Changes

| File | What | Benefit | Risk |
|---|---|---|---|
| `frontend/src/components/MessageContent.jsx` | Wrapped in `memo` (its only prop is `text`) | Earlier messages are not re-parsed when `canRetry` flips | Negligible |
| `frontend/src/utils/format.js` | Module-level `Intl.DateTimeFormat` instances for date-time and time | No per-row formatter construction on each render | Negligible: same options, same locale default |
| `frontend/src/hooks/useDocuments.js` | Sets `error` when silent polling reaches `MAX_POLL_ERRORS` | No list silently stuck in "Processing" | Low |
| `frontend/src/hooks/useChat.js` | Comment corrected | Accurate documentation | None |
| `frontend/src/test/documents.test.jsx` | Give-up test now asserts the error. New test: one failed poll stays silent and polling recovers | — | — |

## 4. Test results [L]

**Tests:** `npx vitest run` in `frontend/` gave **20/20 files, 195/195 tests passed** (29.6 s; free RAM 1.11 GB before the run).

**Production build:** `npx vite build --outDir <scratchpad>/fe-build` succeeded in 2.43 s. I wrote it to the scratchpad so the existing `dist/` was not touched.

| Chunk | Raw | Gzipped |
|---|---|---|
| Entry `index-*.js` | 354.5 kB | 114.8 kB |
| `ChatPage-*.js` | 132.2 kB | 41.8 kB |
| CSS | 60.6 kB | 10.7 kB |

Sizes are unchanged, as expected for these changes.

## 5. Performance results

No browser profiling was run, so I am **not claiming a measured improvement**.

The effect can be counted from the code [C]: per chat turn, the B2 change removes 2 × (number of assistant messages) full Markdown parses. B3 removes one `Intl.DateTimeFormat` construction per sidebar row per render.

## 6. Security and regression

- Markdown safety is unchanged: `skipHtml`, no images, safe links.
- No API, SSE or auth change.

## 7. Git and deployment status

| Step | Status |
|---|---|
| Local changes | Done |
| Commit | No |
| Push | No |

Deploying needs a push. The Render static site redeploys on push. That has not been done.

## 8. Next step

If wanted, after approval, a second low-risk batch:
- B4 (stable key);
- C2 (details-page polling);
- the top-level error boundary plus the `vite:preloadError` reload;
- the vendor chunk split.

Then B1 if answers get longer (for example a larger `max_tokens`).
