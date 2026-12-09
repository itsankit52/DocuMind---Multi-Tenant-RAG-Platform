import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { toApiError } from '../api/client';
import { authApi } from './apiMock';
import { renderApp, resetApiMocks, unauthorized } from './utils';

vi.mock('../api/endpoints', () => import('./apiMock'));

// Phase 5.2: /verify-email#token=… confirms a sign-up. The token leaves the URL at once.
const TOKEN = 'a'.repeat(21) + '_' + 'B'.repeat(21);

function openLink(token = TOKEN) {
  window.history.replaceState(null, '', `/verify-email#token=${token}`);
  return renderApp('/verify-email');
}

describe('VerifyEmailPage', () => {
  beforeEach(() => {
    resetApiMocks();
    authApi.me.mockRejectedValue(unauthorized());
  });

  it('confirms once, removes the token from the URL and points to sign-in', async () => {
    authApi.verifyEmail.mockResolvedValue({ verified: true, created: true });
    openLink();
    expect(await screen.findByRole('heading', { name: 'Email confirmed' })).toBeInTheDocument();
    expect(screen.getByText(/Your account is ready/)).toBeInTheDocument();
    expect(authApi.verifyEmail).toHaveBeenCalledTimes(1);
    expect(authApi.verifyEmail).toHaveBeenCalledWith(TOKEN);
    expect(window.location.href).not.toContain(TOKEN);
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
  });

  it('an address that already has an account is told to sign in', async () => {
    authApi.verifyEmail.mockResolvedValue({ verified: true, created: false });
    openLink();
    expect(await screen.findByText(/already has an account/)).toBeInTheDocument();
  });

  it('an unusable link (400) shows one generic message and offers to sign up again', async () => {
    authApi.verifyEmail.mockRejectedValue(toApiError(400, 'This verification link is invalid or has expired.'));
    openLink();
    expect(await screen.findByRole('heading', { name: 'Link not valid' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign up again' })).toHaveAttribute('href', '/register');
  });

  it('a malformed or missing token never calls the API', async () => {
    openLink('short');
    expect(await screen.findByRole('heading', { name: 'Link not valid' })).toBeInTheDocument();
    expect(authApi.verifyEmail).not.toHaveBeenCalled();
    expect(window.location.href).not.toContain('short');
  });
});
