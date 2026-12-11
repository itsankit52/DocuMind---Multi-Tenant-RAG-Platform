import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toApiError } from '../api/client';
import { authApi } from './apiMock';
import { renderApp, resetApiMocks, unauthorized, USER } from './utils';

vi.mock('../api/endpoints', () => import('./apiMock'));

// Audit SEC-04: forgot password → emailed /reset-password#token=… → new password; and changing
// the password from the account page.
const TOKEN = 'r'.repeat(21) + '-' + 'S'.repeat(21);

describe('Forgot password', () => {
  beforeEach(() => {
    resetApiMocks();
    authApi.me.mockRejectedValue(unauthorized());
  });

  it('is linked from the sign-in page', async () => {
    renderApp('/login');
    expect(await screen.findByRole('link', { name: 'Forgot your password?' })).toHaveAttribute('href', '/forgot-password');
  });

  it('sends the address and shows the same message whatever the answer means', async () => {
    authApi.requestPasswordReset.mockResolvedValue({ message: 'x' });
    renderApp('/forgot-password');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Email me a link' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter your email address.');
    expect(authApi.requestPasswordReset).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText('Email'), ' alice@example.com ');
    await user.click(screen.getByRole('button', { name: 'Email me a link' }));
    expect(authApi.requestPasswordReset).toHaveBeenCalledWith('alice@example.com');
    expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeInTheDocument();
    expect(screen.getByText(/If an account exists for this address/)).toBeInTheDocument();
  });

  it('shows a server failure and keeps the form', async () => {
    authApi.requestPasswordReset.mockRejectedValue(toApiError(503, 'Password reset by email is temporarily unavailable. Please try again later.'));
    renderApp('/forgot-password');
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Email'), 'alice@example.com');
    await user.click(screen.getByRole('button', { name: 'Email me a link' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('temporarily unavailable');
    expect(screen.getByRole('heading', { name: 'Reset your password' })).toBeInTheDocument();
  });
});

describe('Reset password link', () => {
  beforeEach(() => {
    resetApiMocks();
    authApi.me.mockRejectedValue(unauthorized());
  });

  function openLink(token = TOKEN) {
    window.history.replaceState(null, '', `/reset-password#token=${token}`);
    return renderApp('/reset-password');
  }
  async function choose(password = 'NewPassword1!', confirm = password) {
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('New password'), password);
    await user.type(screen.getByLabelText('Confirm new password'), confirm);
    await user.click(screen.getByRole('button', { name: 'Set new password' }));
  }

  it('removes the token from the URL, sends it once with the new password, then points to sign-in', async () => {
    authApi.resetPassword.mockResolvedValue({ reset: true });
    openLink();
    expect(await screen.findByRole('heading', { name: 'Choose a new password' })).toBeInTheDocument();
    expect(window.location.href).not.toContain(TOKEN);
    expect(authApi.resetPassword).not.toHaveBeenCalled();
    await choose();
    expect(await screen.findByRole('heading', { name: 'Password changed' })).toBeInTheDocument();
    expect(authApi.resetPassword).toHaveBeenCalledTimes(1);
    expect(authApi.resetPassword).toHaveBeenCalledWith(TOKEN, 'NewPassword1!');
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
  });

  it('validates before calling the API', async () => {
    openLink();
    await choose('short');
    expect(await screen.findByRole('alert')).toHaveTextContent('at least 8 characters');
    await choose('XXXXXXXX', 'YYYYYYYY');
    expect(await screen.findByRole('alert')).toHaveTextContent('Passwords do not match.');
    expect(authApi.resetPassword).not.toHaveBeenCalled();
  });

  it('an unusable link offers a new one; a malformed one never calls the API', async () => {
    authApi.resetPassword.mockRejectedValue(toApiError(400, 'This password reset link is invalid or has expired.'));
    openLink();
    await choose();
    expect(await screen.findByRole('heading', { name: 'Link not valid' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ask for a new link' })).toHaveAttribute('href', '/forgot-password');
  });

  it('a malformed token never calls the API', async () => {
    openLink('short');
    expect(await screen.findByRole('heading', { name: 'Link not valid' })).toBeInTheDocument();
    expect(authApi.resetPassword).not.toHaveBeenCalled();
    expect(window.location.href).not.toContain('short');
  });
});

describe('Account page: change password', () => {
  beforeEach(() => {
    resetApiMocks();
    authApi.securityEvents.mockResolvedValue({ events: [{ id: 'e1', event: 'PASSWORD_CHANGED', createdAt: '2026-12-01T10:00:00Z' }] });
  });
  const signedInWith = (methods) => authApi.me.mockResolvedValue({
    user: { ...USER, authMethods: methods }, organizations: [], googleSignInEnabled: false,
  });
  const form = () => screen.getByRole('form', { name: 'Change password' });

  it('checks the fields, sends current and new password, and confirms', async () => {
    signedInWith({ password: true, google: false });
    authApi.changePassword.mockResolvedValue({ changed: true });
    renderApp('/settings/account');
    await screen.findByRole('form', { name: 'Change password' });
    const user = userEvent.setup();
    const f = within(form());
    await user.click(f.getByRole('button', { name: 'Change password' }));
    expect(f.getByRole('alert')).toHaveTextContent('Enter your current password.');
    await user.type(f.getByLabelText('Current password'), 'OldPassword1!');
    await user.type(f.getByLabelText('New password'), 'NewPassword1!');
    await user.type(f.getByLabelText('Confirm new password'), 'NewPassword2!');
    await user.click(f.getByRole('button', { name: 'Change password' }));
    expect(f.getByRole('alert')).toHaveTextContent('Passwords do not match.');
    expect(authApi.changePassword).not.toHaveBeenCalled();

    await user.clear(f.getByLabelText('Confirm new password'));
    await user.type(f.getByLabelText('Confirm new password'), 'NewPassword1!');
    await user.click(f.getByRole('button', { name: 'Change password' }));
    expect(authApi.changePassword).toHaveBeenCalledWith('OldPassword1!', 'NewPassword1!');
    expect(await f.findByText('Password changed. Every other session was signed out.')).toBeInTheDocument();
    expect(f.getByLabelText('Current password')).toHaveValue('');
    expect(screen.getByText('Password changed; other sessions signed out')).toBeInTheDocument(); // activity label
  });

  it('shows a wrong current password', async () => {
    signedInWith({ password: true, google: false });
    authApi.changePassword.mockRejectedValue(toApiError(401, 'Incorrect password.', 'INCORRECT_PASSWORD'));
    renderApp('/settings/account');
    await screen.findByRole('form', { name: 'Change password' });
    const user = userEvent.setup();
    const f = within(form());
    await user.type(f.getByLabelText('Current password'), 'wrong');
    await user.type(f.getByLabelText('New password'), 'NewPassword1!');
    await user.type(f.getByLabelText('Confirm new password'), 'NewPassword1!');
    await user.click(f.getByRole('button', { name: 'Change password' }));
    expect(await f.findByRole('alert')).toHaveTextContent('Incorrect password.');
  });

  it('is not offered to an account without a password', async () => {
    signedInWith({ password: false, google: true });
    renderApp('/settings/account');
    expect(await screen.findByText('Linked')).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Change password' })).not.toBeInTheDocument();
  });
});
