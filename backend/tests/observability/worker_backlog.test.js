/**
 * Audit INF-07 — a stopped worker becomes visible: /health/ready reports worker_backlog down when
 * a runnable job has waited longer than WORKER_BACKLOG_ALERT_SECONDS (migration 026).
 * Real PostgreSQL (documind_test).
 */
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const { runChecks, DEFAULT_CHECKS } = require('../../src/observability/health');
const h = require('../streaming/stream.helpers');

let org;
let docId;
const probe = async () => (await pool.query('SELECT public.oldest_waiting_job_seconds() AS s')).rows[0].s;
const check = async () => (await runChecks({ worker_backlog: DEFAULT_CHECKS.worker_backlog }, 5000, new Map())).worker_backlog;

async function job(status, { updatedMinutesAgo = 0, nextAttemptMinutes = null } = {}) {
  await pool.query(
    `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts, updated_at, next_attempt_at)
     VALUES ($1, $2, 'text_extraction', $3, 0, 3, now() - make_interval(mins => $4),
             CASE WHEN $5::int IS NULL THEN NULL ELSE now() + make_interval(mins => $5::int) END)`,
    [org.orgId, docId, status, updatedMinutesAgo, nextAttemptMinutes],
  );
}

beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('backlog', ['admin']);
  ({ rows: [{ id: docId }] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, 'b.pdf', 'b.pdf', 'application/pdf', 10, 'backlog/b.pdf', 'uploaded') RETURNING id`,
    [org.orgId, org.users.admin.id]));
});
beforeEach(() => pool.query('DELETE FROM document_processing_jobs'));
afterAll(async () => {
  await h.truncateAll();
  await pool.end();
});

test('no waiting job: 0 and up', async () => {
  await job('completed', { updatedMinutesAgo: 600 });
  await job('processing', { updatedMinutesAgo: 600 }); // stale processing is job recovery's business
  expect(await probe()).toBe(0);
  expect((await check()).status).toBe('up');
});

test('a queued job older than the limit: down; a fresh one: up', async () => {
  await job('queued', { updatedMinutesAgo: 1 });
  expect(await probe()).toBeGreaterThanOrEqual(55);
  expect((await check()).status).toBe('up');

  await job('queued', { updatedMinutesAgo: Math.ceil(env.WORKER_BACKLOG_ALERT_SECONDS / 60) + 5 });
  expect(await probe()).toBeGreaterThan(env.WORKER_BACKLOG_ALERT_SECONDS);
  const result = await check();
  expect(result).toMatchObject({ status: 'down', required: false });
  expect(JSON.stringify(result)).not.toMatch(/backlog \d|seconds/); // the number is not published
});

test('a retry deferred into the future (e.g. AI quota) is not waiting on the worker', async () => {
  await job('retrying', { updatedMinutesAgo: 600, nextAttemptMinutes: 120 });
  expect(await probe()).toBe(0);
  await job('retrying', { updatedMinutesAgo: 600, nextAttemptMinutes: -30 }); // due 30 min ago
  expect(await probe()).toBeGreaterThanOrEqual(30 * 60 - 5);
  expect(await probe()).toBeLessThan(31 * 60);
});

test('the API login role can run the probe across tenants; the tenant role cannot', async () => {
  await job('queued', { updatedMinutesAgo: 30 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE documind_api');
    const { rows: [r] } = await client.query('SELECT public.oldest_waiting_job_seconds() AS s');
    expect(r.s).toBeGreaterThanOrEqual(30 * 60 - 5);
    await client.query('ROLLBACK');
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE documind_app');
    await expect(client.query('SELECT public.oldest_waiting_job_seconds()')).rejects.toThrow(/permission denied/);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
});
