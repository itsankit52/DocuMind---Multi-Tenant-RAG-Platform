/** Phase 2: lists reappear at once when a page is opened again, and are refreshed from the server. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toApiError } from '../api/client';
import { useConversations } from '../hooks/useConversations';
import { useDocuments } from '../hooks/useDocuments';
import { LIST_CACHE_MAX_AGE_MS, listCacheVersion, listKey, readList, writeList } from '../utils/listCache';
import { authApi, conversationApi, documentApi } from './apiMock';
import { answerConfirm, deferred, mockSignedIn, renderApp, resetApiMocks, USER } from './utils';

vi.mock('../api/endpoints', () => import('./apiMock'));

const doc = (id, over = {}) => ({
  id, filename: `${id}.pdf`, original_name: `${id}.pdf`, mime_type: 'application/pdf',
  file_size: 1024, status: 'ready', created_at: '2026-09-20T10:00:00Z', updated_at: '2026-09-20T10:00:00Z', ...over,
});
const conv = (id) => ({ id, title: `Conversation ${id}`, updated_at: '2026-09-20T10:00:00Z' });
const docList = (...docs) => ({ documents: docs, pagination: { totalCount: docs.length, totalPages: 1 } });
const convList = (...convs) => ({ conversations: convs, pagination: { totalCount: convs.length, totalPages: 1 } });
const ids = rows => rows.map(r => r.id);

beforeEach(() => { resetApiMocks(); mockSignedIn(); });
afterEach(() => vi.useRealTimers());

/** Load a hook once and leave the page, so its first page is remembered. */
async function visit(hook, ready) {
  const view = renderHook(hook);
  await waitFor(() => expect(ready(view.result.current)).toBe(true));
  view.unmount();
}
const visitDocs = () => visit(() => useDocuments('org-a'), d => d.documents.length > 0);
const visitConvs = () => visit(() => useConversations('org-a'), c => c.conversations.length > 0);

describe('Returning to a list', () => {
  it('shows the known documents on the first render, then the server\'s current ones', async () => {
    documentApi.list.mockResolvedValue(docList(doc('d1')));
    await visitDocs();
    const fresh = deferred();
    documentApi.list.mockReturnValue(fresh.promise);
    const renders = [];
    const { result } = renderHook(() => { const d = useDocuments('org-a'); renders.push([d.loading, ids(d.documents)]); return d; });
    expect(renders[0]).toEqual([false, ['d1']]);
    expect(documentApi.list).toHaveBeenCalledTimes(2); // always refreshed
    await act(async () => fresh.resolve(docList(doc('d2'), doc('d1'))));
    expect(ids(result.current.documents)).toEqual(['d2', 'd1']);
    expect(result.current.totalCount).toBe(2);
    expect(renders.every(([loading]) => !loading)).toBe(true);
  });

  it('shows the known conversations and their total at once', async () => {
    conversationApi.list.mockResolvedValue(convList(conv('c1'), conv('c2')));
    await visitConvs();
    conversationApi.list.mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => useConversations('org-a'));
    expect(result.current).toMatchObject({ loading: false, totalCount: 2 });
    expect(ids(result.current.conversations)).toEqual(['c1', 'c2']);
  });

  it('reports a failed refresh instead of silently showing old rows', async () => {
    documentApi.list.mockResolvedValue(docList(doc('d1')));
    conversationApi.list.mockResolvedValue(convList(conv('c1')));
    await visitDocs();
    await visitConvs();
    documentApi.list.mockRejectedValue(toApiError(503));
    conversationApi.list.mockRejectedValue(toApiError(503));
    const docs = renderHook(() => useDocuments('org-a'));
    const convs = renderHook(() => useConversations('org-a'));
    await waitFor(() => expect(docs.result.current.error?.status).toBe(503));
    await waitFor(() => expect(convs.result.current.error?.status).toBe(503));
  });

  it('never shows one organization\'s rows in another', async () => {
    documentApi.list.mockResolvedValue(docList(doc('d1')));
    conversationApi.list.mockResolvedValue(convList(conv('c1')));
    await visitDocs();
    await visitConvs();
    documentApi.list.mockReturnValue(new Promise(() => {}));
    conversationApi.list.mockReturnValue(new Promise(() => {}));
    expect(renderHook(() => useDocuments('org-b')).result.current).toMatchObject({ documents: [], loading: true });
    expect(renderHook(() => useConversations('org-b')).result.current).toMatchObject({ conversations: [], loading: true });
  });

  it('a callback left over from the previous organization does not store rows under its key', async () => {
    documentApi.list.mockResolvedValue(docList(doc('a1')));
    const { result, rerender } = renderHook(({ org }) => useDocuments(org), { initialProps: { org: 'org-a' } });
    await waitFor(() => expect(result.current.documents).toHaveLength(1));
    const reloadFromA = result.current.reload;
    documentApi.list.mockResolvedValue(docList(doc('b1')));
    rerender({ org: 'org-b' });
    await waitFor(() => expect(ids(result.current.documents)).toEqual(['b1']));
    await act(() => reloadFromA());
    expect(ids(readList(listKey('documents', 'org-a', { limit: 50 })).items)).toEqual(['a1']);
  });

  it('filtered results are not remembered as the list', async () => {
    documentApi.list.mockResolvedValue(docList(doc('d1')));
    await visit(() => useDocuments('org-a', { filters: { search: 'd1' } }), d => d.documents.length > 0);
    expect(readList(listKey('documents', 'org-a', { limit: 50 }))).toBeNull();
  });
});

describe('Changes and the remembered lists', () => {
  it('a document deleted while the refresh is in flight does not come back', async () => {
    documentApi.list.mockResolvedValue(docList(doc('d1'), doc('d2')));
    await visitDocs();
    const stale = deferred();
    documentApi.list.mockReturnValueOnce(stale.promise).mockResolvedValue(docList(doc('d2')));
    documentApi.remove.mockResolvedValue({});
    const { result } = renderHook(() => useDocuments('org-a'));
    await act(() => result.current.remove('d1'));
    await act(async () => stale.resolve(docList(doc('d1'), doc('d2'))));
    expect(ids(result.current.documents)).toEqual(['d2']);
    expect(ids(readList(listKey('documents', 'org-a', { limit: 50 })).items)).toEqual(['d2']);
  });

  it('a conversation created while the refresh is in flight stays in the list', async () => {
    conversationApi.list.mockResolvedValue(convList(conv('c1')));
    await visitConvs();
    const stale = deferred();
    conversationApi.list.mockReturnValueOnce(stale.promise).mockResolvedValue(convList(conv('c9'), conv('c1')));
    conversationApi.create.mockResolvedValue({ conversation: conv('c9') });
    const { result } = renderHook(() => useConversations('org-a'));
    await act(() => result.current.create('x'));
    await act(async () => stale.resolve(convList(conv('c1'))));
    expect(ids(result.current.conversations)).toEqual(['c9', 'c1']);
  });

  it('a deleted document is not shown when the Documents page is opened again', async () => {
    documentApi.list.mockResolvedValue(docList(doc('d1'), doc('d2')));
    documentApi.get.mockResolvedValue({ document: doc('d1') });
    documentApi.processing.mockResolvedValue({});
    documentApi.remove.mockResolvedValue({});
    renderApp('/documents');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('link', { name: 'd1.pdf' }));
    const remove = await screen.findByRole('button', { name: /Delete/ });
    documentApi.list.mockReturnValue(new Promise(() => {})); // the refresh never answers
    await user.click(remove);
    await answerConfirm(user, 'Delete');
    expect(await screen.findByRole('status', { name: 'Loading documents…' })).toBeInTheDocument();
    expect(screen.queryByText('d1.pdf')).not.toBeInTheDocument();
  });

  it('a list requested before a change is not stored after it', () => {
    const before = listCacheVersion();
    writeList('documents:o:{}', 1, before);
    expect(readList('documents:o:{}')).toBe(1);
    writeList('documents:o:{}', 2, before - 1);
    expect(readList('documents:o:{}')).toBe(1);
  });

  it('old entries are not shown', () => {
    vi.useFakeTimers();
    writeList('documents:o:{}', 1, listCacheVersion());
    vi.advanceTimersByTime(LIST_CACHE_MAX_AGE_MS + 1);
    expect(readList('documents:o:{}')).toBeNull();
  });
});

describe('Privacy', () => {
  const key = listKey('conversations', 'org-a', { limit: 50 });
  const signedInWithList = async () => {
    conversationApi.list.mockResolvedValue(convList(conv('c1')));
    renderApp('/');
    await screen.findByText('Conversation c1');
    expect(readList(key)).not.toBeNull();
  };

  it('signing out empties the remembered lists', async () => {
    authApi.logout.mockResolvedValue({});
    await signedInWithList();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(authApi.logout).toHaveBeenCalled());
    await waitFor(() => expect(readList(key)).toBeNull());
  });

  it('another user signing in never sees the previous user\'s lists', async () => {
    await signedInWithList();
    const { useAuth, AuthProvider } = await import('../context/AuthContext');
    const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider });
    await waitFor(() => expect(result.current.user?.id).toBe(USER.id));
    writeList(key, { items: [conv('c1')], totalCount: 1 }, listCacheVersion());
    await act(() => result.current.refreshUser());
    expect(readList(key)).not.toBeNull(); // same user: kept
    authApi.me.mockResolvedValue({ user: { ...USER, id: 'u2' }, organizations: [] });
    await act(() => result.current.refreshUser());
    expect(readList(key)).toBeNull();
  });
});
