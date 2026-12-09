/**
 * Phase 4.6 — the API's direct publish (upload / reprocess) waits at most PUBLISH_TIMEOUT_MS for
 * the broker confirm. With a stalled broker the request still completes, the outbox event stays
 * 'pending', and the outbox relay publishes it later (no job lost, no hung request).
 * Real API, PostgreSQL (documind_test) and test queues; the stall is simulated with a spy.
 */
const env = require('../../src/config/env');
const { pool } = require('../../src/db');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const minioService = require('../../src/storage/minio.service');
const { relayPendingOutbox } = require('../../src/queue/outbox.relay');
const { withPublishTimeout, PUBLISH_TIMEOUT_MS } = require('../../src/queue/publish-timeout');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

jest.setTimeout(90000);
let org;

async function purgeTestQueues() {
  for (const q of [env.RABBITMQ_QUEUE, env.RABBITMQ_RETRY_QUEUE, env.RABBITMQ_DLQ]) {
    if (!/test/i.test(q)) throw new Error(`Refusing to purge non-test queue "${q}"`);
    await rabbitmqService.channel.purgeQueue(q);
  }
}

beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('publish-timeout', ['admin']);
  // A fresh MinIO (CI) has no bucket until a suite creates it; don't depend on suite order.
  await minioService.ensureBucketExists();
  await rabbitmqService.connect();
  await purgeTestQueues();
});

afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
  await purgeTestQueues().catch(() => {});
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

describe('withPublishTimeout (unit)', () => {
  test('default limit is 15 s; resolves with the publish result when confirmed in time', async () => {
    expect(PUBLISH_TIMEOUT_MS).toBe(15000);
    await expect(withPublishTimeout(Promise.resolve(true), 1000)).resolves.toBe(true);
  });

  test('rejects with PUBLISH_TIMEOUT when no confirm arrives; a late rejection is not unhandled', async () => {
    let lateReject;
    const pending = new Promise((_, reject) => { lateReject = reject; });
    await expect(withPublishTimeout(pending, 50)).rejects.toMatchObject({ code: 'PUBLISH_TIMEOUT' });
    lateReject(new Error('channel closed later')); // must not surface as an unhandled rejection
    await h.sleep(20);
  });

  test('a publish error before the limit is passed through unchanged', async () => {
    await expect(withPublishTimeout(Promise.reject(new Error('boom')), 1000)).rejects.toThrow('boom');
  });
});

describe('upload with a stalled broker (integration)', () => {
  test('the upload completes after the confirm limit; the event stays pending and the relay publishes it', async () => {
    jest.spyOn(rabbitmqService, 'publish').mockImplementation(() => new Promise(() => {})); // never confirms
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const started = Date.now();
    const res = await h.requestWithAuth(org.users.admin.token, org.orgId)
      .post('/api/documents').attach('file', await createTestPdf(['Stalled broker test.']), 'stall.pdf');
    const elapsed = Date.now() - started;

    expect(res.status).toBe(201);
    expect(elapsed).toBeGreaterThanOrEqual(PUBLISH_TIMEOUT_MS - 500);
    expect(elapsed).toBeLessThan(PUBLISH_TIMEOUT_MS + 10000);
    expect(warn.mock.calls.some(([m]) => /Direct RabbitMQ publish failed/.test(m))).toBe(true);

    const jobId = res.body.data.document.job.id;
    const events = async () => (await pool.query("SELECT status FROM outbox_events WHERE payload->>'jobId' = $1", [jobId])).rows;
    expect(await events()).toEqual([{ status: 'pending' }]);
    expect((await pool.query('SELECT status FROM document_processing_jobs WHERE id = $1', [jobId])).rows[0].status).toBe('queued');

    jest.restoreAllMocks(); // broker healthy again
    await pool.query("UPDATE outbox_events SET created_at = now() - interval '1 minute' WHERE payload->>'jobId' = $1", [jobId]);
    expect(await relayPendingOutbox({ minAgeSeconds: 30 })).toBeGreaterThanOrEqual(1);
    expect(await events()).toEqual([{ status: 'published' }]);
  });
});
