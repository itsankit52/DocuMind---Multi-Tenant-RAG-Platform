/**
 * Phase 4.4 (R1/R2) — worker maintenance against the real test database and broker
 * (documind_test + isolated test queues).
 *  - A startup run relays an old pending outbox event and recovers a stale job in the same tick,
 *    relay first, then sweep; a fresh event (younger than 30 s) is never relayed, so the relay
 *    never races the API's direct publish.
 *  - The follow-up run relays the recovered job's new outbox event.
 *  - Two workers running maintenance at the same moment publish each event once and recover each
 *    job once (FOR UPDATE SKIP LOCKED; unchanged).
 *  - Recovery stays inside each job's own organization.
 */
const env = require('../../src/config/env');
const { pool } = require('../../src/db');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const { createWorkerMaintenance } = require('../../src/workers/maintenance-scheduler');
const { captureLogs } = require('../observability/obs.helpers');
const h = require('../streaming/stream.helpers');

const LOCK_MIN = env.JOB_LOCK_TIMEOUT_MINUTES;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let A;
let B;
const schedulers = [];

async function insertDoc(org) {
  const { rows } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, 'f.pdf', 'f.pdf', 'application/pdf', 10, 'k', 'uploaded') RETURNING *`,
    [org.orgId, org.users.admin.id],
  );
  return rows[0];
}

/** A job; status 'processing' gets an expired lock (stale), others are fresh. */
async function insertJob(org, documentId, status) {
  const stale = status === 'processing';
  const { rows } = await pool.query(
    `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts, worker_id, locked_at, updated_at)
     VALUES ($1, $2, 'embedding', $3::varchar, 1, 3, CASE WHEN $4 THEN 'dead-worker' END,
       CASE WHEN $4 THEN now() - make_interval(mins => $5::int) END, now() - make_interval(mins => CASE WHEN $4 THEN $5::int ELSE 0 END))
     RETURNING *`,
    [org.orgId, documentId, status, stale, LOCK_MIN + 5],
  );
  return rows[0];
}

/** A pending outbox event for a job, created `ageSeconds` ago (as left by a failed direct publish). */
async function insertPendingEvent(org, jobRow, ageSeconds) {
  const payload = { event: 'document.process', jobId: jobRow.id, documentId: jobRow.document_id, organizationId: org.orgId, version: 1 };
  const { rows } = await pool.query(
    `INSERT INTO outbox_events (organization_id, aggregate_type, aggregate_id, event_type, payload, status, created_at)
     VALUES ($1, 'document', $2, 'document.process', $3, 'pending', now() - make_interval(secs => $4::int)) RETURNING *`,
    [org.orgId, jobRow.document_id, JSON.stringify(payload), ageSeconds],
  );
  return rows[0];
}

const eventsFor = async (jobId) => (await pool.query(
  "SELECT status, organization_id, payload FROM outbox_events WHERE payload->>'jobId' = $1 ORDER BY created_at", [jobId])).rows;
const jobRow = async (id) => (await pool.query('SELECT * FROM document_processing_jobs WHERE id = $1', [id])).rows[0];
const mainDepth = async () => (await rabbitmqService.getQueueDepths()).main;

async function purgeTestQueues() {
  for (const q of [env.RABBITMQ_QUEUE, env.RABBITMQ_RETRY_QUEUE, env.RABBITMQ_DLQ]) {
    if (!/test/i.test(q)) throw new Error(`Refusing to purge non-test queue "${q}"`);
    await rabbitmqService.channel.purgeQueue(q);
  }
}

function maintenance(opts = {}) {
  const s = createWorkerMaintenance({ intervalMs: 3600000, ...opts });
  schedulers.push(s);
  return s;
}

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('maint-a', ['admin']);
  B = await h.createOrgWithUsers('maint-b', ['admin']);
  await rabbitmqService.connect();
});

beforeEach(async () => {
  await pool.query('TRUNCATE documents, document_processing_jobs, document_chunks, outbox_events, audit_logs CASCADE');
  await purgeTestQueues();
});

afterEach(async () => {
  await Promise.all(schedulers.splice(0).map((s) => s.stop()));
});

afterAll(async () => {
  await purgeTestQueues().catch(() => {});
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

describe('startup run (R1) with the shared tick (R2)', () => {
  test('relays an old pending event and recovers a stale job in one run; a fresh event is left for the direct publish', async () => {
    const docA = await insertDoc(A);
    const queuedA = await insertJob(A, docA.id, 'queued');
    const oldEvent = await insertPendingEvent(A, queuedA, 120); // direct publish failed 2 min ago
    const docA2 = await insertDoc(A);
    const queuedA2 = await insertJob(A, docA2.id, 'queued');
    await insertPendingEvent(A, queuedA2, 5); // an upload whose direct publish may still be in flight
    const docB = await insertDoc(B);
    const staleB = await insertJob(B, docB.id, 'processing');

    const lines = await captureLogs(() => maintenance().runNow('startup'), 'info');

    expect((await eventsFor(queuedA.id)).map((e) => e.status)).toEqual(['published']);
    expect((await eventsFor(queuedA2.id)).map((e) => e.status)).toEqual(['pending']); // not raced
    expect(await jobRow(staleB.id)).toMatchObject({ status: 'retrying', worker_id: null, locked_at: null });
    const recovered = await eventsFor(staleB.id);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({ status: 'pending', organization_id: B.orgId }); // own tenant
    expect(recovered[0].payload).toMatchObject({ jobId: staleB.id, organizationId: B.orgId, recovered: true });
    await sleep(200);
    expect(await mainDepth()).toBe(1); // only the old event was published

    const summary = lines.map((l) => JSON.parse(l)).find((e) => e.message === 'worker.maintenance.run');
    expect(summary).toMatchObject({ reason: 'startup', relayed: 1, recovered: { requeued: 1, failed: 0, superseded: 0 } });
    expect(oldEvent.id).toBeDefined();
  });

  test('the follow-up run relays the recovered job\'s event without waiting for the next interval', async () => {
    const doc = await insertDoc(A);
    const stale = await insertJob(A, doc.id, 'processing');
    // relayMinAgeSeconds 0 / followUpDelayMs 300 stand in for the production 30 s / 35 s
    const s = maintenance({ relayMinAgeSeconds: 0, followUpDelayMs: 300 });
    await captureLogs(() => s.runNow('startup'));
    expect((await eventsFor(stale.id)).map((e) => e.status)).toEqual(['pending']); // created after the relay ran

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && (await eventsFor(stale.id))[0].status !== 'published') await sleep(100);
    expect((await eventsFor(stale.id)).map((e) => e.status)).toEqual(['published']);
    await sleep(200);
    expect(await mainDepth()).toBe(1);
  });

  test('a publish that failed just before a reconnect (too young for that run) is relayed by its follow-up', async () => {
    const doc = await insertDoc(A);
    const q = await insertJob(A, doc.id, 'queued');
    const ev = await insertPendingEvent(A, q, 0); // failed seconds before the broker came back
    // relayMinAgeSeconds 2 / followUpDelayMs 2500 stand in for the production 30 s / 35 s
    const s = maintenance({ relayMinAgeSeconds: 2, followUpDelayMs: 2500 });
    const lines = await captureLogs(async () => {
      await s.runNow('reconnect');
      expect((await eventsFor(q.id)).map((e) => e.status)).toEqual(['pending']); // too young
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && (await eventsFor(q.id))[0].status !== 'published') await sleep(100);
      while (Date.now() < deadline && s.isRunning()) await sleep(20);
    }, 'info');
    expect((await eventsFor(q.id)).map((e) => e.status)).toEqual(['published']);
    const runs = lines.map((l) => JSON.parse(l)).filter((e) => e.message === 'worker.maintenance.run');
    expect(runs.map((r) => [r.reason, r.relayed])).toEqual([['reconnect', 0], ['follow-up', 1]]);
    await sleep(200);
    expect(await mainDepth()).toBe(1);
    expect(ev.id).toBeDefined();
  });

  test('an idle run makes no changes: nothing published, nothing recovered', async () => {
    const doc = await insertDoc(A);
    const fresh = await insertJob(A, doc.id, 'queued');
    const lines = await captureLogs(() => maintenance().runNow('startup'), 'info');
    expect(await jobRow(fresh.id)).toMatchObject({ status: 'queued' });
    expect(await eventsFor(fresh.id)).toEqual([]);
    expect(await mainDepth()).toBe(0);
    const summary = lines.map((l) => JSON.parse(l)).find((e) => e.message === 'worker.maintenance.run');
    expect(summary).toMatchObject({ relayed: 0, recovered: { requeued: 0, failed: 0, superseded: 0 } });
  });
});

describe('several workers at once (no duplicate operations)', () => {
  test('concurrent maintenance runs publish each event once and recover each job once', async () => {
    const jobs = [];
    for (const org of [A, B, A, B]) {
      const d = await insertDoc(org);
      const q = await insertJob(org, d.id, 'queued');
      await insertPendingEvent(org, q, 120);
      jobs.push({ kind: 'event', job: q });
      const d2 = await insertDoc(org);
      jobs.push({ kind: 'stale', job: await insertJob(org, d2.id, 'processing'), org });
    }
    const workers = [maintenance(), maintenance(), maintenance()];
    await captureLogs(() => Promise.all(workers.map((w) => w.runNow('startup'))));

    for (const { kind, job, org } of jobs) {
      const events = await eventsFor(job.id);
      if (kind === 'event') {
        expect(events.map((e) => e.status)).toEqual(['published']);
      } else {
        expect(events).toHaveLength(1); // recovered exactly once
        expect(events[0].organization_id).toBe(org.orgId);
        expect((await jobRow(job.id)).status).toBe('retrying');
      }
    }
    await sleep(300);
    expect(await mainDepth()).toBe(4); // 4 old events, each published once
  });

  test('triggers while a run is in progress do not start a second concurrent run in the same process', async () => {
    const doc = await insertDoc(A);
    const q = await insertJob(A, doc.id, 'queued');
    await insertPendingEvent(A, q, 120);
    const s = maintenance();
    const lines = await captureLogs(async () => {
      const first = s.runNow('startup');
      const again = s.runNow('reconnect'); // coalesced into one rerun after the first pass
      expect(again).toBe(first);
      await first;
    }, 'info');
    const runs = lines.map((l) => JSON.parse(l)).filter((e) => e.message === 'worker.maintenance.run');
    expect(runs.map((r) => r.reason)).toEqual(['startup', 'reconnect']);
    expect(runs.map((r) => r.relayed)).toEqual([1, 0]); // the rerun found nothing left to publish
    expect((await eventsFor(q.id)).map((e) => e.status)).toEqual(['published']);
    await sleep(200);
    expect(await mainDepth()).toBe(1);
  });
});
