/**
 * Password reset by email (audit SEC-04). Public routes.
 *
 * /forgot-password — asks for an email address. The backend answers the same whether or not the
 * address has an account, so this page always shows the same "check your email" message.
 *
 * /reset-password#token=… — the emailed link. As on /verify-email, the fragment never reaches a
 * server; it is read once, removed from the address bar at once, kept only in component memory
 * and sent in one POST with the new password. Using it signs out every session of the account.
 */

import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { authApi } from '../api/endpoints';
import { Alert } from '../components/Feedback';
import { PasswordInput } from '../components/PasswordInput';
import { AuthCard } from './AuthPages';

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const INVALID_LINK_RE = /link is invalid or has expired/i;

/** Token from the current URL fragment, which is removed from the address bar; or null. */
function takeTokenFromUrl(win = window) {
  const { hash, pathname, search } = win.location;
  if (!hash) return null;
  win.history.replaceState(win.history.state, '', `${pathname}${search}`);
  const token = new URLSearchParams(hash.replace(/^#/, '')).get('token');
  return TOKEN_RE.test(token || '') ? token : null;
}

/** Client-side checks shared with the change-password form. Returns an error message or null. */
export function newPasswordProblem(password, confirm) {
  if (password.length < 8) return 'Password must be at least 8 characters.';
  if (password.length > 128) return 'Password must be at most 128 characters.';
  if (password !== confirm) return 'Passwords do not match.';
  return null;
}

export function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [sent, setSent] = useState(false);

  const onSubmit = async (e) => {
    e.preventDefault();
    if (submitting) return;
    if (!email.trim()) return setError({ message: 'Enter your email address.' });
    setSubmitting(true);
    setError(null);
    try {
      await authApi.requestPasswordReset(email.trim());
      setSent(true);
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  if (sent) {
    return (
      <AuthCard title="Check your email">
        <Alert tone="success" message="If an account exists for this address, we sent it a link to choose a new password. The link expires in 1 hour." />
        <p className="auth-switch"><Link to="/login">Back to sign in</Link></p>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Reset your password">
      <p className="muted">Enter the email address of your account. We'll email you a link to choose a new password.</p>
      <form onSubmit={onSubmit} noValidate className="form">
        <label className="field-label" htmlFor="forgot-email">Email</label>
        <input id="forgot-email" className="input" type="email" autoComplete="email"
          value={email} onChange={e => setEmail(e.target.value)} required />
        <Alert error={error} />
        <button type="submit" className="btn btn-primary btn-block" disabled={submitting}>
          {submitting ? 'Sending…' : 'Email me a link'}
        </button>
      </form>
      <p className="auth-switch">Remembered it? <Link to="/login">Sign in</Link></p>
    </AuthCard>
  );
}

export function ResetPasswordPage() {
  const [state, setState] = useState('reading'); // reading | form | done | invalid
  const [form, setForm] = useState({ password: '', confirm: '' });
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const token = useRef(null);

  useEffect(() => {
    // StrictMode runs this twice: keep the token read by the first run.
    if (token.current) return;
    token.current = takeTokenFromUrl();
    setState(token.current ? 'form' : 'invalid');
  }, []);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const onSubmit = async (e) => {
    e.preventDefault();
    if (submitting) return;
    const problem = newPasswordProblem(form.password, form.confirm);
    if (problem) return setError({ message: problem });
    setSubmitting(true);
    setError(null);
    try {
      await authApi.resetPassword(token.current, form.password);
      setState('done');
    } catch (err) {
      if (err.status === 400 && INVALID_LINK_RE.test(err.message || '')) setState('invalid');
      else setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  if (state === 'reading') return null;
  if (state === 'form') {
    return (
      <AuthCard title="Choose a new password">
        <p className="muted">Choosing a new password signs you out on every device.</p>
        <form onSubmit={onSubmit} noValidate className="form">
          <label className="field-label" htmlFor="reset-password">New password</label>
          <PasswordInput id="reset-password" autoComplete="new-password"
            value={form.password} onChange={set('password')} required />
          <label className="field-label" htmlFor="reset-confirm">Confirm new password</label>
          <PasswordInput id="reset-confirm" autoComplete="new-password"
            value={form.confirm} onChange={set('confirm')} required />
          <Alert error={error} />
          <button type="submit" className="btn btn-primary btn-block" disabled={submitting}>
            {submitting ? 'Saving…' : 'Set new password'}
          </button>
        </form>
      </AuthCard>
    );
  }
  if (state === 'done') {
    return (
      <AuthCard title="Password changed">
        <Alert tone="success" message="Your password was changed and every session was signed out. Sign in with your new password." />
        {/* Full page load: any session state still held by this tab is gone on the server. */}
        <a href="/login" className="btn btn-primary btn-block">Sign in</a>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Link not valid">
      <Alert message="This password reset link is invalid, already used or expired. Ask for a new one." />
      <Link to="/forgot-password" className="btn btn-secondary btn-block">Ask for a new link</Link>
      <p className="auth-switch"><Link to="/login">Back to sign in</Link></p>
    </AuthCard>
  );
}
