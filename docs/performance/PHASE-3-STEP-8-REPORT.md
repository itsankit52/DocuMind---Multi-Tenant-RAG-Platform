# DocuMind — Phase 3, Step 3.8: Frontend performance

- **Date:** 2026-12-09 · **Status:** two changes implemented, tested and measured (local, jsdom); bundle reviewed, unchanged.
- Visual design and behaviour unchanged. Nothing committed, pushed or deployed.

Labels: **[L]** local · **[C]** code. jsdom timings are a relative signal only, not browser frame times.

## 1. Bundle analysis **[L]** (`vite build`, Vite 7)

| Chunk | Size | gzip | Loaded |
|---|---|---|---|
| `index` (React, React DOM, router, axios, auth pages, layout) | 354.5 kB | **115.1 kB** | initial |
| `index.css` | 60.6 kB | 10.7 kB | initial |
| `ChatPage` (includes `react-markdown`) | 132.2 kB | 42.0 kB | on `/chat` only |
| `LandingPage` | 25.3 kB | 7.7 kB | signed-out home only |
| 18 other route/shared chunks | 0.3–10 kB each | ≤ 3.5 kB | per route |
| Inter font subsets (7 × woff2) | 10–85 kB | — | per `unicode-range`; Latin only for English text |

All routes are already lazy (`App.jsx`); Markdown is split out of the initial load. **No change**: the initial chunk is the React runtime plus the sign-in screens it needs. Build time 1.9 s.

## 2. Change 1 — streaming render (M4)

**Before:** every SSE token produced a new messages array; `ChatPage` re-rendered every `Message`, and every assistant message re-parsed its Markdown. Cost grew with conversation length.

**After:** `Message` is memoized (`memo`), and `onRetry` is the stable `chat.retry` (called with the message id) instead of a new closure per render. `useChat` already replaces only the changed message object, so a token re-renders only the streaming message. No profiling-free memoization elsewhere.

| Measurement (new test, 40 earlier messages, 40 tokens, one per macrotask) **[L]** | Before | After |
|---|---|---|
| Markdown parses during the stream | 840 (21 per token) | **40 (1 per token)** |
| Time to apply 40 tokens (jsdom) | 414 ms | **89 ms** |

Token batching per animation frame was considered and **not** added: with memoization one token costs one Markdown parse of one message, and the stream rate (tens of tokens/s) is already below the frame rate.

## 3. Change 2 — polling in hidden tabs (M5)

**Before:** while any document was queued/processing, the documents list polled every 3 s even in a background tab.
**After:** no polls while `document.hidden`; one refresh when the tab becomes visible, then normal polling (or none if everything finished). Error backoff and the 5-error stop are unchanged.

Effect: a background tab with a processing document makes 0 requests instead of 20 per minute (**[C]**, follows from the interval). Not measured in a browser.

## 4. Reviewed, not changed

| Item | Decision | Reason |
|---|---|---|
| Virtualized lists | Not added | Documents and conversations are paginated (50 per page); messages now re-render only when changed. |
| Dashboard fetches 100 documents for 5 rows | Unchanged | It also computes status counts from that sample (`STATS_SAMPLE`); a stats endpoint would be a backend API change for a small gain. |
| Request deduplication | Not added | No duplicate requests found beyond the polling covered above. |
| Sidebar re-render per token | Unchanged | Its list is small and contains no Markdown; not measured as a cost. |

## 5. Tests **[L]**

| Suite | Result |
|---|---|
| New `src/test/chatRender.p38.test.jsx` (≤ 2 parses per token; fails on the old code with 21) | **1/1 passed** |
| `src/test/documents.test.jsx` + new hidden-tab polling test | passed |
| `src/test/chat.test.jsx` (incl. Retry on failed turns) | passed |
| 3 files together | **33/33 passed** |

The full frontend suite and production build run in Step 3.10.
