/**
 * /verify-email — uses the sign-up confirmation link and sets the password (Phase 5.2, audit
 * SEC-02). Public route.
 *
 * Links look like /verify-email#token=RAW_TOKEN. The fragment never reaches a server; it is read
 * once, removed from the address bar at once, kept only in component memory, and sent in one
 * POST together with the password chosen here. Never stored or logged. The password is chosen on
 * this page rather than at sign-up, so only the person who controls the mailbox can set it.
 * The backend answers every unusable link (unknown, used, expired) with the same 400.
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

export function VerifyEmailPage() {
  const [state, setState] = useState({ status: 'reading' }); // reading | form | done | invalid
  const [form, setForm] = useState({ password: '', confirm: '' });
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const token = useRef(null);

  useEffect(() => {
    // StrictMode runs this twice: the second run finds the fragment already removed and must
    // keep the token read by the first one.
    if (token.current) return;
    token.current = takeTokenFromUrl();
    setState({ status: token.current ? 'form' : 'invalid' });
  }, []);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const onSubmit = async (e) => {
    e.preventDefault();
    if (submitting) return;
    if (form.password.length < 8) return setError({ message: 'Password must be at least 8 characters.' });
    if (form.password.length > 128) return setError({ message: 'Password must be at most 128 characters.' });
    if (form.password !== form.confirm) return setError({ message: 'Passwords do not match.' });
    setSubmitting(true);
    setError(null);
    try {
      const result = await authApi.verifyEmail(token.current, form.password);
      setState({ status: 'done', created: Boolean(result?.created) });
    } catch (err) {
      if (err.status === 400 && INVALID_LINK_RE.test(err.message || '')) setState({ status: 'invalid' });
      else setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  if (state.status === 'reading') return null;
  if (state.status === 'form') {
    return (
      <AuthCard title="Choose your password">
        <p>Your email address is almost confirmed. Choose the password for your new account.</p>
        <form onSubmit={onSubmit} noValidate className="form">
          <label className="field-label" htmlFor="verify-password">Password</label>
          <PasswordInput id="verify-password" autoComplete="new-password"
            value={form.password} onChange={set('password')} required />
          <label className="field-label" htmlFor="verify-confirm">Confirm password</label>
          <PasswordInput id="verify-confirm" autoComplete="new-password"
            value={form.confirm} onChange={set('confirm')} required />
          <Alert error={error} />
          <button type="submit" className="btn btn-primary btn-block" disabled={submitting}>
            {submitting ? 'Creating account…' : 'Create account'}
          </button>
        </form>
      </AuthCard>
    );
  }
  if (state.status === 'done') {
    return (
      <AuthCard title="Email confirmed">
        <Alert tone="success" message={state.created
          ? 'Your account is ready. Sign in with the password you just chose.'
          : 'This email address already has an account, so no password was changed. Sign in to continue.'} />
        <Link to="/login" className="btn btn-primary btn-block">Sign in</Link>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Link not valid">
      <Alert message="This confirmation link is invalid, already used or expired. Sign up again to get a new link." />
      <Link to="/register" className="btn btn-secondary btn-block">Sign up again</Link>
      <p className="auth-switch">Already confirmed? <Link to="/login">Sign in</Link></p>
    </AuthCard>
  );
}
