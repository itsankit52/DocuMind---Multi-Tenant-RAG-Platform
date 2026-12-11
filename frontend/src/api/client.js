/**
 * Central HTTP client for the DocuMind API.
 *
 * - Auth uses the backend's HTTP-only cookies. JavaScript never reads or stores tokens.
 * - X-Organization-Id is attached from the active organization, which is only ever set
 *   from memberships returned by the backend (see AuthContext). The backend re-validates
 *   membership on every request; this header is a selector, not an authority.
 * - On 401 the client performs ONE shared cookie refresh and retries the request once.
 *   If the server refuses the refresh (400/401), the registered session-expired handler runs
 *   (AuthContext logs out); if the refresh merely failed (503, 429, network), the request
 *   fails with that retryable error and the session is kept (audit FE-03).
 * - Errors are normalized to ApiError with a user-safe message (no stacks/internals).
 */

import axios from 'axios';

export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

let activeOrganizationId = null;
let onSessionExpired = () => {};
let refreshPromise = null;

export function setActiveOrganizationId(id) {
  activeOrganizationId = id || null;
}

export function getActiveOrganizationId() {
  return activeOrganizationId;
}

export function setSessionExpiredHandler(handler) {
  onSessionExpired = typeof handler === 'function' ? handler : () => {};
}

/** Report that the cookie session could not be refreshed (used by non-axios callers such as SSE). */
export function notifySessionExpired() {
  onSessionExpired();
}

const SAFE_MESSAGES = {
  0: 'Unable to reach the server. Check your connection and try again.',
  401: 'Your session has expired. Please sign in again.',
  403: 'You do not have permission to perform this action.',
  404: 'The requested item was not found.',
  409: 'This request conflicts with the current state. Please try again.',
  413: 'The file is too large.',
  429: 'Too many requests. Please wait a moment and try again.',
  500: 'Something went wrong on the server. Please try again.',
  503: 'The service is temporarily unavailable. Please try again shortly.',
};

// Statuses whose server message is a validated, user-facing explanation.
const PASS_THROUGH = new Set([400, 404, 409, 413]);

export class ApiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code || null;
  }
}

/**
 * The server accepted a sign-in but the very next /auth/me still had no session: the browser
 * did not keep or send the session cookie. When the API is on another site (the frontend and
 * API on separate *.onrender.com hosts), that is third-party cookie blocking (Safari, Brave,
 * private windows, strict tracking protection). Only raised right after a successful sign-in,
 * never for an ordinary signed-out visit.
 */
export const SESSION_NOT_KEPT = 'SESSION_NOT_KEPT';

/** Host of the API when it is on a different host than this page, else null. */
export function crossSiteApiHost(base = API_BASE_URL, pageUrl = globalThis.location?.href) {
  try {
    const api = new URL(base, pageUrl);
    return api.host !== new URL(pageUrl).host ? api.host : null;
  } catch {
    return null;
  }
}

export function sessionNotKeptMessage(apiHost = crossSiteApiHost()) {
  return apiHost
    ? `You were signed in, but your browser blocked the sign-in cookie, so the session could not be kept. `
      + `This happens in browsers that block third-party cookies (for example Safari, Brave or private windows). `
      + `Allow cookies for ${apiHost} in your browser settings, or use another browser, then sign in again.`
    : 'You were signed in, but the session could not be kept. Check that cookies are enabled, then sign in again.';
}

export function sessionNotKeptError() {
  return new ApiError(0, sessionNotKeptMessage(), SESSION_NOT_KEPT);
}

// Stable machine-readable codes the backend may add (e.g. ALREADY_ORGANIZATION_MEMBER).
const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const INCORRECT_PASSWORD = 'INCORRECT_PASSWORD';

/** Convert any failure into an ApiError with a message that is safe to display. */
export function toApiError(status, serverMessage, serverCode) {
  const s = Number(status) || 0;
  let message = SAFE_MESSAGES[s] || (s >= 500 ? SAFE_MESSAGES[500] : 'The request could not be completed.');
  if (PASS_THROUGH.has(s) && typeof serverMessage === 'string' && serverMessage.trim()) {
    message = serverMessage.trim().slice(0, 300);
  }
  const code = typeof serverCode === 'string' && ERROR_CODE_RE.test(serverCode) ? serverCode : null;
  if (s === 401 && code === INCORRECT_PASSWORD) message = 'Incorrect password.';
  return new ApiError(s, message, code);
}

export function normalizeError(err) {
  if (err instanceof ApiError) return err;
  if (axios.isCancel(err) || err?.name === 'AbortError' || err?.name === 'CanceledError') {
    const e = new ApiError(0, 'Request cancelled.');
    e.cancelled = true;
    return e;
  }
  if (err?.response) {
    return toApiError(err.response.status, err.response.data?.message, err.response.data?.code);
  }
  // Never log the error object itself: an AxiosError carries the request config, including
  // the body (e.g. an invitation token) and query parameters.
  if (import.meta.env.DEV && err) console.warn('[api] network error', err.code || err.message || 'unknown');
  return toApiError(0);
}

// Audit FE-02: no request may hang forever. 60 s covers a free-plan cold start (~20-50 s);
// uploads opt out per request (timeout: 0) because large files on slow links take longer.
export const REQUEST_TIMEOUT_MS = 60000;

export const http = axios.create({
  baseURL: API_BASE_URL,
  withCredentials: true,
  timeout: REQUEST_TIMEOUT_MS,
  headers: { Accept: 'application/json' },
});

http.interceptors.request.use((config) => {
  if (activeOrganizationId && !config.skipOrgHeader) {
    config.headers['X-Organization-Id'] = activeOrganizationId;
  }
  return config;
});

/**
 * Refresh the cookie session once, shared by all concurrent callers. Resolves to
 *   { ok: true }                    — refreshed; retry the request
 *   { ok: false, expired: true }    — the server refused the session (400/401): signed out
 *   { ok: false, expired: false, error } — the refresh could not be done right now (503 "session
 *     still valid", 429, network, timeout). Audit FE-03: that is NOT an expired session; the
 *     caller reports `error` (retryable) and the user stays signed in.
 */
export function refreshSession() {
  if (!refreshPromise) {
    refreshPromise = http
      .post('/auth/refresh', null, { skipAuthRefresh: true, skipOrgHeader: true })
      .then(() => ({ ok: true }))
      .catch((err) => {
        const e = normalizeError(err);
        return e.status === 400 || e.status === 401
          ? { ok: false, expired: true }
          : { ok: false, expired: false, error: e };
      })
      .finally(() => { refreshPromise = null; });
  }
  return refreshPromise;
}

http.interceptors.response.use(
  (res) => res,
  async (err) => {
    const { config, response } = err;
    // Audit FE-08: a wrong re-entered password (code INCORRECT_PASSWORD) is not an expired session.
    if (response?.status === 401 && config && !config.skipAuthRefresh && !config._retried
        && response.data?.code !== INCORRECT_PASSWORD) {
      const refreshed = await refreshSession();
      if (refreshed.ok) {
        config._retried = true;
        return http(config);
      }
      if (!refreshed.expired) return Promise.reject(refreshed.error);
      onSessionExpired();
    }
    return Promise.reject(normalizeError(err));
  },
);
