/**
 * Documents for the active organization, with status polling while any document is
 * queued/processing. Polling uses the existing list endpoint (one request per tick),
 * stops when nothing is pending, pauses while the tab is hidden, backs off on errors, and is
 * cleared on unmount.
 *
 * Pages are fetched with the backend's page/limit pagination; "load more" appends the next
 * page and a reload/poll refreshes every page loaded so far. Switching organization resets
 * the list and discards any response still in flight for the previous organization.
 * Coming back to a page shows the last known first page (unfiltered) while it refreshes
 * (utils/listCache).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { documentApi } from '../api/endpoints';
import { isDocumentPending } from '../utils/format';
import { dropLists, listCacheVersion, listKey, readList, writeList } from '../utils/listCache';
import { hasMorePages, mergeById } from '../utils/pagination';

export const POLL_INTERVAL_MS = 3000;
export const MAX_POLL_INTERVAL_MS = 15000;
export const MAX_POLL_ERRORS = 5;

export function useDocuments(organizationId, { limit = 50, pollIntervalMs = POLL_INTERVAL_MS, filters } = {}) {
  // Phase 5.1: search/filter/sort run on the server; a change reloads from the first page.
  const filterKey = JSON.stringify(filters || {});
  const query = useMemo(() => JSON.parse(filterKey), [filterKey]);
  // Only the unfiltered list is cached
  const cacheKey = organizationId && filterKey === '{}' ? listKey('documents', organizationId, { limit }) : null;
  const [initial] = useState(() => (cacheKey ? readList(cacheKey) : null));
  const [documents, setDocuments] = useState(initial?.items || []);
  const [totalCount, setTotalCount] = useState(initial?.totalCount ?? 0);
  const [loading, setLoading] = useState(!initial);
  const [error, setError] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const timer = useRef(null);
  const pollErrors = useRef(0);
  const active = useRef(true);
  // Audit FE-11: separate sequences. contextSeq changes with the organization / filters and
  // discards everything in flight; loadSeq orders reloads and poll ticks among themselves only,
  // so a poll tick no longer discards a "Load more" that is still in flight.
  const contextSeq = useRef(0);
  const loadSeq = useRef(0);
  const pagesLoaded = useRef(1);
  const loadingMoreRef = useRef(false);
  const docsRef = useRef(documents);
  docsRef.current = documents;
  const listOrg = useRef(undefined); // organization whose rows `documents` holds

  const clearTimer = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };

  const refreshing = useRef(false); // cached rows are shown and their refresh is in flight
  // A callback kept from a previous organization's render must not store what it now receives
  // (requests carry the current organization) under the previous organization's key.
  const orgRef = useRef(organizationId);
  orgRef.current = organizationId;

  /** `background`: cached rows are on screen, so no loading state, but a failure is reported. */
  const load = useCallback(async ({ silent = false, background = false } = {}) => {
    const ctx = contextSeq.current;
    const seq = ++loadSeq.current;
    const current = () => active.current && ctx === contextSeq.current && seq === loadSeq.current;
    const version = listCacheVersion();
    if (!silent && !background) setLoading(true);
    try {
      const pages = pagesLoaded.current;
      const results = await Promise.all(
        Array.from({ length: pages }, (_, i) => documentApi.list({ page: i + 1, limit, ...query })),
      );
      // A page appended meanwhile is not in these results: keep the list as it is
      if (!current() || pages !== pagesLoaded.current) return null;
      const docs = mergeById([], results.flatMap(r => r?.documents || []));
      const last = results[results.length - 1];
      const total = last?.pagination?.totalCount ?? docs.length;
      if (cacheKey && pages === 1 && orgRef.current === organizationId) writeList(cacheKey, { items: docs, totalCount: total }, version);
      setDocuments(docs);
      setTotalCount(total);
      setHasMore(hasMorePages(last?.pagination, {
        page: pages, pageSize: limit, received: last?.documents?.length || 0, loaded: docs.length,
      }));
      setError(null);
      pollErrors.current = 0;
      return docs;
    } catch (err) {
      if (!current()) return null;
      pollErrors.current += 1;
      // Phase 4.8: background polling stops after MAX_POLL_ERRORS failures; say so instead of
      // leaving documents silently stuck in "Processing".
      if (!silent || pollErrors.current >= MAX_POLL_ERRORS) setError(err);
      return null;
    } finally {
      if (current()) {
        refreshing.current = false;
        if (!silent) setLoading(false);
      }
    }
  }, [limit, query, cacheKey, organizationId]);

  // After a successful change: forget the cached lists, and restart a refresh that is still in
  // flight, because its answer may predate the change (e.g. bring a deleted row back).
  const changed = useCallback(() => {
    dropLists('documents');
    if (active.current && refreshing.current) load({ silent: true });
  }, [load]);

  /** Append the next page. Responses for a previous organization or filter are discarded. */
  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const ctx = contextSeq.current;
    const current = () => active.current && ctx === contextSeq.current;
    const page = pagesLoaded.current + 1;
    setLoadingMore(true);
    try {
      const result = await documentApi.list({ page, limit, ...query });
      if (!current()) return;
      const next = result?.documents || [];
      pagesLoaded.current = page;
      setDocuments(prev => mergeById(prev, next));
      const total = result?.pagination?.totalCount;
      if (Number.isFinite(total)) setTotalCount(total);
      setHasMore(hasMorePages(result?.pagination, {
        page, pageSize: limit, received: next.length, loaded: mergeById(docsRef.current, next).length,
      }));
      setError(null);
    } catch (err) {
      if (current()) setError(err);
    } finally {
      loadingMoreRef.current = false;
      if (active.current) setLoadingMore(false);
    }
  }, [limit, query]);

  // Schedule the next poll only while something is still processing
  useEffect(() => {
    clearTimer();
    const pending = documents.some(d => isDocumentPending(d.status));
    if (!pending || pollErrors.current >= MAX_POLL_ERRORS) return undefined;
    // Phase 3.8: no polling in a hidden tab; one refresh as soon as it is visible again
    if (typeof document !== 'undefined' && document.hidden) {
      const onVisible = () => {
        if (document.hidden) return;
        document.removeEventListener('visibilitychange', onVisible);
        load({ silent: true });
      };
      document.addEventListener('visibilitychange', onVisible);
      return () => document.removeEventListener('visibilitychange', onVisible);
    }
    const delay = Math.min(pollIntervalMs * 2 ** pollErrors.current, MAX_POLL_INTERVAL_MS);
    timer.current = setTimeout(async () => {
      const docs = await load({ silent: true });
      if (docs === null && active.current) {
        // keep polling with backoff after a failed tick
        setDocuments(prev => [...prev]);
      }
    }, delay);
    return clearTimer;
  }, [documents, load, pollIntervalMs]);

  useEffect(() => {
    active.current = true;
    contextSeq.current += 1; // any response still in flight is for the old org or filters
    pagesLoaded.current = 1;
    pollErrors.current = 0;
    // Never show the previous organization's documents while the new list loads. A filter or
    // sort change (which also re-runs this effect, through `load`) keeps the current rows until
    // the new first page arrives (audit FE-07): emptying them unmounted the toolbar, losing
    // keyboard focus, and flashed "0 documents".
    let cached = null;
    if (listOrg.current !== organizationId) {
      listOrg.current = organizationId;
      cached = cacheKey ? readList(cacheKey) : null;
      setDocuments(cached?.items || []);
      setTotalCount(cached?.totalCount ?? 0);
      setHasMore(false); // "Load more" returns with the refreshed first page
      if (cached) setLoading(false);
    }
    refreshing.current = !!cached;
    setError(null);
    if (organizationId) load({ background: !!cached });
    return () => {
      active.current = false;
      clearTimer();
    };
  }, [organizationId, cacheKey, load]);

  const upload = useCallback(async (file, onProgress, signal) => {
    try {
      const result = await documentApi.upload(file, { onProgress, signal });
      dropLists('documents');
      await load({ silent: true });
      return result?.document;
    } catch (err) {
      // Audit FE-09: a cancelled upload may already have reached the server; show what it kept
      dropLists('documents');
      if (signal?.aborted) load({ silent: true }).catch(() => {});
      throw err;
    }
  }, [load]);

  const rename = useCallback(async (id, filename) => {
    const result = await documentApi.rename(id, filename);
    const updated = result?.document;
    if (updated) setDocuments(prev => prev.map(d => (d.id === id ? { ...d, ...updated } : d)));
    changed();
    return updated;
  }, [changed]);

  const remove = useCallback(async (id) => {
    await documentApi.remove(id);
    setDocuments(prev => prev.filter(d => d.id !== id));
    setTotalCount(c => Math.max(0, c - 1));
    changed();
  }, [changed]);

  const reprocess = useCallback(async (id) => {
    await documentApi.reprocess(id);
    dropLists('documents');
    await load({ silent: true });
  }, [load]);

  return {
    documents, totalCount, loading, error, hasMore, loadingMore,
    reload: load, loadMore, upload, rename, remove, reprocess,
  };
}

/** Trigger a browser download of a document fetched with the tenant header. */
export async function downloadDocument(doc) {
  const res = await documentApi.download(doc.id);
  const url = URL.createObjectURL(res.data);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = doc.filename || doc.original_name || 'document'; // the current (possibly renamed) name, audit FE-15
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
