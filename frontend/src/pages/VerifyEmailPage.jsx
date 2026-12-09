/**
 * /verify-email — uses the sign-up confirmation link (Phase 5.2). Public route.
 *
 * Links look like /verify-email#token=RAW_TOKEN. The fragment never reaches a server; it is read
 * once, removed from the address bar at once, and sent in one POST. Never stored or logged.
 * The backend answers every unusable link (unknown, used, expired) with the same 400.
 */

import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { authApi } from '../api/endpoints';
import { Alert, Spinner } from '../components/Feedback';
import { AuthCard } from './AuthPages';

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** Token from the current URL fragment, which is removed from the address bar; or null. */
function takeTokenFromUrl(win = window) {
  const { hash, pathname, search } = win.location;
  if (!hash) return null;
  win.history.replaceState(win.history.state, '', `${pathname}${search}`);
  const token = new URLSearchParams(hash.replace(/^#/, '')).get('token');
  return TOKEN_RE.test(token || '') ? token : null;
}

export function VerifyEmailPage() {
  const [state, setState] = useState({ status: 'verifying' }); // verifying | done | invalid | error
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return; // StrictMode: one request only
    started.current = true;
    const token = takeTokenFromUrl();
    if (!token) {
      setState({ status: 'invalid' });
      return;
    }
    authApi.verifyEmail(token).then(
      (result) => setState({ status: 'done', created: Boolean(result?.created) }),
      (err) => setState(err.status === 400 ? { status: 'invalid' } : { status: 'error', error: err }),
    );
  }, []);

  if (state.status === 'verifying') {
    return <AuthCard title="Confirming your email"><Spinner label="Confirming your email…" /></AuthCard>;
  }
  if (state.status === 'done') {
    return (
      <AuthCard title="Email confirmed">
        <Alert tone="success" message={state.created
          ? 'Your account is ready. Sign in with the password you chose.'
          : 'This email address already has an account. Sign in to continue.'} />
        <Link to="/login" className="btn btn-primary btn-block">Sign in</Link>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Link not valid">
      {state.status === 'invalid'
        ? <Alert message="This confirmation link is invalid, already used or expired. Sign up again to get a new link." />
        : <Alert error={state.error} />}
      <Link to="/register" className="btn btn-secondary btn-block">Sign up again</Link>
      <p className="auth-switch">Already confirmed? <Link to="/login">Sign in</Link></p>
    </AuthCard>
  );
}
