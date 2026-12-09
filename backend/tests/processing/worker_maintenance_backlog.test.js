/**
 * Phase 4.4 review fixes, against the real test database and broker (documind_test + isolated
 * test queues).
 *  - R-1: a backlog larger than one batch is drained in the same run (relay and sweep); past the
 *    per-run batch cap, one follow-up run continues instead of waiting a whole interval.
 *  - R-2: a broker that stops confirming publishes cannot hold the relay transaction or the shared
 *    maintenance run: the publish times out, the event stays pending, the sweep still runs, and a
 *    later relay publishes it.
 */
const env = require('../../src/config/env');
const { pool } = require('../../src/db');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const { relayPendingOutbox, PUBLISH_TIMEOUT_MS } = require('../../src/queue/outbox.relay');
const { createWorkerMaintenance } = require('../../src/workers/maintenance-scheduler');
const { captureLogs } = require('../observability/obs.helpers');
const h = require('../streaming/stream.helpers');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let A;
let docId;
const schedulers = [];

/** `n` pending outbox events created 2 minutes ago (as left by failed direct publishes). */
async function insertOldEvents(n) {
  await pool.query(
    `INSERT INTO outbox_events (organization_id, aggregate_type, aggregate_id, event_type, payload, status, created_at)
     SELECT $1, 'document', $2, 'document.process',
            jsonb_build_object('event', 'document.process', 'jobId', gen_random_uuid(), 'documentId', $2::uuid,
                               'organizationId', $1::uuid, 'version', 1, 'n', g),
            'pending', now() - interval '2 minutes' - make_interval(secs => $3::int - g)
     FROM generate_series(1, $3::int) g`,
    [A.orgId, docId, n],
  );
}

async function insertStaleJobs(n) {
  const ids = [];
  for (let i = 0; i < n; i++) {
    const { rows: [d] } = await pool.query(
      `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
       VALUES ($1, $2, 'f.pdf', 'f.pdf', 'application/pdf', 10, 'k', 'processing') RETURNING id`, [A.orgId, A.users.admin.id]);
    const { rows: [j] } = await pool.query(
      `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts, worker_id, locked_at, updated_at)
       VALUES ($1, $2, 'embedding', 'processing', 1, 3, 'dead-worker', now() - make_interval(mins => $3::int), now() - make_interval(mins => $3::int))
       RETURNING id`, [A.orgId, d.id, env.JOB_LOCK_TIMEOUT_MINUTES + 5]);
    ids.push(j.id);
  }
  return ids;
}

const outboxCounts = async () => {
  const { rows } = await pool.query("SELECT status, count(*)::int AS n FROM outbox_events WHERE payload->>'recovered' IS NULL GROUP BY status");
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
};
const mainDepth = async () => (await rabbitmqService.getQueueDepths()).main;
const summaries = (lines) => lines.map((l) => JSON.parse(l)).filter((e) => e.message === 'worker.maintenance.run');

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

/** Make the broker "stall": publishes never get a confirm. Returns restore(). */
function stallBroker({ afterCalls = 0 } = {}) {
  const real = rabbitmqService.publish.bind(rabbitmqService);
  let calls = 0;
  const spy = jest.spyOn(rabbitmqService, 'publish').mockImplementation((payload) => {
    calls += 1;
    return calls <= afterCalls ? real(payload) : new Promise(() => {});
  });
  return () => spy.mockRestore();
}

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('maint-backlog', ['admin']);
  const { rows: [d] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, 'f.pdf', 'f.pdf', 'application/pdf', 10, 'k', 'uploaded') RETURNING id`, [A.orgId, A.users.admin.id]);
  docId = d.id;
  await rabbitmqService.connect();
});

beforeEach(async () => {
  await pool.query('TRUNCATE outbox_events, audit_logs');
  await pool.query('DELETE FROM document_processing_jobs');
  await purgeTestQueues();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(schedulers.splice(0).map((s) => s.stop()));
});

afterAll(async () => {
  await purgeTestQueues().catch(() => {});
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

describe('R-1 — backlogs are drained, not spread over intervals', () => {
  test('120 pending events (more than two batches of 50) are all relayed by one startup run', async () => {
    await insertOldEvents(120);
    const lines = await captureLogs(() => maintenance().runNow('startup'), 'info');
    expect(await outboxCounts()).toEqual({ published: 120 });
    await sleep(300);
    expect(await mainDepth()).toBe(120); // each event published exactly once
    expect(summaries(lines)[0]).toMatchObject({ reason: 'startup', relayed: 120, backlogRemaining: false });
  });

  test('past the per-run batch cap the rest is relayed by the follow-up run, not the next interval', async () => {
    await insertOldEvents(12);
    const s = maintenance({ relayBatchSize: 5, maxBatchesPerRun: 2, followUpDelayMs: 300 });
    const lines = await captureLogs(async () => {
      await s.runNow('startup');
      expect(await outboxCounts()).toEqual({ published: 10, pending: 2 });
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline && (await outboxCounts()).pending) await sleep(100);
      while (Date.now() < deadline && s.isRunning()) await sleep(20); // let the follow-up run log
    }, 'info');
    expect(await outboxCounts()).toEqual({ published: 12 });
    expect(summaries(lines).map((r) => [r.reason, r.relayed, r.backlogRemaining]))
      .toEqual([['startup', 10, true], ['follow-up', 2, false]]);
    await sleep(300);
    expect(await mainDepth()).toBe(12);
  });

  test('more stale jobs than one sweep batch are all recovered in one run', async () => {
    const ids = await insertStaleJobs(7);
    const lines = await captureLogs(() => maintenance({ sweepBatchSize: 3 }).runNow('startup'), 'info');
    const { rows } = await pool.query('SELECT status, count(*)::int AS n FROM document_processing_jobs WHERE id = ANY($1) GROUP BY status', [ids]);
    expect(rows).toEqual([{ status: 'retrying', n: 7 }]);
    const { rows: [ev] } = await pool.query("SELECT count(*)::int AS n FROM outbox_events WHERE payload->>'recovered' = 'true'");
    expect(ev.n).toBe(7); // one recovery event per job, none duplicated
    expect(summaries(lines)[0].recovered).toEqual({ requeued: 7, failed: 0, superseded: 0 });
  });
});

describe('R-2 — a stalled broker cannot hold the relay or the shared run', () => {
  test('the production publish timeout is 15 s', () => {
    expect(PUBLISH_TIMEOUT_MS).toBe(15000);
  });

  test('an unconfirmed publish times out: earlier events stay published, the rest pending, the transaction is closed', async () => {
    await insertOldEvents(3);
    const restore = stallBroker({ afterCalls: 1 }); // first publish confirmed, second never
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const started = Date.now();
    const count = await relayPendingOutbox({ minAgeSeconds: 30, publishTimeoutMs: 300 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(count).toBe(1);
    expect(warn.mock.calls.some(([m]) => /publish failed .*did not confirm the publish within 300 ms/.test(m))).toBe(true);
    expect(await outboxCounts()).toEqual({ published: 1, pending: 2 });
    const { rows: [tx] } = await pool.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'");
    expect(tx.n).toBe(0); // the relay committed and released its connection

    restore();
    expect(await relayPendingOutbox({ minAgeSeconds: 30 })).toBe(2); // broker back: the rest goes out
    expect(await outboxCounts()).toEqual({ published: 3 });
  });

  test('with the broker stalled, the shared run still finishes and the sweep still recovers jobs', async () => {
    await insertOldEvents(2);
    const [jobId] = await insertStaleJobs(1);
    stallBroker();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const started = Date.now();
    const lines = await captureLogs(() => maintenance({ publishTimeoutMs: 300 }).runNow('startup'), 'info');
    expect(Date.now() - started).toBeLessThan(10000);
    expect(summaries(lines)[0]).toMatchObject({ relayed: 0, recovered: { requeued: 1, failed: 0, superseded: 0 } });
    expect((await pool.query('SELECT status FROM document_processing_jobs WHERE id = $1', [jobId])).rows[0].status).toBe('retrying');
    expect(await outboxCounts()).toEqual({ pending: 2 }); // kept for a later run, not lost
  });
});
