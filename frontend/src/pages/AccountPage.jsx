/**
 * /settings/account — sign-in methods for the signed-in user, and explicit Google linking.
 *
 * Linking never happens because emails match: the user is already signed in AND re-enters
 * their password here; the backend then starts Google's consent flow for this account only and
 * links the identity if its verified email equals the account email.
 */

import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { authApi } from '../api/endpoints';
import { useAuth } from '../context/AuthContext';
import { Alert } from '../components/Feedback';
import { GoogleLogo } from '../components/GoogleSignIn';
import { AuthCard } from './AuthPages';
import { formatDateTime } from '../utils/format';

// Phase 5.6: the user's own recent authentication events (never shown to organization admins).
const EVENT_LABELS = {
  LOGIN_SUCCEEDED: 'Signed in',
  LOGIN_FAILED: 'Failed sign-in (wrong password)',
  LOGOUT: 'Signed out',
  ACCOUNT_CREATED: 'Account created',
  GOOGLE_SIGN_IN: 'Signed in with Google',
  GOOGLE_LINKED: 'Google account linked',
  REFRESH_TOKEN_REUSE: 'Sessions ended after a reused sign-in token',
};

function RecentActivity() {
  const [events, setEvents] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => authApi.securityEvents())
      .then(r => live && setEvents(r?.events || []), err => live && setError(err));
    return () => { live = false; };
  }, []);
  return (
    <section aria-labelledby="activity-heading" className="join-option">
      <h3 id="activity-heading" className="join-title">Recent sign-in activity</h3>
      <Alert error={error} />
      {events && events.length === 0 && <p className="muted small">No activity recorded yet.</p>}
      {events && events.length > 0 && (
        <ul className="simple-list" aria-label="Recent sign-in activity">
          {events.map(e => (
            <li key={e.id}>
              <span>{EVENT_LABELS[e.event] || e.event}</span>
              <span className="muted small">{formatDateTime(e.createdAt)}{e.ip ? ` · ${e.ip}` : ''}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="muted small">If you don't recognise an entry, change your password and sign out everywhere.</p>
    </section>
  );
}

export function AccountPage() {
  const { user, organizations, googleSignInEnabled } = useAuth();
  const location = useLocation();
  const methods = user?.authMethods || { password: false, google: false };
  const [password, setPassword] = useState('');
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState(location.state?.notice || null);

  const onLink = async (e) => {
    e.preventDefault();
    if (submitting) return;
    if (!password) return setError({ message: 'Enter your current password.' });
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const result = await authApi.linkGoogle(password);
      setPassword('');
      window.location.assign(result.url); // Google's consent page; the callback returns to /auth/google/complete
    } catch (err) {
      setError(err.status === 401 ? { message: 'Incorrect password.' } : err);
      setSubmitting(false);
    }
  };

  return (
    <AuthCard title="Account">
      <p className="muted">Signed in as <strong>{user?.email}</strong></p>
      <Alert tone="success" message={notice} onDismiss={() => setNotice(null)} />
      <h3 className="join-title">Sign-in methods</h3>
      <ul className="simple-list" aria-label="Sign-in methods">
        <li><span>Email and password</span><span className="badge badge-neutral">{methods.password ? 'Enabled' : 'Not set'}</span></li>
        <li>
          <span className="inline-flex items-center gap-2"><GoogleLogo /> Google</span>
          <span className={`badge ${methods.google ? 'badge-success' : 'badge-neutral'}`}>{methods.google ? 'Linked' : 'Not linked'}</span>
        </li>
      </ul>

      {!methods.google && methods.password && googleSignInEnabled && (
        <form className="form join-option" onSubmit={onLink} noValidate aria-label="Link Google account">
          <p className="join-title">Link your Google account</p>
          <p className="muted small">Confirm your password. Then choose the Google account that uses {user?.email}.</p>
          <label className="field-label" htmlFor="link-password">Current password</label>
          <input id="link-password" className="input" type="password" autoComplete="current-password"
            value={password} onChange={e => setPassword(e.target.value)} />
          <Alert error={error} />
          <button type="submit" className="btn btn-google btn-block" disabled={submitting}>
            <GoogleLogo /><span>{submitting ? 'Redirecting to Google…' : 'Link Google account'}</span>
          </button>
        </form>
      )}
      {!methods.google && !googleSignInEnabled && (
        <p className="muted small join-option">Google sign-in isn’t set up on this server.</p>
      )}

      <RecentActivity />

      <p className="auth-switch"><Link to={organizations.length ? '/' : '/onboarding'}>Back to DocuMind</Link></p>
    </AuthCard>
  );
}
