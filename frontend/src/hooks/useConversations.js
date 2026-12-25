/**
 * Conversation list for the active organization. The backend list is authoritative;
 * local updates after create/rename/delete only mirror successful server responses.
 *
 * Pages use the backend's page/limit pagination ("load more" appends the next page).
 * Switching organization resets the list, and a request sequence discards any response
 * still in flight for the previous organization so it cannot overwrite the new list.
 * Coming back to a page shows the last known first page while it refreshes (utils/listCache).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { conversationApi } from '../api/endpoints';
import { dropLists, listCacheVersion, listKey, readList, writeList } from '../utils/listCache';
import { hasMorePages, mergeById } from '../utils/pagination';

export function useConversations(organizationId, { limit = 50 } = {}) {
  const cacheKey = listKey('conversations', organizationId, { limit });
  const [initial] = useState(() => (organizationId ? readList(cacheKey) : null));
  const [conversations, setConversations] = useState(initial?.items || []);
  const [loading, setLoading] = useState(!initial);
  const [error, setError] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [totalCount, setTotalCount] = useState(initial?.totalCount ?? null); // from pagination; null when unknown
  const active = useRef(true);
  const requestSeq = useRef(0);
  const pagesLoaded = useRef(1);
  const loadingMoreRef = useRef(false);
  const listRef = useRef(conversations);
  listRef.current = conversations;

  const refreshing = useRef(false); // cached rows are shown and their refresh is in flight
  // A callback kept from a previous organization's render must not store what it now receives
  // (requests carry the current organization) under the previous organization's key.
  const orgRef = useRef(organizationId);
  orgRef.current = organizationId;

  /** `background`: cached rows are on screen, so no loading state, but a failure is reported. */
  const load = useCallback(async ({ silent = false, background = false } = {}) => {
    const seq = ++requestSeq.current;
    const version = listCacheVersion();
    if (!silent && !background) setLoading(true);
    try {
      const pages = pagesLoaded.current;
      const results = await Promise.all(
        Array.from({ length: pages }, (_, i) => conversationApi.list({ page: i + 1, limit })),
      );
      if (!active.current || seq !== requestSeq.current) return;
      const list = mergeById([], results.flatMap(r => r?.conversations || []));
      const last = results[results.length - 1];
      const total = Number.isFinite(last?.pagination?.totalCount) ? last.pagination.totalCount : null;
      if (pages === 1 && orgRef.current === organizationId) writeList(cacheKey, { items: list, totalCount: total }, version);
      setConversations(list);
      setTotalCount(total);
      setHasMore(hasMorePages(last?.pagination, {
        page: pages, pageSize: limit, received: last?.conversations?.length || 0, loaded: list.length,
      }));
      setError(null);
    } catch (err) {
      if (active.current && seq === requestSeq.current && !silent) setError(err);
    } finally {
      if (active.current && seq === requestSeq.current) {
        refreshing.current = false;
        if (!silent) setLoading(false);
      }
    }
  }, [limit, cacheKey, organizationId]);

  // After a successful change: forget the cached list, and restart a refresh that is still in
  // flight, because its answer may predate the change (e.g. bring a deleted row back).
  const changed = useCallback(() => {
    dropLists('conversations');
    if (active.current && refreshing.current) load({ silent: true });
  }, [load]);

  /** Append the next page. Superseded (reload / org switch) responses are discarded. */
  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const seq = ++requestSeq.current;
    const page = pagesLoaded.current + 1;
    setLoadingMore(true);
    try {
      const result = await conversationApi.list({ page, limit });
      if (!active.current || seq !== requestSeq.current) return;
      const next = result?.conversations || [];
      pagesLoaded.current = page;
      setConversations(prev => mergeById(prev, next));
      setHasMore(hasMorePages(result?.pagination, {
        page, pageSize: limit, received: next.length, loaded: mergeById(listRef.current, next).length,
      }));
      setError(null);
    } catch (err) {
      if (active.current && seq === requestSeq.current) setError(err);
    } finally {
      loadingMoreRef.current = false;
      if (active.current) setLoadingMore(false);
      // This request superseded any in-flight reload, whose own finally will not clear `loading`
      if (active.current && seq === requestSeq.current) setLoading(false);
    }
  }, [limit]);

  useEffect(() => {
    active.current = true;
    // Never show the previous organization's conversations while the new list loads
    requestSeq.current += 1;
    pagesLoaded.current = 1;
    const cached = organizationId ? readList(cacheKey) : null;
    refreshing.current = !!cached;
    setConversations(cached?.items || []);
    setTotalCount(cached?.totalCount ?? null);
    setHasMore(false); // "Load more" returns with the refreshed first page
    setError(null);
    if (cached) setLoading(false);
    if (organizationId) load({ background: !!cached });
    return () => { active.current = false; };
  }, [organizationId, cacheKey, load]);

  const create = useCallback(async (title) => {
    const result = await conversationApi.create(title);
    const conv = result?.conversation;
    if (conv) setConversations(prev => [conv, ...prev.filter(c => c.id !== conv.id)]);
    changed();
    return conv;
  }, [changed]);

  const rename = useCallback(async (id, title) => {
    const result = await conversationApi.rename(id, title);
    const conv = result?.conversation;
    if (conv) setConversations(prev => prev.map(c => (c.id === id ? { ...c, ...conv } : c)));
    changed();
    return conv;
  }, [changed]);

  const remove = useCallback(async (id) => {
    await conversationApi.remove(id);
    setConversations(prev => prev.filter(c => c.id !== id));
    changed();
  }, [changed]);

  /** Move a conversation to the top after activity (server also bumps updated_at). */
  const touch = useCallback((id) => {
    dropLists('conversations');
    setConversations(prev => {
      const found = prev.find(c => c.id === id);
      if (!found) return prev;
      return [{ ...found, updated_at: new Date().toISOString() }, ...prev.filter(c => c.id !== id)];
    });
  }, []);

  return {
    conversations, totalCount, loading, error, hasMore, loadingMore,
    reload: load, loadMore, create, rename, remove, touch,
  };
}
