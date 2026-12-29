/**
 * /settings/usage — organization usage analytics (admin only; enforced by the backend).
 * Phase 5.5. GET /api/organizations/:id/analytics: organization-wide counts only (conversations
 * are private to their creator, so there is no per-person or message-level data here).
 */

import { useEffect, useState } from 'react';
import { organizationApi } from '../api/endpoints';
import { useAuth } from '../context/AuthContext';
import { Alert, EmptyState, PageHeader, SkeletonRows } from '../components/Feedback';
import { formatBytes } from '../utils/format';

const PERIODS = [7, 30, 90];

function Stat({ label, value, note }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
      {note && <span className="stat-note">{note}</span>}
    </div>
  );
}

export function UsagePage() {
  const { activeOrganization } = useAuth();
  const orgId = activeOrganization?.organization_id;
  const [days, setDays] = useState(30);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let live = true;
    if (!orgId) return undefined;
    setData(null);
    setError(null);
    organizationApi.analytics(orgId, { days })
      .then(r => live && setData(r), err => live && setError(err));
    return () => { live = false; };
  }, [orgId, days]);

  const busyDays = data ? data.questionsByDay.filter(d => d.questions > 0).reverse() : [];

  return (
    <div className="page">
      <PageHeader title="Usage" description="How this organization uses DocuMind. Counts only; conversations stay private." />
      <div className="filter-bar">
        <label className="field-label" htmlFor="usage-period">Period</label>
        <select id="usage-period" className="input input-sm" value={days} onChange={e => setDays(Number(e.target.value))}>
          {PERIODS.map(p => <option key={p} value={p}>Last {p} days</option>)}
        </select>
      </div>
      {error && <Alert error={error} onDismiss={() => setError(null)} />}
      {!data && !error && <div className="card"><SkeletonRows label="Loading usage…" /></div>}
      {data && (
        <>
          <section className="stat-grid" aria-label="Usage summary">
            <Stat label="Questions" value={data.chat.questions} note={`${data.chat.activeUsers} active ${data.chat.activeUsers === 1 ? 'person' : 'people'}`} />
            <Stat label="Failed answers" value={data.chat.failedAnswers} />
            <Stat label="Documents" value={data.documents.total} note={`${formatBytes(data.documents.storageBytes)} stored`} />
            <Stat
              label="Processing"
              value={`${data.processing.succeeded} ok · ${data.processing.failed} failed`}
              note={data.processing.medianSeconds === null ? 'No runs in this period' : `Median ${data.processing.medianSeconds} s`}
            />
          </section>
          <div className="table-wrap mt-6">
            {busyDays.length === 0 ? (
              <EmptyState icon="barChart" title="No questions were asked in this period." />
            ) : (
              <table className="table" aria-label="Questions per day">
                <thead><tr><th scope="col">Day (UTC)</th><th scope="col">Questions</th></tr></thead>
                <tbody>
                  {busyDays.map(d => <tr key={d.day}><td>{d.day}</td><td className="tabular-nums">{d.questions}</td></tr>)}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
    </div>
  );
}
