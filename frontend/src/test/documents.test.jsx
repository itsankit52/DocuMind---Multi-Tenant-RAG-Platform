import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toApiError } from '../api/client';
import { useDocuments } from '../hooks/useDocuments';
import { documentApi } from './apiMock';
import { answerConfirm, deferred, mockSignedIn, renderApp, resetApiMocks } from './utils';

vi.mock('../api/endpoints', () => import('./apiMock'));

const doc = (over = {}) => ({
  id: 'd1',
  filename: 'policy.pdf',
  original_name: 'policy.pdf',
  mime_type: 'application/pdf',
  file_size: 204800,
  status: 'ready',
  created_at: '2026-09-20T10:00:00Z',
  updated_at: '2026-09-20T10:05:00Z',
  ...over,
});

const listOf = (...docs) => ({ documents: docs, pagination: { totalCount: docs.length } });
const pdf = (name = 'report.pdf') => new File(['%PDF-1.4 test'], name, { type: 'application/pdf' });

beforeEach(() => {
  resetApiMocks();
  mockSignedIn();
});

describe('Documents page', () => {
  it('lists documents with name, type, size and status', async () => {
    documentApi.list.mockResolvedValue(listOf(
      doc(),
      doc({ id: 'd2', filename: 'handbook.docx', original_name: 'handbook.docx', status: 'processing',
        mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', file_size: 1536 }),
      doc({ id: 'd3', filename: 'broken.pdf', original_name: 'broken.pdf', status: 'failed' }),
      doc({ id: 'd4', filename: 'new.pdf', original_name: 'new.pdf', status: 'uploaded' }),
    ));
    renderApp('/documents');
    const rows = await screen.findAllByRole('row');
    expect(rows).toHaveLength(5); // header + 4
    const first = within(rows[1]);
    expect(first.getByText('policy.pdf')).toBeInTheDocument();
    expect(first.getByText('PDF')).toBeInTheDocument();
    expect(first.getByText('200.0 KB')).toBeInTheDocument();
    expect(first.getByTestId('doc-status')).toHaveTextContent('Ready');
    expect(within(rows[2]).getByText('DOCX')).toBeInTheDocument();
    expect(within(rows[2]).getByTestId('doc-status')).toHaveTextContent('Processing');
    expect(within(rows[3]).getByTestId('doc-status')).toHaveTextContent('Failed');
    expect(within(rows[3]).getByRole('button', { name: 'Retry processing broken.pdf' })).toBeInTheDocument();
    expect(within(rows[4]).getByTestId('doc-status')).toHaveTextContent('Queued');
  });

  it('shows an empty state when there are no documents', async () => {
    renderApp('/documents');
    expect(await screen.findByText('No documents yet')).toBeInTheDocument();
  });

  it('uploads a file with progress, then refreshes the list', async () => {
    const pending = deferred();
    documentApi.upload.mockImplementation((file, { onProgress }) => {
      onProgress(40);
      return pending.promise;
    });
    renderApp('/documents');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Upload document' }));
    await user.upload(screen.getByLabelText(/Upload a document/), pdf());
    await user.click(screen.getByRole('button', { name: 'Upload' }));

    expect(await screen.findByRole('progressbar', { name: 'Upload progress' })).toHaveAttribute('aria-valuenow', '40');
    expect(screen.getByRole('button', { name: 'Uploading…' })).toBeDisabled();
    expect(documentApi.upload.mock.calls[0][0].name).toBe('report.pdf');

    documentApi.list.mockResolvedValue(listOf(doc({ id: 'n1', filename: 'report.pdf', original_name: 'report.pdf', status: 'uploaded' })));
    pending.resolve({ document: { id: 'n1', original_name: 'report.pdf', status: 'uploaded' } });

    expect(await screen.findByText(/Uploaded report.pdf/)).toBeInTheDocument();
    expect(await screen.findByText('report.pdf', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByTestId('doc-status')).toHaveTextContent('Queued');
  });

  it.each([
    ['the Cancel button', (user) => user.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', (user) => user.keyboard('{Escape}')],
  ])('an upload in progress can be cancelled with %s: the request is aborted and the list refreshed (audit FE-09)', async (_label, close) => {
    let signal;
    documentApi.upload.mockImplementation((file, opts) => {
      signal = opts.signal;
      return new Promise((resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('Request cancelled.'), { cancelled: true })));
      });
    });
    renderApp('/documents');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Upload document' }));
    await user.upload(screen.getByLabelText(/Upload a document/), pdf());
    await user.click(screen.getByRole('button', { name: 'Upload' }));
    await screen.findByRole('progressbar', { name: 'Upload progress' });
    const listCalls = documentApi.list.mock.calls.length;

    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    await close(user);

    expect(signal.aborted).toBe(true);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Upload document' })).not.toBeInTheDocument());
    await waitFor(() => expect(documentApi.list.mock.calls.length).toBeGreaterThan(listCalls));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a file dropped on the drop area is chosen; a drop is never left to the browser (audit FE-15)', async () => {
    renderApp('/documents');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Upload document' }));
    const zone = screen.getByText('Upload a document (PDF or DOCX)').closest('label');
    const file = pdf('dropped.pdf');
    expect(fireEvent.dragOver(zone, { dataTransfer: { files: [file], types: ['Files'] } })).toBe(false); // default prevented
    expect(fireEvent.drop(zone, { dataTransfer: { files: [file], types: ['Files'] } })).toBe(false);
    expect(await screen.findByText('dropped.pdf')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload' })).toBeEnabled();
    // dropped beside the area: still not opened by the browser
    expect(fireEvent.drop(document.body, { dataTransfer: { files: [file], types: ['Files'] } })).toBe(false);
  });

  it('says so when the same file was uploaded before (Phase 5.3)', async () => {
    documentApi.upload.mockResolvedValue({ document: {
      id: 'n2', original_name: 'report.pdf', status: 'uploaded',
      duplicateOf: { id: 'old', filename: 'report-2025.pdf', createdAt: '2026-01-01T00:00:00Z' },
    } });
    renderApp('/documents');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Upload document' }));
    await user.upload(screen.getByLabelText(/Upload a document/), pdf());
    await user.click(screen.getByRole('button', { name: 'Upload' }));
    expect(await screen.findByText(/already in this workspace as "report-2025.pdf"/)).toBeInTheDocument();
  });

  it('shows the server reason when an upload fails', async () => {
    documentApi.upload.mockRejectedValue(toApiError(413, 'File size exceeds maximum limit of 10MB.'));
    renderApp('/documents');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Upload document' }));
    await user.upload(screen.getByLabelText(/Upload a document/), pdf());
    await user.click(screen.getByRole('button', { name: 'Upload' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('File size exceeds maximum limit of 10MB.');
  });

  it('rejects unsupported file types before uploading (UX check only)', async () => {
    renderApp('/documents');
    const user = userEvent.setup({ applyAccept: false });
    await user.click(await screen.findByRole('button', { name: 'Upload document' }));
    await user.upload(screen.getByLabelText(/Upload a document/), new File(['x'], 'notes.txt', { type: 'text/plain' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Only PDF and DOCX files are supported.');
    expect(screen.getByRole('button', { name: 'Upload' })).toBeDisabled();
    expect(documentApi.upload).not.toHaveBeenCalled();
  });

  it('deletes a document after confirmation', async () => {
    documentApi.list.mockResolvedValue(listOf(doc()));
    documentApi.remove.mockResolvedValue({});
    renderApp('/documents');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Delete policy.pdf' }));
    expect(documentApi.remove).not.toHaveBeenCalled();
    await answerConfirm(user, 'Delete', 'Delete "policy.pdf"? This cannot be undone.');
    expect(documentApi.remove).toHaveBeenCalledWith('d1');
    expect(await screen.findByText('No documents yet')).toBeInTheDocument();
  });

  it('does not delete when the confirmation is cancelled', async () => {
    documentApi.list.mockResolvedValue(listOf(doc()));
    renderApp('/documents');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Delete policy.pdf' }));
    await answerConfirm(user, 'Cancel');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(documentApi.remove).not.toHaveBeenCalled();
  });

  it('renames a document', async () => {
    documentApi.list.mockResolvedValue(listOf(doc()));
    documentApi.rename.mockResolvedValue({ document: doc({ filename: 'renamed.pdf' }) });
    renderApp('/documents');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Rename policy.pdf' }));
    const input = screen.getByLabelText('New name');
    await user.clear(input);
    await user.type(input, 'renamed.pdf{Enter}');
    expect(documentApi.rename).toHaveBeenCalledWith('d1', 'renamed.pdf');
    expect(await screen.findByText('renamed.pdf')).toBeInTheDocument();
  });

  it('hides write actions for viewers (the backend still enforces RBAC)', async () => {
    mockSignedIn({ role: 'viewer' });
    documentApi.list.mockResolvedValue(listOf(doc()));
    renderApp('/documents');
    expect(await screen.findByRole('button', { name: 'Download policy.pdf' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Upload document' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete policy.pdf' })).not.toBeInTheDocument();
    expect(screen.getByText(/read-only access/)).toBeInTheDocument();
  });

  // Audit FE-07
  it('changing the sort keeps the rows, the count and the focused toolbar while the list reloads', async () => {
    documentApi.list.mockResolvedValue(listOf(doc(), doc({ id: 'd2', filename: 'b.pdf', original_name: 'b.pdf' })));
    renderApp('/documents');
    expect(await screen.findByText('b.pdf')).toBeInTheDocument();
    const next = deferred();
    documentApi.list.mockReturnValueOnce(next.promise);

    const sortBox = screen.getByLabelText('Sort');
    sortBox.focus();
    await userEvent.setup().selectOptions(sortBox, 'name');
    await waitFor(() => expect(documentApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ sort: 'name' })));

    // While the new page is in flight: same rows, same count, same focused select element
    expect(screen.getByText('policy.pdf')).toBeInTheDocument();
    expect(screen.getByText(/^2 documents/)).toBeInTheDocument();
    expect(screen.getByLabelText('Sort')).toBe(sortBox);
    expect(document.activeElement).toBe(sortBox);

    next.resolve(listOf(doc({ id: 'd2', filename: 'b.pdf', original_name: 'b.pdf' })));
    await waitFor(() => expect(screen.queryByText('policy.pdf')).not.toBeInTheDocument());
    expect(document.activeElement).toBe(sortBox);
  });

  it('shows a retryable error when the list fails to load', async () => {
    documentApi.list.mockRejectedValueOnce(toApiError(500, 'stack trace here'));
    renderApp('/documents');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Something went wrong on the server');
    expect(alert).not.toHaveTextContent('stack trace');
    documentApi.list.mockResolvedValue(listOf(doc()));
    await userEvent.setup().click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('policy.pdf')).toBeInTheDocument();
  });
});

describe('useDocuments status polling', () => {
  it('polls while documents are processing and stops once they finish', async () => {
    documentApi.list
      .mockResolvedValueOnce(listOf(doc({ status: 'uploaded' })))
      .mockResolvedValueOnce(listOf(doc({ status: 'processing' })))
      .mockResolvedValue(listOf(doc({ status: 'ready' })));
    const { result } = renderHook(() => useDocuments('org-a', { pollIntervalMs: 20 }));
    await waitFor(() => expect(result.current.documents[0]?.status).toBe('ready'));
    const calls = documentApi.list.mock.calls.length;
    expect(calls).toBe(3);
    await new Promise(r => setTimeout(r, 120));
    expect(documentApi.list).toHaveBeenCalledTimes(calls); // no polling after completion
  });

  it('a poll tick during "Load more" does not discard the next page (audit FE-11)', async () => {
    const page2 = deferred();
    documentApi.list.mockImplementation(({ page }) => (page === 2
      ? page2.promise
      : Promise.resolve({ documents: [doc({ id: 'p1', status: 'processing' })], pagination: { totalCount: 2 } })));
    const { result } = renderHook(() => useDocuments('org-a', { limit: 1, pollIntervalMs: 20 }));
    await waitFor(() => expect(result.current.hasMore).toBe(true));

    let more;
    result.current.loadMore().then(() => { more = true; });
    const before = documentApi.list.mock.calls.filter(([q]) => q.page === 1).length;
    await waitFor(() => expect(documentApi.list.mock.calls.filter(([q]) => q.page === 1).length).toBeGreaterThan(before)); // a poll ran
    await new Promise(r => setTimeout(r, 10));

    page2.resolve({ documents: [doc({ id: 'p2', filename: 'second.pdf', status: 'ready' })], pagination: { totalCount: 2 } });
    await waitFor(() => expect(more).toBe(true));
    await waitFor(() => expect(result.current.documents.map(d => d.id)).toEqual(['p1', 'p2']));
    expect(result.current.hasMore).toBe(false);
  });

  it('stops polling on unmount', async () => {
    documentApi.list.mockResolvedValue(listOf(doc({ status: 'processing' })));
    const { unmount } = renderHook(() => useDocuments('org-a', { pollIntervalMs: 20 }));
    await waitFor(() => expect(documentApi.list.mock.calls.length).toBeGreaterThanOrEqual(2));
    unmount();
    const calls = documentApi.list.mock.calls.length;
    await new Promise(r => setTimeout(r, 120));
    expect(documentApi.list).toHaveBeenCalledTimes(calls);
  });

  it('pauses polling while the tab is hidden and refreshes once when it is visible again (Phase 3.8)', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get');
    try {
      documentApi.list.mockResolvedValue(listOf(doc({ status: 'processing' })));
      hidden.mockReturnValue(true);
      renderHook(() => useDocuments('org-a', { pollIntervalMs: 20 }));
      await waitFor(() => expect(documentApi.list).toHaveBeenCalledTimes(1)); // initial load only
      await new Promise(r => setTimeout(r, 150));
      expect(documentApi.list).toHaveBeenCalledTimes(1); // no polls while hidden

      documentApi.list.mockResolvedValue(listOf(doc({ status: 'ready' })));
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event('visibilitychange'));
      await waitFor(() => expect(documentApi.list).toHaveBeenCalledTimes(2)); // one refresh on return
      await new Promise(r => setTimeout(r, 120));
      expect(documentApi.list).toHaveBeenCalledTimes(2); // finished: polling stops
    } finally {
      hidden.mockRestore();
    }
  });

  it('gives up after repeated polling errors instead of polling forever', async () => {
    documentApi.list
      .mockResolvedValueOnce(listOf(doc({ status: 'processing' })))
      .mockRejectedValue(toApiError(0));
    const { result } = renderHook(() => useDocuments('org-a', { pollIntervalMs: 5 }));
    await new Promise(r => setTimeout(r, 600));
    const calls = documentApi.list.mock.calls.length;
    expect(calls).toBeLessThanOrEqual(7); // 1 load + at most 5 failed polls (+ scheduling slack)
    await new Promise(r => setTimeout(r, 200));
    expect(documentApi.list).toHaveBeenCalledTimes(calls);
    // Phase 4.8: giving up is reported instead of leaving the list silently "Processing"
    expect(result.current.error).toBeTruthy();
  });

  it('a single failed background poll stays silent (Phase 4.8)', async () => {
    documentApi.list
      .mockResolvedValueOnce(listOf(doc({ status: 'processing' })))
      .mockRejectedValueOnce(toApiError(0))
      .mockResolvedValue(listOf(doc({ status: 'ready' })));
    const { result } = renderHook(() => useDocuments('org-a', { pollIntervalMs: 5 }));
    await waitFor(() => expect(result.current.documents[0]?.status).toBe('ready'));
    expect(result.current.error).toBeNull();
  });
});

describe('downloadDocument (audit FE-15)', () => {
  it('saves the file under its current, renamed name', async () => {
    const { downloadDocument } = await import('../hooks/useDocuments');
    documentApi.download.mockResolvedValue({ data: new Blob(['%PDF']) });
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    let saved;
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () { saved = this.download; });
    await downloadDocument(doc({ filename: 'Renamed report.pdf', original_name: 'scan_0001.pdf' }));
    expect(saved).toBe('Renamed report.pdf');
    expect(click).toHaveBeenCalledTimes(1);
    expect(created).toHaveBeenCalledTimes(1);
  });
});
