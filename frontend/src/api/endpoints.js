/**
 * Typed wrappers over the existing backend routes (see backend/API.md).
 * Every function resolves to the `data` payload of the backend's success envelope.
 */

import { API_BASE_URL, http } from './client';

const data = (res) => res.data?.data;

export const authApi = {
  register: (body) => http.post('/auth/register', body, { skipAuthRefresh: true, skipOrgHeader: true }).then(data),
  login: (body) => http.post('/auth/login', body, { skipAuthRefresh: true, skipOrgHeader: true }).then(data),
  // Uses an emailed sign-up link (token from /verify-email#token=…) → { verified, created }
  verifyEmail: (token) => http.post('/auth/verify-email', { token }, { skipAuthRefresh: true, skipOrgHeader: true }).then(data),
  logout: () => http.post('/auth/logout', null, { skipAuthRefresh: true, skipOrgHeader: true }),
  // /auth/me returns { user, organizations } (active memberships only)
  me: (config = {}) => http.get('/auth/me', { skipOrgHeader: true, ...config }).then(data),
  // Google sign-in is a full-page redirect to the backend (it 302s to Google); never an XHR.
  googleSignInUrl: () => `${API_BASE_URL}/auth/google`,
  // Signed-in user re-enters their password → { url } of Google's consent page (linking)
  // Phase 5.6: the signed-in user's own recent authentication events → { events }
  securityEvents: () => http.get('/auth/security-events', { skipOrgHeader: true }).then(data),
  linkGoogle: (password) => http.post('/auth/google/link', { password }, { skipAuthRefresh: true, skipOrgHeader: true }).then(data),
};

export const organizationApi = {
  create: (body) => http.post('/organizations', body, { skipOrgHeader: true }).then(data),
  // Server-side membership validation before switching the active organization
  select: (organizationId) => http.post(`/organizations/${encodeURIComponent(organizationId)}/select`, null, { skipOrgHeader: true }).then(data),
  // Admin-only on the backend (403 otherwise). Returns active members: { id, email, full_name, role, status, created_at }
  listMembers: (organizationId) => http.get(`/organizations/${encodeURIComponent(organizationId)}/members`, { skipOrgHeader: true }).then(data),
  // Admin-only audit log (Phase 5.6) → { entries, nextCursor, actions? (first page only) }
  listAuditLogs: (organizationId, { action, cursor, limit } = {}) =>
    http.get(`/organizations/${encodeURIComponent(organizationId)}/audit-logs`, {
      skipOrgHeader: true,
      params: { ...(action ? { action } : {}), ...(cursor ? { cursor } : {}), ...(limit ? { limit } : {}) },
    }).then(data),
  // Admin-only usage analytics (Phase 5.5): organization-wide counts for the last 7/30/90 days
  analytics: (organizationId, { days = 30 } = {}) =>
    http.get(`/organizations/${encodeURIComponent(organizationId)}/analytics`, { skipOrgHeader: true, params: { days } }).then(data),
  // Admin-only: renames the organization (the slug never changes) → { organization }
  update: (organizationId, { name }) =>
    http.patch(`/organizations/${encodeURIComponent(organizationId)}`, { name }, { skipOrgHeader: true }).then(data),
  // Admin-only: changes an ACTIVE member's role (new members join through invitations)
  saveMember: (organizationId, { email, role }) =>
    http.post(`/organizations/${encodeURIComponent(organizationId)}/members`, { email, role }, { skipOrgHeader: true }).then(data),
  // Admin-only; soft removal. 409 when it would remove the last admin → { removed: { userId, role } }
  removeMember: (organizationId, userId) =>
    http.delete(`/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(userId)}`, { skipOrgHeader: true }).then(data),
};

// Admin invitation management (admin-only on the backend) and invitee preview/acceptance.
// Raw invitation tokens pass through these functions only; they are never logged or stored.
const orgPath = (organizationId) => `/organizations/${encodeURIComponent(organizationId)}/invitations`;

export const invitationApi = {
  // → { invitation, token, inviteUrl } (inviteUrl is null when the backend has no APP_BASE_URL)
  create: (organizationId, { email, role }) =>
    http.post(orgPath(organizationId), { email, role }, { skipOrgHeader: true }).then(data),
  // → { invitations[], pagination: { page, limit, totalCount, totalPages } }
  list: (organizationId, { page = 1, limit = 10, status } = {}, config = {}) =>
    http.get(orgPath(organizationId), {
      params: { page, limit, ...(status ? { status } : {}) }, skipOrgHeader: true, ...config,
    }).then(data),
  revoke: (organizationId, invitationId) =>
    http.delete(`${orgPath(organizationId)}/${encodeURIComponent(invitationId)}`, { skipOrgHeader: true }).then(data),
  // → { invitation, token, inviteUrl } — a NEW token; the previous link stops working
  resend: (organizationId, invitationId) =>
    http.post(`${orgPath(organizationId)}/${encodeURIComponent(invitationId)}/resend`, null, { skipOrgHeader: true }).then(data),
  // Backend contract: POST /invitations/preview with { token } — the token travels only in the
  // JSON body, never in a URL (URLs reach proxy/error logs). config may carry e.g. an AbortSignal.
  // → { invitation: { organizationName, role, inviterName, expiresAt } }
  preview: (token, config = {}) =>
    http.post('/invitations/preview', { token }, { skipOrgHeader: true, ...config }).then(data),
  // Only the token is sent: organization, role and email always come from the stored invitation.
  // → { organization: { id, name }, membership: { role, status } }
  accept: (token) => http.post('/invitations/accept', { token }, { skipOrgHeader: true }).then(data),
};

export const documentApi = {
  // Phase 5.1: optional server-side search ('' = none), status (ready|failed|pending),
  // type (pdf|docx) and sort (newest|oldest|name|size); empty values are not sent.
  list: ({ page = 1, limit = 50, search, status, type, sort } = {}, config = {}) => {
    const filters = Object.fromEntries(Object.entries({ search, status, type, sort }).filter(([, v]) => v));
    return http.get('/documents', { params: { page, limit, ...filters }, ...config }).then(data);
  },
  get: (id) => http.get(`/documents/${encodeURIComponent(id)}`).then(data),
  processing: (id) => http.get(`/documents/${encodeURIComponent(id)}/processing`).then(data),
  upload: (file, { onProgress, signal } = {}) => {
    const form = new FormData();
    form.append('file', file);
    return http.post('/documents', form, {
      signal,
      onUploadProgress: (e) => {
        if (onProgress && e.total) onProgress(Math.round((e.loaded / e.total) * 100));
      },
    }).then(data);
  },
  download: (id) => http.get(`/documents/${encodeURIComponent(id)}/download`, { responseType: 'blob' }),
  rename: (id, filename) => http.patch(`/documents/${encodeURIComponent(id)}`, { filename }).then(data),
  remove: (id) => http.delete(`/documents/${encodeURIComponent(id)}`),
  reprocess: (id) => http.post(`/documents/${encodeURIComponent(id)}/reprocess`).then(data),
};

export const conversationApi = {
  list: ({ page = 1, limit = 50 } = {}, config = {}) =>
    http.get('/conversations', { params: { page, limit }, ...config }).then(data),
  create: (title) => http.post('/conversations', title ? { title } : {}).then(data),
  // { conversation, messages[] } — assistant messages include persisted `citations`
  get: (id, config = {}) => http.get(`/conversations/${encodeURIComponent(id)}`, config).then(data),
  rename: (id, title) => http.patch(`/conversations/${encodeURIComponent(id)}`, { title }).then(data),
  remove: (id) => http.delete(`/conversations/${encodeURIComponent(id)}`),
  // Non-streaming Step 9 endpoint (kept for completeness; the UI streams)
  sendMessage: (id, content, documentIds) => http.post(`/conversations/${encodeURIComponent(id)}/messages`,
    documentIds && documentIds.length ? { content, documentIds } : { content }).then(data),
};
