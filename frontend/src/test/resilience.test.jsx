/**
 * Audit FE-02..FE-05 through the REAL endpoints, axios interceptor and AuthContext; only the
 * axios transport adapter (and fetch for SSE) is stubbed.
 *  FE-02  public pages render without waiting for /auth/me; a slow check says the server is waking up
 *  FE-03  a refresh that FAILED (503, network) is not a session expiry
 *  FE-04  an /auth/me failure other than 401 offers a retry instead of the login page
 *  FE-05  a failed sign-out keeps the user signed in and says so
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, setActiveOrganizationId, setSessionExpiredHandler } from '../api/client';
import { streamChatMessage } from '../api/sse';
import { SessionLoader, WAKING_UP_AFTER_MS, WAKING_UP_TEXT } from '../components/ProtectedRoute';
import { ORG_A, USER, renderApp } from './utils';

const LANDING = 'Your organization’s knowledge, finally searchable.';
const EXPIRED = 'Your session has expired. Please sign in again.';
const SIGNED_IN_ME = { status: 200, data: { data: { user: USER, organizations: [ORG_A] } } };
const EMPTY_LISTS = { status: 200, data: { data: { documents: [], conversations: [], pagination: { totalCount: 0 } } } };

function stubAdapter(handler) {
  const calls = [];
  http.defaults.adapter = async (config) => {
    calls.push(config.url);
    const result = await handler(config);
    if (result.network) {
      const err = new Error('Network Error');
      err.config = config;
      err.isAxiosError = true;
      throw err;
    }
    const { status, data = {} } = result;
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
afterEach(() => {
  http.defaults.adapter = originalAdapter;
  setSessionExpiredHandler(null);
  setActiveOrganizationId(null);
  vi.useRealTimers();
});

describe('FE-03: a failed refresh is not an expired session', () => {
  it.each([
    ['503', { status: 503 }, 503],
    ['429', { status: 429 }, 429],
    ['network error', { network: true }, 0],
  ])('refresh %s → the request fails with that error and the expiry handler does not run', async (_n, refresh, status) => {
    const expired = vi.fn();
    setSessionExpiredHandler(expired);
    stubAdapter(config => (config.url === '/auth/refresh' ? refresh : { status: 401 }));
    await expect(http.get('/documents')).rejects.toMatchObject({ status });
    expect(expired).not.toHaveBeenCalled();
  });

  it('refresh 401 or 400 still expires the session', async () => {
    for (const status of [401, 400]) {
      const expired = vi.fn();
      setSessionExpiredHandler(expired);
      stubAdapter(config => (config.url === '/auth/refresh' ? { status } : { status: 401 }));
      await expect(http.get('/documents')).rejects.toMatchObject({ status: 401 });
      expect(expired).toHaveBeenCalledTimes(1);
    }
  });

  it('chat stream: 401 then a 503 refresh → retryable 503 error, session kept', async () => {
    const expired = vi.fn();
    setSessionExpiredHandler(expired);
    stubAdapter(() => ({ status: 503 }));
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 401, headers: { 'Content-Type': 'application/json' } }));
    await expect(streamChatMessage({ conversationId: 'c', content: 'q', onEvent: () => {}, fetchImpl }))
      .rejects.toMatchObject({ status: 503 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(expired).not.toHaveBeenCalled();
  });
});

describe('FE-04: /auth/me failing with something other than 401', () => {
  it('shows a retry screen (not the login page), and Retry loads the app', async () => {
    let meStatus = 503;
    stubAdapter((config) => {
      if (config.url === '/auth/me') return meStatus === 200 ? SIGNED_IN_ME : { status: meStatus };
      return EMPTY_LISTS;
    });
    renderApp('/documents');
    expect(await screen.findByRole('heading', { name: "DocuMind couldn't load your session" })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Sign in to continue' })).not.toBeInTheDocument();
    expect(screen.queryByText(EXPIRED)).not.toBeInTheDocument();

    meStatus = 200;
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Documents' })).toBeInTheDocument();
  });

  it('a 401 on /auth/me with a refresh that is down (503) is also retryable, not an expiry', async () => {
    stubAdapter(config => (config.url === '/auth/refresh' ? { status: 503 } : { status: 401 }));
    renderApp('/documents');
    expect(await screen.findByRole('heading', { name: "DocuMind couldn't load your session" })).toBeInTheDocument();
    expect(screen.queryByText(EXPIRED)).not.toBeInTheDocument();
  });
});

describe('FE-02: no full-page wait on public pages', () => {
  const never = () => new Promise(() => {});

  it('the landing page renders while /auth/me is still pending', async () => {
    stubAdapter(never);
    renderApp('/');
    expect(await screen.findByRole('heading', { level: 1, name: LANDING })).toBeInTheDocument();
  });

  it('the sign-in form renders while /auth/me is still pending', async () => {
    stubAdapter(never);
    renderApp('/login');
    expect(await screen.findByRole('heading', { name: 'Sign in to continue' })).toBeInTheDocument();
  });

  it('a browser that was signed in waits for the session instead of flashing the landing page', async () => {
    window.localStorage.setItem('documind.activeOrganization', ORG_A.organization_id);
    stubAdapter(never);
    renderApp('/');
    expect(await screen.findByText('Loading DocuMind…')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: LANDING })).not.toBeInTheDocument();
  });

  it('a slow session check says the server is waking up', () => {
    vi.useFakeTimers();
    render(<SessionLoader />);
    expect(screen.getByText('Loading DocuMind…')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(WAKING_UP_AFTER_MS); });
    expect(screen.getByText(WAKING_UP_TEXT)).toBeInTheDocument();
  });
});

describe('FE-05: sign-out that fails', () => {
  it('keeps the user signed in and shows the error; a later sign-out works', async () => {
    let logoutResult = { status: 503 };
    const calls = stubAdapter((config) => {
      if (config.url === '/auth/me') return SIGNED_IN_ME;
      if (config.url === '/auth/logout') return logoutResult;
      return EMPTY_LISTS;
    });
    renderApp('/documents');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText(/You are still signed in\./)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Documents' })).toBeInTheDocument();
    expect(calls).toContain('/auth/logout');

    logoutResult = { status: 200 };
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { name: 'Sign in to continue' })).toBeInTheDocument();
  });

  it('a 401 from sign-out means the session is already gone: signed out', async () => {
    stubAdapter((config) => {
      if (config.url === '/auth/me') return SIGNED_IN_ME;
      if (config.url === '/auth/logout') return { status: 401 };
      return EMPTY_LISTS;
    });
    renderApp('/documents');
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { name: 'Sign in to continue' })).toBeInTheDocument();
  });
});
