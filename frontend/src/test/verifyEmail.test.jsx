import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toApiError } from '../api/client';
import { authApi } from './apiMock';
import { renderApp, resetApiMocks, unauthorized } from './utils';

vi.mock('../api/endpoints', () => import('./apiMock'));

// Phase 5.2 / audit SEC-02: /verify-email#token=… confirms a sign-up and sets the password.
// The token leaves the URL at once.
const TOKEN = 'a'.repeat(21) + '_' + 'B'.repeat(21);

function openLink(token = TOKEN) {
  window.history.replaceState(null, '', `/verify-email#token=${token}`);
  return renderApp('/verify-email');
}

async function choosePassword(password = 'Password123!', confirm = password) {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText('Password'), password);
  await user.type(screen.getByLabelText('Confirm password'), confirm);
  await user.click(screen.getByRole('button', { name: 'Create account' }));
}

describe('VerifyEmailPage', () => {
  beforeEach(() => {
    resetApiMocks();
    authApi.me.mockRejectedValue(unauthorized());
  });

  it('asks for a password, confirms once, removes the token from the URL and points to sign-in', async () => {
    authApi.verifyEmail.mockResolvedValue({ verified: true, created: true });
    openLink();
    expect(await screen.findByRole('heading', { name: 'Choose your password' })).toBeInTheDocument();
    expect(window.location.href).not.toContain(TOKEN);
    expect(authApi.verifyEmail).not.toHaveBeenCalled(); // nothing is used until the password is chosen
    await choosePassword();
    expect(await screen.findByRole('heading', { name: 'Email confirmed' })).toBeInTheDocument();
    expect(screen.getByText(/Your account is ready/)).toBeInTheDocument();
    expect(authApi.verifyEmail).toHaveBeenCalledTimes(1);
    expect(authApi.verifyEmail).toHaveBeenCalledWith(TOKEN, 'Password123!');
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
  });

  it('validates the password before calling the API', async () => {
    openLink();
    await choosePassword('short');
    expect(await screen.findByRole('alert')).toHaveTextContent('at least 8 characters');
    await choosePassword('XXXXXXXX', 'YYYYYYYY'); // appended: "shortXXXXXXXX" vs "shortYYYYYYYY"
    expect(await screen.findByRole('alert')).toHaveTextContent('Passwords do not match.');
    expect(authApi.verifyEmail).not.toHaveBeenCalled();
  });

  it('an address that already has an account is told to sign in', async () => {
    authApi.verifyEmail.mockResolvedValue({ verified: true, created: false });
    openLink();
    await choosePassword();
    expect(await screen.findByText(/already has an account/)).toBeInTheDocument();
  });

  it('an unusable link (400) shows one generic message and offers to sign up again', async () => {
    authApi.verifyEmail.mockRejectedValue(toApiError(400, 'This verification link is invalid or has expired.'));
    openLink();
    await choosePassword();
    expect(await screen.findByRole('heading', { name: 'Link not valid' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign up again' })).toHaveAttribute('href', '/register');
  });

  it('a password the server rejects keeps the form and shows the reason', async () => {
    authApi.verifyEmail.mockRejectedValue(toApiError(400, 'Password must be at most 128 characters long'));
    openLink();
    await choosePassword();
    expect(await screen.findByRole('alert')).toHaveTextContent('at most 128 characters');
    expect(screen.getByRole('heading', { name: 'Choose your password' })).toBeInTheDocument();
  });

  it('a malformed or missing token never calls the API', async () => {
    openLink('short');
    expect(await screen.findByRole('heading', { name: 'Link not valid' })).toBeInTheDocument();
    expect(authApi.verifyEmail).not.toHaveBeenCalled();
    expect(window.location.href).not.toContain('short');
  });
});
