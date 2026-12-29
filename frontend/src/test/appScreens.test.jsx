import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { AuthProvider } from '../context/AuthContext';
import { AppRoutes } from '../App';
import { CitationList } from '../components/CitationList';
import { conversationApi, documentApi, organizationApi } from './apiMock';
import { mockSignedIn, renderApp, resetApiMocks, USER } from './utils';

vi.mock('../api/endpoints', () => import('./apiMock'));

const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const doc = (over = {}) => ({
  id: 'd1', filename: 'policy.pdf', original_name: 'policy.pdf', mime_type: PDF, file_size: 1024 * 1024,
  status: 'ready', uploaded_by: USER.id, created_at: '2026-09-20T10:00:00Z', updated_at: '2026-09-20T10:05:00Z', ...over,
});

beforeEach(() => {
  resetApiMocks();
  mockSignedIn();
});

describe('Dashboard', () => {
  it('shows real totals from the list endpoints and the admin-only member count', async () => {
    documentApi.list.mockResolvedValue({ documents: [doc(), doc({ id: 'd2', filename: 'b.docx', mime_type: DOCX, status: 'processing' })], pagination: { totalCount: 2 } });
    conversationApi.list.mockResolvedValue({ conversations: [{ id: 'c1', title: 'Leave', updated_at: '2026-09-20T10:00:00Z' }], pagination: { totalCount: 7 } });
    organizationApi.listMembers.mockResolvedValue({ members: [{ id: 'u1' }, { id: 'u2' }, { id: 'u3' }] });
    renderApp('/');
    const stats = within(await screen.findByRole('region', { name: 'Organization statistics' }));
    expect(await stats.findByText('7')).toBeInTheDocument(); // conversations total from pagination
    expect(await stats.findByText('3')).toBeInTheDocument(); // members
    expect(stats.getByText('2')).toBeInTheDocument();
    expect(stats.getByText('1 ready · 1 processing')).toBeInTheDocument();
    expect(stats.getByText('2.0 MB')).toBeInTheDocument(); // sum of file sizes
  });

  it('with more documents than it loads, status counts and storage come from the server totals (audit FE-15)', async () => {
    documentApi.list.mockResolvedValue({ documents: Array.from({ length: 100 }, (_, i) => doc({ id: `d${i}` })), pagination: { totalCount: 250 } });
    documentApi.summary.mockResolvedValue({ summary: { total: 250, ready: 230, processing: 12, failed: 8, bytes: 5 * 1024 * 1024 } });
    renderApp('/');
    const stats = within(await screen.findByRole('region', { name: 'Organization statistics' }));
    expect(await stats.findByText('250')).toBeInTheDocument();
    expect(await stats.findByText('230 ready · 12 processing · 8 failed')).toBeInTheDocument();
    expect(stats.queryByText('100 ready')).not.toBeInTheDocument();
    expect(stats.getByText('5.0 MB')).toBeInTheDocument();
    expect(stats.queryByText(/most recent documents/)).not.toBeInTheDocument();
    expect(documentApi.summary).toHaveBeenCalledTimes(1);
  });

  it('without the summary (e.g. an older API) the partial storage number says what it covers', async () => {
    documentApi.list.mockResolvedValue({ documents: Array.from({ length: 100 }, (_, i) => doc({ id: `d${i}` })), pagination: { totalCount: 250 } });
    documentApi.summary.mockRejectedValue(Object.assign(new Error('Document not found.'), { status: 404 }));
    renderApp('/');
    const stats = within(await screen.findByRole('region', { name: 'Organization statistics' }));
    expect(await stats.findByText('Across your 100 most recent documents')).toBeInTheDocument();
    expect(stats.queryByText('100 ready')).not.toBeInTheDocument();
  });

  it('non-admins see their role instead of a member count (members API is admin-only)', async () => {
    mockSignedIn({ role: 'viewer' });
    renderApp('/');
    const stats = within(await screen.findByRole('region', { name: 'Organization statistics' }));
    expect(stats.getByText('Your role')).toBeInTheDocument();
    expect(organizationApi.listMembers).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: /Upload document/ })).not.toBeInTheDocument();
  });
});

describe('Documents filters', () => {
  // Phase 5.1: search, filters and sort are sent to the server; the mock plays the server.
  it('searches, filters by type and status and sorts on the server', async () => {
    const all = [doc(), doc({ id: 'd2', filename: 'handbook.docx', original_name: 'handbook.docx', mime_type: DOCX }),
      doc({ id: 'd3', filename: 'broken.pdf', original_name: 'broken.pdf', status: 'failed' })];
    documentApi.list.mockImplementation(({ search, type, status } = {}) => {
      const documents = all.filter(d => (!search || d.filename.includes(search))
        && (!type || (type === 'docx') === (d.mime_type === DOCX))
        && (!status || d.status === status));
      return Promise.resolve({ documents, pagination: { totalCount: documents.length } });
    });
    const user = userEvent.setup();
    renderApp('/documents');
    expect(await screen.findAllByRole('row')).toHaveLength(4);
    expect(documentApi.list).toHaveBeenLastCalledWith({ page: 1, limit: 50 });

    await user.type(screen.getByLabelText('Search documents'), 'hand');
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(2));
    expect(documentApi.list).toHaveBeenLastCalledWith({ page: 1, limit: 50, search: 'hand' });

    await user.clear(screen.getByLabelText('Search documents'));
    await user.selectOptions(screen.getByLabelText('File type'), 'pdf');
    await user.selectOptions(screen.getByLabelText('Processing status'), 'failed');
    await waitFor(() => expect(documentApi.list).toHaveBeenLastCalledWith({ page: 1, limit: 50, type: 'pdf', status: 'failed' }));
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(2));
    const rows = screen.getAllByRole('row');
    expect(within(rows[1]).getByText('broken.pdf')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View broken.pdf' })).toHaveAttribute('href', '/documents/d3');

    await user.selectOptions(screen.getByLabelText('Sort'), 'name');
    await waitFor(() => expect(documentApi.list).toHaveBeenLastCalledWith({ page: 1, limit: 50, type: 'pdf', status: 'failed', sort: 'name' }));
  });

  it('a filter with no matches keeps the filters visible and says so', async () => {
    documentApi.list.mockImplementation(({ status } = {}) => Promise.resolve(status
      ? { documents: [], pagination: { totalCount: 0 } }
      : { documents: [doc()], pagination: { totalCount: 1 } }));
    const user = userEvent.setup();
    renderApp('/documents');
    await screen.findAllByRole('row');
    await user.selectOptions(screen.getByLabelText('Processing status'), 'failed');
    expect(await screen.findByText('No matching documents')).toBeInTheDocument();
    expect(screen.getByLabelText('Processing status')).toHaveValue('failed');
    expect(screen.queryByText('No documents yet')).not.toBeInTheDocument();
  });
});

describe('One-time notices (audit FE-15)', () => {
  it.each([
    ['/', "You're now a member of Acme."],
    ['/settings/account', 'Your Google account is now linked.'],
  ])('%s shows the notice once and removes it from the history entry', async (pathname, notice) => {
    let current;
    const Probe = () => { current = useLocation(); return null; };
    render(
      <MemoryRouter initialEntries={[{ pathname, state: { notice } }]}>
        <AuthProvider><AppRoutes /><Probe /></AuthProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByText(notice)).toBeInTheDocument();
    await waitFor(() => expect(current.state).toBeNull()); // a reload would not bring it back
    expect(current.pathname).toBe(pathname);
    expect(screen.getByText(notice)).toBeInTheDocument(); // still visible until dismissed
  });
});

describe('Document details', () => {
  it('shows metadata, processing state and permitted actions', async () => {
    documentApi.get.mockResolvedValue({ document: doc() });
    documentApi.processing.mockResolvedValue({ documentStatus: 'ready', chunkCount: 12, job: { status: 'completed', stage: 'completed', attempts: 1, maxAttempts: 3 } });
    renderApp('/documents/d1');
    expect(await screen.findByRole('heading', { level: 1, name: 'policy.pdf' })).toBeInTheDocument();
    expect(screen.getByText('12')).toBeInTheDocument();
    expect(screen.getByText('1 of 3')).toBeInTheDocument();
    expect(screen.getByText('You')).toBeInTheDocument(); // uploaded by the signed-in user
    expect(screen.getByRole('button', { name: /Download/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Delete/ })).toBeInTheDocument();
  });

  it('a failed status poll is retried with backoff and stops after repeated failures with a notice (audit FE-12)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      documentApi.get
        .mockResolvedValueOnce({ document: doc({ status: 'processing' }) })
        .mockRejectedValue(Object.assign(new Error('Network error'), { status: 0 }));
      documentApi.processing.mockResolvedValue(null);
      renderApp('/documents/d1');
      expect(await screen.findByRole('heading', { level: 1, name: 'policy.pdf' })).toBeInTheDocument();

      // 3 s, then backoff 6 s, 12 s, 15 s, 15 s: five failed polls in total
      for (const ms of [3000, 6000, 12000, 15000, 15000]) {
        await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      }
      expect(documentApi.get).toHaveBeenCalledTimes(6);
      expect(await screen.findByText(/processing status could not be refreshed/)).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
      expect(documentApi.get).toHaveBeenCalledTimes(6); // stopped

      documentApi.get.mockResolvedValue({ document: doc({ status: 'ready' }) });
      await act(async () => { screen.getByRole('button', { name: 'Retry' }).click(); });
      await waitFor(() => expect(screen.queryByText(/processing status could not be refreshed/)).not.toBeInTheDocument());
      expect(documentApi.get).toHaveBeenCalledTimes(7);
    } finally {
      vi.useRealTimers();
    }
  });

  it('viewers get no modification actions; unknown documents show not found', async () => {
    mockSignedIn({ role: 'viewer' });
    documentApi.get.mockResolvedValue({ document: doc() });
    documentApi.processing.mockResolvedValue(null);
    const { unmount } = renderApp('/documents/d1');
    expect(await screen.findByRole('button', { name: /Download/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Rename|Delete/ })).not.toBeInTheDocument();
    unmount();

    const notFound = Object.assign(new Error('Document not found.'), { status: 404 });
    documentApi.get.mockRejectedValue(notFound);
    renderApp('/documents/missing');
    expect(await screen.findByText('Document not found')).toBeInTheDocument();
  });
});

describe('Citations', () => {
  it('link to the cited document when the backend provides its id', () => {
    render(
      <MemoryRouter>
        <CitationList citations={[
          { id: 'a', documentId: 'd9', documentName: 'hr.pdf', page: 2, chunkIndex: 0, relevanceScore: 0.9 },
          { id: 'b', documentName: 'legacy.pdf', chunkIndex: 3 },
        ]} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: /hr\.pdf/ })).toHaveAttribute('href', '/documents/d9');
    expect(screen.getByText('Page 2 · Section 1 · 90% match')).toBeInTheDocument();
    expect(screen.getByText('legacy.pdf').closest('a')).toBeNull();
  });
});

describe('Settings', () => {
  it('shows organization, profile, security and usage without fake settings', async () => {
    documentApi.list.mockResolvedValue({ documents: [doc()], pagination: { totalCount: 1 } });
    renderApp('/settings');
    expect(await screen.findByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
    for (const name of ['Organization', 'Profile', 'Security', 'Usage']) {
      expect(screen.getByRole('heading', { level: 2, name })).toBeInTheDocument();
    }
    expect(within(screen.getByRole('region', { name: 'Profile' })).getByText(USER.email)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Manage sign-in methods' })).toHaveAttribute('href', '/settings/account');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument(); // read-only: no unsupported edits
  });
});
