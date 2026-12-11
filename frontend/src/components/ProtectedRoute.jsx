import { useEffect, useState } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { Alert, FullPageLoader } from './Feedback';

export const WAKING_UP_AFTER_MS = 4000;
export const WAKING_UP_TEXT = 'Waking up the server… After a quiet period the first request can take up to a minute.';

/** Audit FE-02: the session check can take a while on a sleeping free-plan server; say so. */
export function SessionLoader() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), WAKING_UP_AFTER_MS);
    return () => clearTimeout(t);
  }, []);
  return <FullPageLoader label={slow ? WAKING_UP_TEXT : 'Loading DocuMind…'} />;
}

/** Audit FE-04: the session could not be loaded (not a 401) — offer a retry, not the login page. */
export function SessionLoadError({ error, onRetry }) {
  return (
    <div className="page" role="alert">
      <h1>DocuMind couldn&apos;t load your session</h1>
      <Alert error={error} onRetry={onRetry} />
    </div>
  );
}

/**
 * Renders children only after the session is resolved.
 * requireOrganization: users without an active membership go to onboarding.
 * signedOutHome: rendered instead of the login redirect for signed-out visitors at "/"
 * (the public landing page); every other protected path still redirects to /login. A visitor
 * this browser has no sign-in for sees it at once, without waiting for /auth/me (FE-02).
 */
export function ProtectedRoute({ requireOrganization = true, signedOutHome = null }) {
  const { loading, bootError, retrySession, likelySignedIn, isAuthenticated, activeOrganization } = useAuth();
  const location = useLocation();
  const atHome = signedOutHome && location.pathname === '/';

  if (loading) return atHome && !likelySignedIn ? signedOutHome : <SessionLoader />;
  if (!isAuthenticated && bootError && !atHome) return <SessionLoadError error={bootError} onRetry={retrySession} />;
  if (!isAuthenticated) {
    if (signedOutHome && location.pathname === '/') return signedOutHome;
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }
  if (requireOrganization && !activeOrganization) return <Navigate to="/onboarding" replace />;
  return <Outlet />;
}

/**
 * Hides pages the current role can't use (UX only). If this check were bypassed, the
 * backend would still reject the underlying API calls with 403.
 */
export function RequireRole({ roles }) {
  const { role } = useAuth();
  if (!roles.includes(role)) {
    return (
      <div className="page">
        <h1>Not available</h1>
        <p className="muted">Your role in this organization doesn't include access to this page.</p>
      </div>
    );
  }
  return <Outlet />;
}

/**
 * Login/register pages: signed-in users go straight to the app — or back to the in-app path
 * they came from (e.g. /invite). Only same-app paths are honored.
 */
export function PublicOnlyRoute() {
  const { loading, likelySignedIn, isAuthenticated } = useAuth();
  const location = useLocation();
  // FE-02: the sign-in / sign-up form renders at once unless this browser was signed in.
  if (loading) return likelySignedIn ? <SessionLoader /> : <Outlet />;
  if (isAuthenticated) {
    const from = location.state?.from;
    const target = typeof from === 'string' && from.startsWith('/') && !from.startsWith('//') ? from : '/';
    return <Navigate to={target} replace />;
  }
  return <Outlet />;
}
