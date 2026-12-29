import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { canManageMembers, ROLE_LABELS, useAuth } from '../context/AuthContext';
import { Alert } from './Feedback';
import { Icon, LogoMark } from './Icon';

// Navigation hints only — the backend authorizes every request (members/invitations are admin-only)
const NAV = [
  { section: 'Workspace', items: [
    { to: '/', label: 'Dashboard', icon: 'layoutDashboard', end: true },
    { to: '/documents', label: 'Documents', icon: 'fileText' },
    { to: '/chat', label: 'Chat', icon: 'messageSquare' },
  ] },
  { section: 'Organization', items: [
    { to: '/settings/members', label: 'Members', icon: 'users', visible: canManageMembers },
    { to: '/settings/invitations', label: 'Invitations', icon: 'mail', visible: canManageMembers },
    { to: '/settings/usage', label: 'Usage', icon: 'barChart', visible: canManageMembers },
    { to: '/settings/audit', label: 'Audit log', icon: 'shieldCheck', visible: canManageMembers },
    { to: '/settings', label: 'Settings', icon: 'settings', end: true },
  ] },
];

const TITLES = [
  [/^\/$/, ['Dashboard']],
  [/^\/documents\/[^/]+$/, ['Documents', 'Details']],
  [/^\/documents/, ['Documents']],
  [/^\/chat/, ['Chat']],
  [/^\/settings\/members/, ['Members']],
  [/^\/settings\/invitations/, ['Invitations']],
  [/^\/settings\/audit/, ['Audit log']],
  [/^\/settings\/usage/, ['Usage']],
  [/^\/settings/, ['Settings']],
];

const trailFor = (pathname) => (TITLES.find(([re]) => re.test(pathname)) || [null, ['DocuMind']])[1];

// Phones: the sidebar is an off-canvas drawer (same breakpoint in styles.css).
const PHONE_QUERY = '(max-width: 767.98px)';
// Tablets: it sits beside the page and starts collapsed, to leave the page its width.
const TABLET_QUERY = '(max-width: 1023.98px)';
export function useMediaQuery(mediaQuery) {
  const query = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(mediaQuery) : null;
  const [matches, setMatches] = useState(() => !!query?.matches);
  useEffect(() => {
    if (!query) return undefined;
    const onChange = () => setMatches(query.matches);
    onChange();
    query.addEventListener?.('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return matches;
}

// Whether the user collapsed the sidebar on a tablet or desktop; null until they choose.
const COLLAPSED_KEY = 'documind.sidebarCollapsed';
function readCollapsed() {
  try {
    const saved = window.localStorage.getItem(COLLAPSED_KEY);
    return saved === null ? null : saved === 'true';
  } catch { return null; }
}

function RoleBadge({ role }) {
  if (!role) return null;
  return <span className={`badge badge-role badge-role-${role}`} data-testid="role-badge">{ROLE_LABELS[role] || role}</span>;
}

export function initials(nameOrEmail = '') {
  const parts = nameOrEmail.replace(/@.*/, '').split(/[\s._-]+/).filter(Boolean);
  return ((parts[0]?.[0] || '') + (parts[1]?.[0] || '')).toUpperCase() || '?';
}

function Breadcrumbs({ orgName, pathname }) {
  const trail = trailFor(pathname);
  return (
    <nav aria-label="Breadcrumb" className="min-w-0">
      <ol className="crumbs">
        {orgName && <li className="hide-sm"><span className="truncate">{orgName}</span><Icon name="chevronRight" size={14} /></li>}
        {trail.map((t, i) => (
          <li key={t}>
            {i === trail.length - 1
              ? <span aria-current="page">{t}</span>
              : <><Link to="/documents" className="text-muted no-underline hover:text-ink">{t}</Link><Icon name="chevronRight" size={14} /></>}
          </li>
        ))}
      </ol>
    </nav>
  );
}

export function Layout() {
  const { user, organizations, activeOrganization, role, selectOrganization, logout } = useAuth();
  const [drawerPath, setDrawerPath] = useState(null); // the page the drawer was opened on
  const [collapsedChoice, setCollapsedChoice] = useState(readCollapsed);
  const [switchError, setSwitchError] = useState(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState(null);
  const navigate = useNavigate();
  const location = useLocation();

  const phone = useMediaQuery(PHONE_QUERY);
  const tablet = useMediaQuery(TABLET_QUERY);
  // Tied to the page, so navigating closes the drawer in the same render: the page is usable again
  // (not inert) before focus moves into it below.
  const drawerOpen = phone && drawerPath === location.pathname;
  const collapsed = !phone && (collapsedChoice ?? tablet);
  const closeDrawer = () => setDrawerPath(null);
  useEffect(() => { setDrawerPath(null); }, [location.pathname, phone]);

  const toggleSidebar = () => {
    if (phone) { setDrawerPath(location.pathname); return; }
    setCollapsedChoice(!collapsed);
    try { window.localStorage.setItem(COLLAPSED_KEY, String(!collapsed)); } catch { /* not remembered */ }
  };

  // The open drawer: focus starts on its close button and returns to the menu button, Escape
  // closes it, and the page behind does not scroll.
  const toggleRef = useRef(null);
  const closeRef = useRef(null);
  useEffect(() => {
    if (!drawerOpen) return undefined;
    closeRef.current?.focus({ preventScroll: true });
    const onKey = (e) => { if (e.key === 'Escape') setDrawerPath(null); };
    window.addEventListener('keydown', onKey);
    const { overflow } = document.body.style;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
      toggleRef.current?.focus({ preventScroll: true });
    };
  }, [drawerOpen]);

  // Audit FE-14: each page has its own document title, and after an in-app navigation focus moves
  // to the new page (unless the page already put it inside main), so screen readers announce it.
  const mainRef = useRef(null);
  const firstPath = useRef(true);
  useEffect(() => {
    const trail = trailFor(location.pathname);
    document.title = `${trail[trail.length - 1]} · DocuMind`;
    if (firstPath.current) { firstPath.current = false; return; }
    const main = mainRef.current;
    if (main && !main.contains(document.activeElement)) main.focus({ preventScroll: true });
  }, [location.pathname]);
  useEffect(() => () => { document.title = 'DocuMind'; }, []);

  const onSwitch = async (e) => {
    const id = e.target.value;
    setSwitchError(null);
    try {
      await selectOrganization(id);
      navigate('/');
    } catch (err) {
      setSwitchError(err);
    }
  };

  const onLogout = async () => {
    setLoggingOut(true);
    setLogoutError(null);
    try {
      await logout();
    } catch (err) {
      // FE-05: the server did not end the session; stay signed in and say so.
      setLoggingOut(false);
      setLogoutError(err);
      return;
    }
    navigate('/login', { replace: true });
  };

  const displayName = user?.fullName || user?.email || '';

  return (
    <div className={`app-shell ${drawerOpen ? 'menu-open' : ''} ${collapsed ? 'nav-collapsed' : ''}`}>
      <a href="#main" className="skip-link" inert={drawerOpen}>Skip to content</a>
      {/* Audit FE-14: the closed off-canvas sidebar is out of the tab order and accessibility tree */}
      <aside id="sidebar" className="sidebar" inert={phone && !drawerOpen}
        onClick={(e) => { if (e.target.closest('a')) closeDrawer(); /* also the link of the current page */ }}>
        <div className="sidebar-top">
          <Link to="/" className="brand brand-sidebar"><LogoMark size={26} /> DocuMind</Link>
          {phone && (
            <button ref={closeRef} type="button" className="btn btn-icon" aria-label="Close navigation" onClick={closeDrawer}>
              <Icon name="x" size={18} />
            </button>
          )}
        </div>

        <div className="org-switcher">
          <label className="field-label" htmlFor="org-switcher">Organization</label>
          <select id="org-switcher" className="input" value={activeOrganization?.organization_id || ''} onChange={onSwitch}>
            {organizations.map(o => (
              <option key={o.organization_id} value={o.organization_id}>{o.name}</option>
            ))}
          </select>
          <NavLink to="/onboarding" className="org-new"><Icon name="plus" size={13} /> New organization</NavLink>
          {switchError && <Alert error={switchError} onDismiss={() => setSwitchError(null)} />}
        </div>

        <nav aria-label="Main">
          {NAV.map(group => {
            const items = group.items.filter(item => !item.visible || item.visible(role));
            if (items.length === 0) return null;
            return (
              <div key={group.section}>
                <p className="nav-section" aria-hidden="true">{group.section}</p>
                <ul className="nav-list">
                  {items.map(item => (
                    <li key={item.to}>
                      <NavLink to={item.to} end={item.end} className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
                        <Icon name={item.icon} size={16} /> {item.label}
                      </NavLink>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </nav>

        <div className="sidebar-footer">
          <div className="user-box">
            <span className="avatar" aria-hidden="true">{initials(displayName)}</span>
            <span className="user-meta">
              <Link className="user-name" to="/settings/account" title="Account settings">{displayName}</Link>
              {user?.fullName && <span className="user-email">{user.email}</span>}
            </span>
          </div>
          <button type="button" className="btn btn-ghost btn-sm justify-start" onClick={onLogout} disabled={loggingOut}>
            <Icon name="logOut" size={15} /> {loggingOut ? 'Signing out…' : 'Sign out'}
          </button>
          {logoutError && (
            <Alert message={`You are still signed in. ${logoutError.message}`} onRetry={onLogout} onDismiss={() => setLogoutError(null)} />
          )}
        </div>
      </aside>
      {drawerOpen && <div className="backdrop" onClick={closeDrawer} aria-hidden="true" />}

      <div className="app-main" inert={drawerOpen}>
        <header className="app-header">
          <button
            ref={toggleRef}
            type="button"
            className="btn btn-icon"
            aria-label={phone || collapsed ? 'Open navigation' : 'Collapse navigation'}
            title={phone || collapsed ? 'Open navigation' : 'Collapse navigation'}
            aria-expanded={phone ? drawerOpen : !collapsed}
            aria-controls="sidebar"
            onClick={toggleSidebar}
          >
            <Icon name="menu" size={18} />
          </button>
          <Breadcrumbs orgName={activeOrganization?.name} pathname={location.pathname} />
          <RoleBadge role={role} />
        </header>
        <main id="main" ref={mainRef} className="main" tabIndex={-1}>
          <Outlet />
        </main>
      </div>
    </div>
  );
}
