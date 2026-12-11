import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { authApi, organizationApi } from './apiMock';
import { mockSignedIn, ORG_A, renderApp, resetApiMocks } from './utils';

vi.mock('../api/endpoints', () => import('./apiMock'));

// Phase 5.6: admin audit log page and the account page's own sign-in activity.
const entry = (id, action, extra = {}) => ({
  id, action, actor: { id: 'u2', email: 'bob@example.com' }, resourceId: null,
  metadata: { role: 'member' }, createdAt: '2026-12-10T10:00:00.000Z', ...extra,
});

describe('AuditLogPage', () => {
  beforeEach(() => resetApiMocks());

  it('admins see entries, filter by action and load more', async () => {
    mockSignedIn({ role: 'admin' });
    organizationApi.listAuditLogs
      .mockResolvedValueOnce({ entries: [entry('e1', 'MEMBER_ROLE_CHANGE')], nextCursor: 'c1', actions: ['MEMBER_ROLE_CHANGE', 'DOCUMENT_UPLOAD'] })
      .mockResolvedValueOnce({ entries: [entry('e2', 'DOCUMENT_UPLOAD', { actor: null })], nextCursor: null })
      .mockResolvedValueOnce({ entries: [entry('e3', 'DOCUMENT_UPLOAD')], nextCursor: null });
    renderApp('/settings/audit');
    const table = within(await screen.findByRole('table', { name: 'Audit log' }));
    expect(table.getByText('Member role change')).toBeInTheDocument();
    expect(table.getByText('bob@example.com')).toBeInTheDocument();
    expect(table.getByText('role: member')).toBeInTheDocument();
    expect(organizationApi.listAuditLogs).toHaveBeenCalledWith(ORG_A.organization_id, { action: undefined, cursor: null });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('System')).toBeInTheDocument();
    expect(organizationApi.listAuditLogs).toHaveBeenLastCalledWith(ORG_A.organization_id, { action: undefined, cursor: 'c1' });

    await user.selectOptions(screen.getByLabelText('Action'), 'DOCUMENT_UPLOAD');
    await waitFor(() => expect(organizationApi.listAuditLogs).toHaveBeenLastCalledWith(
      ORG_A.organization_id, { action: 'DOCUMENT_UPLOAD', cursor: null }));
  });

  it('a slow response for an older filter never replaces the newer one (audit FE-10)', async () => {
    mockSignedIn({ role: 'admin' });
    let releaseOld;
    const old = new Promise(r => { releaseOld = r; });
    organizationApi.listAuditLogs
      .mockResolvedValueOnce({ entries: [entry('e1', 'MEMBER_ROLE_CHANGE')], nextCursor: null, actions: ['MEMBER_ROLE_CHANGE', 'DOCUMENT_UPLOAD'] })
      .mockReturnValueOnce(old) // filter 1: slow
      .mockResolvedValueOnce({ entries: [entry('new', 'DOCUMENT_UPLOAD', { metadata: { note: 'newest filter' } })], nextCursor: null }); // filter 2
    renderApp('/settings/audit');
    await screen.findByRole('table', { name: 'Audit log' });
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('Action'), 'DOCUMENT_UPLOAD');
    await user.selectOptions(screen.getByLabelText('Action'), '');
    expect(await screen.findByText('note: newest filter')).toBeInTheDocument();

    releaseOld({ entries: [entry('stale', 'DOCUMENT_UPLOAD', { metadata: { note: 'stale filter' } })], nextCursor: null });
    await new Promise(r => setTimeout(r, 20));
    expect(screen.getByText('note: newest filter')).toBeInTheDocument();
    expect(screen.queryByText('note: stale filter')).not.toBeInTheDocument();
  });

  it('is not available to members (no request is made)', async () => {
    mockSignedIn({ role: 'member' });
    renderApp('/settings/audit');
    await waitFor(() => expect(authApi.me).toHaveBeenCalled());
    expect(screen.queryByRole('table', { name: 'Audit log' })).not.toBeInTheDocument();
    expect(organizationApi.listAuditLogs).not.toHaveBeenCalled();
  });
});

describe('Account page: recent sign-in activity', () => {
  beforeEach(() => resetApiMocks());

  it('lists the user\'s own events', async () => {
    mockSignedIn();
    authApi.securityEvents.mockResolvedValue({ events: [
      { id: 's1', event: 'LOGIN_SUCCEEDED', ip: '203.0.113.7', createdAt: '2026-12-10T09:00:00.000Z' },
      { id: 's2', event: 'LOGIN_FAILED', ip: null, createdAt: '2026-12-10T08:00:00.000Z' },
    ] });
    renderApp('/settings/account');
    const list = within(await screen.findByRole('list', { name: 'Recent sign-in activity' }));
    expect(list.getByText('Signed in')).toBeInTheDocument();
    expect(list.getByText('Failed sign-in (wrong password)')).toBeInTheDocument();
    expect(list.getByText(/203\.0\.113\.7/)).toBeInTheDocument();
  });
});
