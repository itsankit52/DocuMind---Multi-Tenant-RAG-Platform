# Phase 4.7: Security and Tenant Isolation Audit

Date: 2026-12-09 · Baseline: `main` = `e44f743` (production API and worker) · Type: static code review plus local test evidence.

**Labels used in this report:**

| Label | Meaning |
|---|---|
| [L] | Local code or local test evidence |
| [D] | Documented in the repository (e.g. `render.yaml`) |
| [U] | Unknown or unverified |

No production system was queried or changed for this phase.

## 1. Phase summary

I reviewed authentication, authorization, PostgreSQL row-level security (RLS), Qdrant, object storage, API hardening and the RAG path. I re-checked each finding against the source before including it.

The core tenant-isolation controls are sound:
- forced RLS on every tenant table, with fail-closed tenant context;
- a mandatory `organization_id` filter on Qdrant search, plus a PostgreSQL cross-check of every search hit;
- storage keys built on the server from RLS-visible rows;
- citations taken only from server-side retrieval.

I found **no cross-tenant read or write path** in the code. The findings are about access *within* an organization and about how accounts join one (H1, M1, M2), plus abuse controls (M3) and some lower-severity hardening.

**No security code was changed in this phase.** Each material fix changes product behaviour or needs infrastructure (email delivery), so each needs your decision. See section 7.

## 2. Repository findings: controls verified sound [L]

| Area | Evidence |
|---|---|
| Passwords | Hashed with argon2; login timing is equalised with a dummy hash; login failures return one uniform message (`auth.service.js`) |
| JWT | HS256 pinned and the `typ` claim checked; access and refresh secrets must differ in production; user status is re-read from the database on every request (`middleware/auth.js`, `env.js`) |
| Refresh tokens | Stored only as hashes and rotated under `FOR UPDATE`; reusing one revokes its whole token family; logout revokes the family (`refresh-tokens.js`) |
| Cookies | HttpOnly; SameSite defaults to Strict; Secure in production (`session-cookies.js`) |
| Google OAuth | Single-use state bound to the browser; PKCE (S256); nonce; ID token signature, audience and issuer checked; `email_verified === true` required; accounts are not merged on matching email (`google.oauth.js:99`, `google.service.js`) |
| Roles | `checkRole` on every document, RAG and conversation route. Org-admin actions are re-checked under a row lock, and the last admin cannot be removed. An invitation's role comes from the stored row, never from the client |
| RLS | FORCE RLS on documents, jobs, chunks, conversations, messages, citations, audit_logs and invitations. Policies use `USING` and `WITH CHECK` on `app.current_tenant`; when the tenant is unset, NULL matches nothing (fail-closed). The tenant is set with `set_config(…, true)` and `SET LOCAL ROLE`, which are transaction-local and so do not leak across pooled connections |
| Database roles | `documind_api` and `documind_worker` are NOBYPASSRLS and can only use `SET ROLE documind_app`, which is NOLOGIN and bound by RLS. The two SECURITY DEFINER functions pin `search_path`, are STRICT, validate their input and have PUBLIC EXECUTE revoked |
| Qdrant | `search` always forces an `organization_id` must-filter, and retrieval adds an `embedding_version` filter. Every hit is re-read in PostgreSQL under RLS and the organisation compared again (`retrieval.service.js`). Upserts require `organization_id` taken from the RLS-visible job row. Delete-by-document filters on both organisation and document. The query-embedding cache key includes the organisation |
| Object storage | Keys follow `organizations/<orgId>/documents/<uuidv7>/…` and are built on the server. Download and delete use `storage_key` from an RLS-read row, with no presigned URLs. Uploads must pass an extension allowlist and a magic-byte check; DOCX files are also checked for zip bombs. The stored content type comes from the extension. Limits: 10 MB, 1 file. pdfjs runs with `isEvalSupported:false` (mitigates CVE-2024-4367) |
| API | All SQL is parameterised; I found no injection. CORS uses an allowlist, and `*` is refused in production. Origin checks act as CSRF protection. Body limit 1 MB. CSP is `default-src 'none'`, with HSTS. Production errors are sanitised. The logger redacts content, question, answer, prompt, token and related keys |
| RAG | Citations come only from retrieval results and are inserted under RLS with `EXISTS` checks. Only `ready`, non-deleted documents are searched. Delimiters in document text and chat history are neutralised |
| New Phase 4.5 timing log | Logs numbers and outcome codes only. A test asserts that no question/answer text, document name or user/org/conversation id appears, and that no field is redacted (`tests/streaming/chat_timing_log.test.js`) |

## 3. Findings (each verified in code)

| ID | Sev | Finding | Evidence [L] | Impact | Recommended fix | Regression risk |
|---|---|---|---|---|---|---|
| H1 | High | Password registration activates an account for **any email without proving ownership**. Membership is then granted by email: admin "add member" and invitation acceptance both match on email | `auth.service.js:34-44` (no verification step); `org.controller.js` add-member does `findByEmail`; only the Google path requires `email_verified` | An attacker pre-registers `victim@corp.com`. When an admin later adds or invites that address, the attacker gets the role and that organisation's documents. The real owner is also blocked from signing up | Require email verification before add-member or invite acceptance applies to an account, or allow those only for Google-verified identities | Medium: needs email delivery (a new service, which needs approval) and affects existing unverified accounts |
| M1 | Medium | Conversations are **not owner-scoped** for list, read or post; only rename and delete check the owner | `conversation.repository.js:42-52` lists with no `user_id` filter; tests treat conversations as shared | Any member, including a viewer, can read colleagues' chats. They can also post into them, which plants text in the owner's later prompt history | A product decision: either scope to the owner (with an admin exception), or document conversations as org-shared and block posting into others' conversations | Medium: the frontend and tests assume sharing |
| M2 | Medium | Add-member adds or re-activates **any registered user by email without consent**. It returns 404 for unknown emails | `org.controller.js` add-member route; `setMemberRole` upsert | Anyone can create an organisation, so this is an email-registration oracle (rate-limited to 60 per 15 min). Users who were removed can be re-added silently | Route new members through invitations only, with a uniform response | Low to medium |
| M3 | Medium | **No rate limit on upload or reprocess**, which trigger paid embedding work. The RAG limiter is keyed per tenant and fails open when Redis is down | `document.controller.js:42,208` have only `checkRole`; `app.js:79-83` keys the limiter on `ratelimit:rag:${tenantId}`; `rate-limiter.js` defaults to fail-open | Storage and Workers AI cost abuse; one user can use up the organisation's quota | Add a per-user upload/reprocess limiter, and use `memoryFallback` (already supported) on the AI limiters | Low |
| L1 | Low | Registration returns "Email already registered" | `auth.service.js:38-40` | Reveals which emails have accounts | A uniform response (fits with H1) | Low |
| L2 | Low | Raw worker error text is stored and shown to every member | `processor.js:427,444` write `procErr.message`; `document.service.js:269` returns `errorLog` | Internal storage or AI error detail is visible to viewers | Store a fixed error code or sanitised text | Low |
| L3 | Low | The access token is also returned in the JSON body. The refresh token is accepted from the body. The access JWT is not revoked at logout (it lives 15 min) | `auth.controller.js` | Page scripts can read the token, which weakens HttpOnly; it remains usable for up to 15 min after logout | Drop the token from the body once the frontend no longer reads it; add a short deny-list | Medium |
| L4 | Low | `documind_app` keeps UPDATE on `users` and `memberships`, and full rights on `outbox_events`. Migration 016 revoked only DELETE | `migrations/016:31-32` | Defence in depth: a query bug inside a tenant transaction could touch another organisation's identity rows | Revoke UPDATE where not needed (needs a migration, which needs approval) | Medium |
| L5 | Low | Some invalid input ends in a 500 instead of a 400: organisation name has no maximum length; filenames are not truncated; document ids that are not UUIDs reach PostgreSQL; a non-numeric `scoreThreshold` becomes NaN | `org.controller.js`, `document.service.js:19-28`, `rag.controller.js:36` | Noisy errors only. **Correction to the audit draft:** a non-numeric `topK` is *not* a problem, because `NaN \|\| 5` falls back to 5 (`retrieval.service.js:53`) | Add maximum lengths, UUID parameter checks and numeric validation | Low |
| I1 | Info | Prompt injection through uploaded documents is only partly mitigated (system prompt plus delimiter neutralisation) | `cloudflare-llm.provider.js` | A document can steer answers for its whole organisation | Show sources (already done); consider output checks | — |
| I2 | Info | Answer and document-name fields are returned unescaped as JSON | — | Safe in the current frontend: react-markdown with `skipHtml`, no images, no innerHTML (`MessageContent.jsx`), verified [L] | Keep it that way | — |
| I3 | Info | Document responses include `storage_key`, `checksum` and `uploaded_by` (`SELECT *`) | `document.repository.js` | Internal fields are exposed to members | Return an explicit column list | Low |
| I4 | Info | `TRUST_PROXY` defaults to off. **Correction to the audit draft:** `render.yaml:50` sets `TRUST_PROXY: '1'` [D]; the live dashboard value is [U] | `env.js:160`, `render.yaml:50` | If unset in production, all clients would share IP-based limits | Confirm in the Render dashboard (read-only) | — |
| I5 | Info | The legacy `documind_runtime` role has BYPASSRLS on self-hosted databases | `migrations/007:20` | No effect inside tenant transactions (SET ROLE drops it) | Make it NOLOGIN once rollback is no longer needed | Low |

**Unverified [U]:**
- whether the production `DATABASE_URL` logs in as `documind_api` (not checked: that would mean reading secrets);
- whether the B2 bucket is private (that is not set in code).

## 4. Changes

None in this phase. The Phase 4.5 timing log was reviewed here for leakage; its test covers that.

## 5. Test results

**Executed [L]:** `tests/streaming/chat_timing_log.test.js` includes the no-leak assertions. Its result is in the Phase 4.5 report and the final report.

**Existing isolation suites (all executed in the Phase 4.4 full-suite run, 72/72 files passed):**
- `tests/security/isolation`, `tenant_preamble`, `org_hardening`, `member_removal`;
- `tests/runtime_role/*`;
- `tests/rag/retrieval_payload_p34`, `query_embedding_cache`.

**Gaps (no tests exist):**
- a viewer reading or posting into another member's conversation (M1);
- registering someone else's email (H1);
- an upload rate limit (M3);
- raw `errorLog` exposure (L2).

I did not add tests for these: they would encode the current behaviour, which is exactly what is under decision.

## 6. Security and regression

The phase changed no code, so there is no regression risk from it. The Phase 4.5 and 4.6 changes were re-checked:
- **Timing log:** no text or identifiers are logged.
- **Publish timeout:** the event stays in the transactional outbox, so no job is lost; at most a duplicate message, which `claimJob` absorbs.

## 7. Git and deployment status

| Step | Status |
|---|---|
| Local | Report only |
| Commit | No |
| Push | No |
| Deploy | No |
| Production verification | Not applicable |

## 8. Next step (needs your decision)

1. **H1:** choose email verification (needs an email provider, which is a new service) or Google-only membership.
2. **M1:** decide whether conversations are private or org-shared.
3. **M3 (low risk, can be done next):** add a per-user upload/reprocess limiter and memory fallback for the AI limiters.
4. **Then:** M2/L1 together with H1, and L2/L5/I3 as a small hardening batch.
5. **L4:** a migration, only with approval.
