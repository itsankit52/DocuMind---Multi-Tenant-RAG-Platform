import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, SESSION_NOT_KEPT, crossSiteApiHost, http, normalizeError, sessionNotKeptError, sessionNotKeptMessage, setActiveOrganizationId, setSessionExpiredHandler, toApiError } from '../api/client';

/** Route axios requests to a stub instead of the network. */
function stubAdapter(handler) {
  const calls = [];
  http.defaults.adapter = async (config) => {
    calls.push(config);
    const { status, data = {} } = await handler(config, calls.length);
    const response = { status, data, headers: {}, config, statusText: '' };
    if (status >= 200 && status < 300) return response;
    const err = new Error(`status ${status}`);
    err.response = response;
    err.config = config;
    err.isAxiosError = true;
    throw err;
  };
  return calls;
}

const originalAdapter = http.defaults.adapter;
beforeEach(() => setActiveOrganizationId('org-a'));
afterEach(() => {
  http.defaults.adapter = originalAdapter;
  setSessionExpiredHandler(null);
  setActiveOrganizationId(null);
});

describe('HTTP client', () => {
  it('sends cookies and the active organization header, but never an Authorization token', async () => {
    const calls = stubAdapter(() => ({ status: 200, data: { data: {} } }));
    await http.get('/documents');
    expect(calls[0].withCredentials).toBe(true);
    expect(calls[0].headers['X-Organization-Id']).toBe('org-a');
    expect(calls[0].headers.Authorization).toBeUndefined();
  });

  it('on 401 refreshes the cookie session once and retries the request', async () => {
    const calls = stubAdapter((config) => {
      if (config.url === '/auth/refresh') return { status: 200 };
      const retried = calls.filter(c => c.url === '/documents').length > 1;
      return retried ? { status: 200, data: { data: { ok: true } } } : { status: 401 };
    });
    const res = await http.get('/documents');
    expect(res.data.data.ok).toBe(true);
    expect(calls.map(c => c.url)).toEqual(['/documents', '/auth/refresh', '/documents']);
  });

  it('concurrent 401s share one refresh request', async () => {
    let docCalls = 0;
    const calls = stubAdapter(async (config) => {
      if (config.url === '/auth/refresh') {
        await new Promise(r => setTimeout(r, 10));
        return { status: 200 };
      }
      docCalls += 1;
      return docCalls <= 2 ? { status: 401 } : { status: 200, data: { data: {} } };
    });
    await Promise.all([http.get('/documents'), http.get('/documents')]);
    expect(calls.filter(c => c.url === '/auth/refresh')).toHaveLength(1);
  });

  it('when refresh fails the session-expired handler runs and a 401 ApiError is thrown', async () => {
    const expired = vi.fn();
    setSessionExpiredHandler(expired);
    stubAdapter(() => ({ status: 401 }));
    await expect(http.get('/documents')).rejects.toMatchObject({ status: 401, name: 'ApiError' });
    expect(expired).toHaveBeenCalledTimes(1);
  });

  // Audit FE-08: a wrong re-entered password must not look like an expired session.
  it('a 401 with code INCORRECT_PASSWORD is not refreshed and reads "Incorrect password."', async () => {
    const expired = vi.fn();
    setSessionExpiredHandler(expired);
    const calls = stubAdapter(() => ({ status: 401, data: { message: 'Incorrect password.', code: 'INCORRECT_PASSWORD' } }));
    const err = await http.post('/auth/google/link', { password: 'x' }).catch(e => e);
    expect(err).toMatchObject({ status: 401, code: 'INCORRECT_PASSWORD', message: 'Incorrect password.' });
    expect(calls.map(c => c.url)).toEqual(['/auth/google/link']);
    expect(expired).not.toHaveBeenCalled();
  });

  it('an expired access token on a password check is refreshed, then the check runs again', async () => {
    const calls = stubAdapter((config) => {
      if (config.url === '/auth/refresh') return { status: 200 };
      const retried = calls.filter(c => c.url === '/auth/password/change').length > 1;
      return retried
        ? { status: 401, data: { message: 'Incorrect password.', code: 'INCORRECT_PASSWORD' } }
        : { status: 401, data: { message: 'Invalid or expired token. Please log in again.' } };
    });
    const err = await http.post('/auth/password/change', {}).catch(e => e);
    expect(err).toMatchObject({ status: 401, message: 'Incorrect password.' });
    expect(calls.map(c => c.url)).toEqual(['/auth/password/change', '/auth/refresh', '/auth/password/change']);
  });

  it('normalizes server errors without leaking internals', async () => {
    stubAdapter(() => ({ status: 500, data: { message: 'relation "documents" does not exist', stack: 'Error\n at db.js:1' } }));
    const err = await http.get('/documents').catch(e => e);
    expect(err.message).toBe('Something went wrong on the server. Please try again.');
    expect(err.message).not.toMatch(/relation|stack/);
  });

  it('maps each status family to a user-friendly message', () => {
    expect(toApiError(400, 'Message content is required.').message).toBe('Message content is required.');
    expect(toApiError(403, 'raw').message).toMatch(/permission/);
    expect(toApiError(404, 'Conversation not found.').message).toBe('Conversation not found.');
    expect(toApiError(409, 'Key reused').message).toBe('Key reused');
    expect(toApiError(413).message).toMatch(/too large/);
    expect(toApiError(429, 'raw').message).toMatch(/Too many requests/);
    expect(toApiError(502).message).toMatch(/server/);
    expect(toApiError(0).message).toMatch(/reach the server/);
    expect(normalizeError(new TypeError('Network Error')).status).toBe(0);
  });
});

describe('Blocked session cookie message (temporary cross-site fallback)', () => {
  const PAGE = 'https://documind52.onrender.com/login';

  it('detects an API on another host, and none when the API is same-origin', () => {
    expect(crossSiteApiHost('https://documind-api-lkeg.onrender.com/api', PAGE)).toBe('documind-api-lkeg.onrender.com');
    expect(crossSiteApiHost('/api', PAGE)).toBeNull();
    expect(crossSiteApiHost('https://documind52.onrender.com/api', PAGE)).toBeNull();
    expect(crossSiteApiHost('::not a url::', 'not a url either')).toBeNull();
  });

  it('names the API host only when it is cross-site, and never includes tokens', () => {
    const cross = sessionNotKeptMessage('documind-api-lkeg.onrender.com');
    expect(cross).toMatch(/blocked the sign-in cookie/);
    expect(cross).toContain('Allow cookies for documind-api-lkeg.onrender.com');
    const same = sessionNotKeptMessage(null);
    expect(same).toMatch(/could not be kept/);
    expect(same).not.toMatch(/third-party/);
  });

  it('is a distinct error code, so it can never be confused with invalid credentials', () => {
    const err = sessionNotKeptError();
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe(SESSION_NOT_KEPT);
    expect(err.status).not.toBe(401);
  });
});
