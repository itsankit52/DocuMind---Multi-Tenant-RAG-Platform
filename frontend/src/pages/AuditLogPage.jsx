/**
 * /settings/audit — the organization's audit log (admin only; enforced by the backend).
 * Phase 5.6. GET /api/organizations/:id/audit-logs, newest first, "Load more" pagination,
 * optional action filter. Metadata is already sanitized by the backend.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { organizationApi } from '../api/endpoints';
import { useAuth } from '../context/AuthContext';
import { Alert, EmptyState, PageHeader, SkeletonRows } from '../components/Feedback';
import { formatDateTime } from '../utils/format';

const label = (action) => action.toLowerCase().replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());

function details(metadata) {
  const entries = Object.entries(metadata || {}).filter(([, v]) => v !== null && typeof v !== 'object');
  return entries.slice(0, 4).map(([k, v]) => `${k}: ${String(v)}`).join(' · ');
}

export function AuditLogPage() {
  const { activeOrganization } = useAuth();
  const orgId = activeOrganization?.organization_id;
  const [entries, setEntries] = useState([]);
  const [actions, setActions] = useState([]);
  const [action, setAction] = useState('');
  const [nextCursor, setNextCursor] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(null);
  // Audit FE-10: every filter / organization change starts a new generation; responses of an
  // older generation (a slow earlier request, or a Load more started before the change) are dropped.
  const generation = useRef(0);

  const load = useCallback(async (cursor, gen) => {
    const result = await organizationApi.listAuditLogs(orgId, { action: action || undefined, cursor });
    if (gen !== generation.current) return false;
    setEntries(prev => (cursor ? [...prev, ...(result?.entries || [])] : result?.entries || []));
    setNextCursor(result?.nextCursor || null);
    if (!cursor && result?.actions) setActions(result.actions);
    return true;
  }, [orgId, action]);

  useEffect(() => {
    const gen = ++generation.current;
    if (!orgId) return undefined;
    setLoading(true);
    setError(null);
    load(null, gen)
      .catch(err => gen === generation.current && setError(err))
      .finally(() => gen === generation.current && setLoading(false));
    return () => { generation.current += 1; };
  }, [orgId, load]);

  const loadMore = async () => {
    const gen = generation.current;
    setLoadingMore(true);
    try { await load(nextCursor, gen); } catch (err) { if (gen === generation.current) setError(err); } finally { setLoadingMore(false); }
  };

  return (
    <div className="page">
      <PageHeader title="Audit log" description="Changes made in this organization, newest first." />
      <div className="filter-bar">
        <label className="field-label" htmlFor="audit-action">Action</label>
        <select id="audit-action" className="input input-sm" value={action} onChange={e => setAction(e.target.value)}>
          <option value="">All actions</option>
          {actions.map(a => <option key={a} value={a}>{label(a)}</option>)}
        </select>
      </div>
      {error && <Alert error={error} onDismiss={() => setError(null)} />}
      {loading ? <div className="card"><SkeletonRows label="Loading audit log…" /></div> : entries.length === 0 ? (
        <div className="card"><EmptyState title="No audit entries" icon="shieldCheck">Nothing has been recorded for this filter yet.</EmptyState></div>
      ) : (
        <div className="table-wrap">
          <table className="table table-stack" aria-label="Audit log">
            <thead><tr><th scope="col">When</th><th scope="col">Action</th><th scope="col">By</th><th scope="col" className="hide-sm">Details</th></tr></thead>
            <tbody>
              {entries.map(e => (
                <tr key={e.id}>
                  <td className="muted">{formatDateTime(e.createdAt)}</td>
                  <td className="cell-full font-medium">{label(e.action)}</td>
                  <td className="muted">{e.actor ? (e.actor.email || 'Former user') : 'System'}</td>
                  <td className="muted small hide-sm">{details(e.metadata)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {nextCursor && (
            <div className="load-more">
              <button type="button" className="btn btn-secondary btn-sm" onClick={loadMore} disabled={loadingMore}>
                {loadingMore ? 'Loading…' : 'Load more'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
