/**
 * Audit WRK-03: one failing candidate no longer ends the stale-job sweep, and a stale
 * 'processing' job with no attempts left cannot be claimed for an extra attempt.
 * Real PostgreSQL (documind_test).
 */
const { pool } = require('../../src/db');
const { withTenantTransaction } = require('../../src/db/transaction');
const outboxRepo = require('../../src/repositories/outbox.repository');
const jobRepo = require('../../src/repositories/job.repository');
const { recoverStaleJobs } = require('../../src/workers/job-recovery');
const h = require('../streaming/stream.helpers');

let org;
async function staleJob({ status = 'processing', attempts = 1, maxAttempts = 3 } = {}) {
  const { rows: [d] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, 'f.pdf', 'f.pdf', 'application/pdf', 1, 'k', 'processing') RETURNING id`, [org.orgId, org.users.admin.id]);
  const { rows: [j] } = await pool.query(
    `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts, locked_at, updated_at)
     VALUES ($1, $2, 'text_extraction', $3, $4, $5, now() - interval '2 hours', now() - interval '2 hours') RETURNING id`,
    [org.orgId, d.id, status, attempts, maxAttempts]);
  return j.id;
}

beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('wrk03', ['admin']);
});
beforeEach(async () => {
  await pool.query('TRUNCATE outbox_events');
  await pool.query('DELETE FROM document_processing_jobs');
  await pool.query('DELETE FROM documents');
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await h.truncateAll();
  await pool.end();
});

test('one failing candidate does not stop the others', async () => {
  const first = await staleJob();
  const second = await staleJob();
  const real = outboxRepo.createEvent;
  let calls = 0;
  jest.spyOn(outboxRepo, 'createEvent').mockImplementation((...args) => {
    calls += 1;
    if (calls === 1) return Promise.reject(new Error('simulated write failure'));
    return real(...args);
  });
  const summary = await recoverStaleJobs({ lockTimeoutMinutes: 30, limit: 50 });
  expect(summary.errors).toBe(1);
  expect(summary.requeued).toBe(1);
  const { rows } = await pool.query('SELECT id, status FROM document_processing_jobs WHERE id = ANY($1::uuid[]) ORDER BY id', [[first, second]]);
  const byStatus = rows.map(r => r.status).sort();
  expect(byStatus).toEqual(['processing', 'retrying']); // the failed one is rolled back, left for the next sweep
});

test('a stale processing job with no attempts left cannot be claimed again', async () => {
  const exhausted = await staleJob({ attempts: 3, maxAttempts: 3 });
  const claimed = await withTenantTransaction(org.orgId, (c) => jobRepo.claimJob(c, exhausted, 'worker-x'));
  expect(claimed).toBeNull();
  const fresh = await staleJob({ attempts: 1, maxAttempts: 3 });
  const reclaimed = await withTenantTransaction(org.orgId, (c) => jobRepo.claimJob(c, fresh, 'worker-x'));
  expect(reclaimed).toMatchObject({ status: 'processing', attempts: 2 });
});
