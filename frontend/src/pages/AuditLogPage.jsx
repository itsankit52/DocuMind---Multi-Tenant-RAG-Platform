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
  const active = useRef(true);

  const load = useCallback(async (cursor) => {
    const result = await organizationApi.listAuditLogs(orgId, { action: action || undefined, cursor });
    if (!active.current) return;
    setEntries(prev => (cursor ? [...prev, ...(result?.entries || [])] : result?.entries || []));
    setNextCursor(result?.nextCursor || null);
    if (!cursor && result?.actions) setActions(result.actions);
  }, [orgId, action]);

  useEffect(() => {
    active.current = true;
    if (!orgId) return undefined;
    setLoading(true);
    setError(null);
    load(null).catch(err => active.current && setError(err)).finally(() => active.current && setLoading(false));
    return () => { active.current = false; };
  }, [orgId, load]);

  const loadMore = async () => {
    setLoadingMore(true);
    try { await load(nextCursor); } catch (err) { setError(err); } finally { setLoadingMore(false); }
  };

  return (
    <div className="page">
      <PageHeader title="Audit log" description="Changes made in this organization, newest first." />
      <div className="card">
        <label className="field-label" htmlFor="audit-action">Action</label>
        <select id="audit-action" className="input role-select" value={action} onChange={e => setAction(e.target.value)}>
          <option value="">All actions</option>
          {actions.map(a => <option key={a} value={a}>{label(a)}</option>)}
        </select>
      </div>
      {error && <Alert error={error} onDismiss={() => setError(null)} />}
      {loading ? <div className="card"><SkeletonRows label="Loading audit log…" /></div> : entries.length === 0 ? (
        <EmptyState title="No audit entries" icon="shieldCheck">Nothing has been recorded for this filter yet.</EmptyState>
      ) : (
        <div className="card table-wrap">
          <table className="table" aria-label="Audit log">
            <thead><tr><th>When</th><th>Action</th><th>By</th><th className="hide-sm">Details</th></tr></thead>
            <tbody>
              {entries.map(e => (
                <tr key={e.id}>
                  <td>{formatDateTime(e.createdAt)}</td>
                  <td>{label(e.action)}</td>
                  <td className="muted">{e.actor ? (e.actor.email || 'Former user') : 'System'}</td>
                  <td className="muted small hide-sm">{details(e.metadata)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {nextCursor && (
            <button type="button" className="btn btn-secondary" onClick={loadMore} disabled={loadingMore}>
              {loadingMore ? 'Loading…' : 'Load more'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
