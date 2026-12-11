import { lazy, Suspense } from 'react';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import { AuthProvider } from './context/AuthContext';
import { ProtectedRoute, PublicOnlyRoute, RequireRole } from './components/ProtectedRoute';
import { Layout } from './components/Layout';
import { LoginPage, OnboardingPage, RegisterPage } from './pages/AuthPages';
import { EmptyState, FullPageLoader, LazyLoadBoundary, Spinner } from './components/Feedback';

// Loaded on demand: only invitees open /invite, and only admins reach /settings/members
// (RequireRole renders before the chunk is requested, so other roles never download it).
const InvitePage = lazy(() => import('./pages/InvitePage').then(m => ({ default: m.InvitePage })));
const VerifyEmailPage = lazy(() => import('./pages/VerifyEmailPage').then(m => ({ default: m.VerifyEmailPage })));
const ForgotPasswordPage = lazy(() => import('./pages/PasswordResetPages').then(m => ({ default: m.ForgotPasswordPage })));
const ResetPasswordPage = lazy(() => import('./pages/PasswordResetPages').then(m => ({ default: m.ResetPasswordPage })));
const GoogleCompletePage = lazy(() => import('./pages/GoogleCompletePage').then(m => ({ default: m.GoogleCompletePage })));
const AccountPage = lazy(() => import('./pages/AccountPage').then(m => ({ default: m.AccountPage })));
const LandingPage = lazy(() => import('./pages/LandingPage').then(m => ({ default: m.LandingPage })));
const MembersPage = lazy(() => import('./pages/MembersPage').then(m => ({ default: m.MembersPage })));
const UsagePage = lazy(() => import('./pages/UsagePage').then(m => ({ default: m.UsagePage })));
const AuditLogPage = lazy(() => import('./pages/AuditLogPage').then(m => ({ default: m.AuditLogPage })));
const InvitationsPage = lazy(() => import('./pages/InvitationsPage').then(m => ({ default: m.InvitationsPage })));
const DocumentDetailsPage = lazy(() => import('./pages/DocumentDetailsPage').then(m => ({ default: m.DocumentDetailsPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then(m => ({ default: m.SettingsPage })));
// The signed-in app pages (Chat pulls in the markdown renderer) are kept out of the first bundle so
// the landing and login pages load less JavaScript. Route guards still run before these chunks load.
const DashboardPage = lazy(() => import('./pages/DashboardPage').then(m => ({ default: m.DashboardPage })));
const DocumentsPage = lazy(() => import('./pages/DocumentsPage').then(m => ({ default: m.DocumentsPage })));
const ChatPage = lazy(() => import('./pages/ChatPage').then(m => ({ default: m.ChatPage })));

// /chat and /chat/:conversationId render the same element tree, so moving between them keeps the
// page mounted exactly as before.
const chatRoute = <LazyLoadBoundary><Suspense fallback={<Spinner label="Loading chat…" />}><ChatPage /></Suspense></LazyLoadBoundary>;

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<PublicOnlyRoute />}>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/forgot-password" element={<LazyLoadBoundary><Suspense fallback={<FullPageLoader />}><ForgotPasswordPage /></Suspense></LazyLoadBoundary>} />
      </Route>
      {/* Public: works signed in or out, with or without an organization */}
      <Route path="/invite" element={<LazyLoadBoundary><Suspense fallback={<FullPageLoader label="Loading invitation…" />}><InvitePage /></Suspense></LazyLoadBoundary>} />
      {/* Sign-up confirmation link (Phase 5.2): public, signed in or out */}
      <Route path="/reset-password" element={<LazyLoadBoundary><Suspense fallback={<FullPageLoader />}><ResetPasswordPage /></Suspense></LazyLoadBoundary>} />
      <Route path="/verify-email" element={<LazyLoadBoundary><Suspense fallback={<FullPageLoader label="Confirming your email…" />}><VerifyEmailPage /></Suspense></LazyLoadBoundary>} />
      {/* Google callback landing page: public (it loads the session the backend just set) */}
      <Route path="/auth/google/complete" element={<LazyLoadBoundary><Suspense fallback={<FullPageLoader label="Completing Google sign-in…" />}><GoogleCompletePage /></Suspense></LazyLoadBoundary>} />
      <Route element={<ProtectedRoute requireOrganization={false} />}>
        <Route path="/onboarding" element={<OnboardingPage />} />
        <Route path="/settings/account" element={<LazyLoadBoundary><Suspense fallback={<FullPageLoader label="Loading account…" />}><AccountPage /></Suspense></LazyLoadBoundary>} />
      </Route>
      {/* "/": landing page when signed out, dashboard when signed in */}
      <Route element={<ProtectedRoute signedOutHome={<LazyLoadBoundary><Suspense fallback={<FullPageLoader />}><LandingPage /></Suspense></LazyLoadBoundary>} />}>
        <Route element={<Layout />}>
          <Route index element={<LazyLoadBoundary><Suspense fallback={<Spinner label="Loading dashboard…" />}><DashboardPage /></Suspense></LazyLoadBoundary>} />
          <Route path="/documents" element={<LazyLoadBoundary><Suspense fallback={<Spinner label="Loading documents…" />}><DocumentsPage /></Suspense></LazyLoadBoundary>} />
          <Route path="/documents/:documentId" element={<LazyLoadBoundary><Suspense fallback={<Spinner label="Loading document…" />}><DocumentDetailsPage /></Suspense></LazyLoadBoundary>} />
          <Route path="/settings" element={<LazyLoadBoundary><Suspense fallback={<Spinner label="Loading settings…" />}><SettingsPage /></Suspense></LazyLoadBoundary>} />
          <Route path="/chat" element={chatRoute} />
          <Route path="/chat/:conversationId" element={chatRoute} />
          <Route element={<RequireRole roles={['admin']} />}>
            <Route path="/settings/members" element={<LazyLoadBoundary><Suspense fallback={<Spinner label="Loading members…" />}><MembersPage /></Suspense></LazyLoadBoundary>} />
            <Route path="/settings/invitations" element={<LazyLoadBoundary><Suspense fallback={<Spinner label="Loading invitations…" />}><InvitationsPage /></Suspense></LazyLoadBoundary>} />
            <Route path="/settings/usage" element={<LazyLoadBoundary><Suspense fallback={<Spinner label="Loading usage…" />}><UsagePage /></Suspense></LazyLoadBoundary>} />
            <Route path="/settings/audit" element={<LazyLoadBoundary><Suspense fallback={<Spinner label="Loading audit log…" />}><AuditLogPage /></Suspense></LazyLoadBoundary>} />
          </Route>
          <Route path="*" element={<NotFound />} />
        </Route>
      </Route>
    </Routes>
  );
}

function NotFound() {
  return (
    <div className="page">
      <EmptyState icon="search" title="Page not found">
        The page you’re looking for doesn’t exist. <Link to="/">Go to the dashboard</Link>
      </EmptyState>
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </BrowserRouter>
  );
}
