/**
 * Authentication + active-organization state.
 *
 * Identity comes from GET /api/auth/me (cookie session). No token is ever read or stored.
 * The active organization is chosen only among memberships the backend returned, and a
 * switch is confirmed by POST /api/organizations/:id/select. The backend still validates
 * membership and role on every request.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { authApi, organizationApi } from '../api/endpoints';
import { sessionNotKeptError, setActiveOrganizationId, setSessionExpiredHandler } from '../api/client';
import { clearListCache } from '../utils/listCache';

const AuthContext = createContext(null);
const ORG_PREF_KEY = 'documind.activeOrganization'; // non-secret UI preference only

// Also a hint that this browser had a signed-in user (set on sign-in, cleared on sign-out). Used
// only to choose what to show while /auth/me is pending (audit FE-02), never for access.
function readOrgPreference() {
  try { return window.localStorage.getItem(ORG_PREF_KEY); } catch { return null; }
}
function writeOrgPreference(id) {
  try {
    if (id) window.localStorage.setItem(ORG_PREF_KEY, id);
    else window.localStorage.removeItem(ORG_PREF_KEY);
  } catch { /* storage unavailable */ }
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [organizations, setOrganizations] = useState([]);
  const [activeOrgId, setActiveOrgId] = useState(null);
  const [loading, setLoading] = useState(true);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [googleSignInEnabled, setGoogleSignInEnabled] = useState(false);
  const mounted = useRef(true);
  // Whether a signed-in user was loaded. "Session expired" is only meaningful for a user who
  // had a session: an anonymous first visit also 401s on /auth/me (and on the refresh attempt).
  const hadUser = useRef(false);
  const lastUserId = useRef(null); // whose rows the list cache may hold
  // Audit FE-15: tabs of this app share one cookie session; tell the others when it starts or
  // ends. Only an event name is sent, never user data.
  const sessionChannel = useRef(null);
  const announce = (type) => { try { sessionChannel.current?.postMessage({ type }); } catch { /* closed */ } };

  const applyOrganization = useCallback((id) => {
    setActiveOrganizationId(id);
    setActiveOrgId(id);
    writeOrgPreference(id);
  }, []);

  const clearSession = useCallback(() => {
    hadUser.current = false;
    clearListCache();
    setUser(null);
    setOrganizations([]);
    setActiveOrganizationId(null);
    setActiveOrgId(null);
  }, []);

  // Start-up and the Google completion page both load the session when the app opens; with
  // { shared: true } they reuse an /auth/me already in flight instead of sending a second one.
  // Every other caller (after login, registration, a role change...) always sends a fresh
  // request, so it can never receive an answer that predates its own change.
  const inflightMe = useRef(null);
  const loadMe = useCallback((shared) => {
    if (shared && inflightMe.current) return inflightMe.current;
    const request = authApi.me().finally(() => {
      if (inflightMe.current === request) inflightMe.current = null;
    });
    inflightMe.current = request;
    return request;
  }, []);

  const refreshUser = useCallback(async ({ shared = false } = {}) => {
    try {
      const result = await loadMe(shared);
      if (!mounted.current) return null;
      const orgs = result?.organizations || [];
      if (!hadUser.current && result?.user) announce('signed-in');
      hadUser.current = !!result?.user;
      const userId = result?.user?.id || null;
      if (userId !== lastUserId.current) clearListCache();
      lastUserId.current = userId;
      setUser(result?.user || null);
      setOrganizations(orgs);
      setGoogleSignInEnabled(result?.googleSignInEnabled === true);
      setSessionExpired(false);
      const preferred = readOrgPreference();
      const current = orgs.find(o => o.organization_id === preferred) || orgs[0] || null;
      applyOrganization(current ? current.organization_id : null);
      return result;
    } catch (err) {
      // Audit FE-04: only the server saying "no session" (401) signs the user out. A 5xx, 429,
      // timeout or network failure says nothing about the session: keep it, report the error.
      if (err.status !== 401) throw err;
      if (mounted.current) {
        const expired = hadUser.current;
        clearSession();
        if (expired) setSessionExpired(true);
      }
      return null;
    }
  }, [applyOrganization, clearSession, loadMe]);

  // Start-up load. A failure other than 401 is kept in bootError so protected pages can offer a
  // retry instead of sending a possibly signed-in user to the login page (FE-04).
  const [bootError, setBootError] = useState(null);
  const loadSession = useCallback(() => refreshUser({ shared: true })
    .then(() => { if (mounted.current) setBootError(null); })
    .catch((err) => { if (mounted.current) setBootError(err); })
    .finally(() => { if (mounted.current) setLoading(false); }), [refreshUser]);

  const retrySession = useCallback(() => {
    setBootError(null);
    setLoading(true);
    return loadSession();
  }, [loadSession]);

  useEffect(() => {
    mounted.current = true;
    setSessionExpiredHandler(() => {
      const expired = hadUser.current;
      clearSession();
      if (expired) setSessionExpired(true);
    });
    loadSession();
    let channel = null;
    if (typeof BroadcastChannel === 'function') {
      channel = new BroadcastChannel('documind-session');
      channel.onmessage = (e) => {
        const type = e.data?.type;
        if (type === 'signed-out' && hadUser.current) {
          clearSession(); // signed out on purpose elsewhere: not "session expired"
          setSessionExpired(false);
        } else if (type === 'signed-in' && !hadUser.current) {
          refreshUser().catch(() => {});
        }
      };
      sessionChannel.current = channel;
    }
    return () => {
      mounted.current = false;
      setSessionExpiredHandler(null);
      if (channel) channel.close();
      sessionChannel.current = null;
    };
  }, [loadSession, clearSession, refreshUser]);

  // Called only after the server ACCEPTED the credentials. If /auth/me still has no session
  // at that point, the browser dropped the session cookie (third-party cookie blocking):
  // report that instead of silently staying on the sign-in page. An ordinary signed-out
  // visit never reaches this check.
  const loadSessionAfterSignIn = useCallback(async () => {
    const result = await refreshUser();
    if (!result?.user) throw sessionNotKeptError();
  }, [refreshUser]);

  const login = useCallback(async (email, password) => {
    await authApi.login({ email, password });
    await loadSessionAfterSignIn();
  }, [loadSessionAfterSignIn]);

  // Phase 5.2: sign-up only emails a confirmation link; the account exists (and the user can sign
  // in) after the link is used on /verify-email. No session is started here.
  // Audit SEC-02: no password here; it is chosen on the emailed link (/verify-email).
  const register = useCallback(async ({ email, fullName }) => {
    await authApi.register({ email, fullName: fullName || undefined });
  }, []);

  // Audit FE-05: the session cookies are HttpOnly, so only the server can end the session. If the
  // call fails, the session is still live: stay signed in and let the caller show the error.
  // A 401 means there is no session any more, which is what signing out wanted.
  const logout = useCallback(async () => {
    try {
      await authApi.logout();
    } catch (err) {
      if (err.status !== 401) throw err;
    }
    writeOrgPreference(null); // an explicit sign-out forgets this browser's org preference
    clearSession();
    setSessionExpired(false);
    announce('signed-out');
  }, [clearSession]);

  const selectOrganization = useCallback(async (id) => {
    await organizationApi.select(id); // backend confirms active membership
    applyOrganization(id);
  }, [applyOrganization]);

  const createOrganization = useCallback(async ({ name, slug }) => {
    const created = await organizationApi.create({ name, slug });
    writeOrgPreference(created?.org?.id);
    await refreshUser();
  }, [refreshUser]);

  /**
   * After an invitation was accepted: reload memberships from the backend and make the
   * joined organization active (same convention as createOrganization). Other memberships
   * are untouched; the organization is only selected if the backend lists it.
   */
  const joinOrganization = useCallback(async (organizationId) => {
    writeOrgPreference(organizationId);
    await refreshUser();
  }, [refreshUser]);

  const activeOrganization = useMemo(
    () => organizations.find(o => o.organization_id === activeOrgId) || null,
    [organizations, activeOrgId],
  );

  const value = useMemo(() => ({
    user,
    organizations,
    activeOrganization,
    role: activeOrganization?.role || null,
    isAuthenticated: !!user,
    loading,
    bootError,
    retrySession,
    likelySignedIn: !!readOrgPreference(),
    sessionExpired,
    googleSignInEnabled,
    login,
    register,
    logout,
    refreshUser,
    selectOrganization,
    createOrganization,
    joinOrganization,
  }), [user, organizations, activeOrganization, loading, bootError, retrySession, sessionExpired, googleSignInEnabled,
    login, register, logout, refreshUser, selectOrganization, createOrganization, joinOrganization]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}

// ─── Role helpers ─────────────────────────────────────────────────────────────
// UX/navigation hints only. They are NOT a security boundary: every action is
// authorized again by the backend, which rejects anything the role doesn't allow.

export const ROLES = ['admin', 'member', 'viewer'];
export const ROLE_LABELS = { admin: 'Admin', member: 'Member', viewer: 'Viewer' };

/** Upload, rename, delete documents; rename/delete conversations. */
export function canWrite(role) {
  return role === 'admin' || role === 'member';
}

/** Organization settings: member list and role management. */
export function canManageMembers(role) {
  return role === 'admin';
}
