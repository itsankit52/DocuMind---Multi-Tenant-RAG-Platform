/**
 * Audit WRK-04: unsupported payload versions are dead-lettered; the request id travels from the
 * upload to the worker's log context; Qdrant payload indexes are retried after a failure.
 * Real API, PostgreSQL (documind_test), MinIO, Redis DB 15 and Qdrant.
 */
const crypto = require('crypto');
const supertest = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const minioService = require('../../src/storage/minio.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const qdrantService = require('../../src/vector/qdrant.service');
const logger = require('../../src/observability/logger');
const DocumentProcessor = require('../../src/workers/processor');
const { getRedisClient } = require('../../src/middleware/rate-limiter');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

let org;
const settle = () => {
  const log = [];
  return { log, controls: { ack: () => log.push('ack'), nack: () => log.push('nack'), retry: () => log.push('retry') } };
};

beforeAll(async () => {
  await minioService.ensureBucketExists();
  await h.truncateAll();
  const redis = getRedisClient();
  if (!redis.isOpen) await redis.connect();
  const keys = await redis.keys('ratelimit:*');
  if (keys.length) await redis.del(keys);
  org = await h.createOrgWithUsers('wrk04', ['member']);
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

test('a payload with an unsupported version is dead-lettered, nothing claimed', async () => {
  const dlq = jest.spyOn(rabbitmqService, 'publishDeadLetter').mockResolvedValue(true);
  const { log, controls } = settle();
  await new DocumentProcessor().processJob(
    { event: 'document.process', jobId: crypto.randomUUID(), documentId: crypto.randomUUID(), organizationId: org.orgId, version: 2 }, controls);
  expect(log).toEqual(['ack']);
  expect(dlq).toHaveBeenCalledWith(expect.objectContaining({ version: 2 }), 'Unsupported job payload version');
});

test('the upload request id is in the job payload and in the worker log context', async () => {
  const res = await supertest(app).post('/api/documents')
    .set('Authorization', `Bearer ${org.users.member.token}`).set('X-Organization-Id', org.orgId)
    .set('X-Request-Id', 'wrk04-req-1')
    .attach('file', await createTestPdf(['correlation']), 'corr.pdf');
  expect(res.status).toBe(201);
  const { rows: [ev] } = await pool.query(
    'SELECT payload FROM outbox_events WHERE aggregate_id = $1 ORDER BY created_at DESC LIMIT 1', [res.body.data.document.id]);
  expect(ev.payload).toMatchObject({ version: 1, requestId: 'wrk04-req-1' });

  const ctx = jest.spyOn(logger, 'runWithContext');
  jest.spyOn(rabbitmqService, 'publishDeadLetter').mockResolvedValue(true);
  const { controls } = settle();
  await new DocumentProcessor().processJob({ ...ev.payload, organizationId: crypto.randomUUID() }, controls); // not found: stops early
  expect(ctx.mock.calls[0][0]).toMatchObject({ jobId: ev.payload.jobId, requestId: 'wrk04-req-1' });

  ctx.mockClear();
  await new DocumentProcessor().processJob({ ...ev.payload, requestId: 'bad id <script>', organizationId: crypto.randomUUID() }, controls);
  expect(ctx.mock.calls[0][0]).not.toHaveProperty('requestId'); // unsafe values are dropped
});

test('payload indexes: a failure is not cached, the next verification creates them', async () => {
  const name = `wrk04_test_${crypto.randomBytes(4).toString('hex')}`;
  const real = qdrantService._request; // instance property (wrapped by the metrics instrumentation)
  let failed = false;
  jest.spyOn(qdrantService, '_request').mockImplementation(function (path, options) {
    if (!failed && path.startsWith(`/collections/${name}/index`)) { failed = true; return Promise.reject(new Error('Qdrant 503 Service Unavailable')); }
    return real.call(this, path, options);
  });
  try {
    await expect(qdrantService.ensureCollection(name, 8, 'Cosine', { embeddingVersion: 'v-test' })).rejects.toThrow('503');
    await expect(qdrantService.ensureCollection(name, 8, 'Cosine', { embeddingVersion: 'v-test' })).resolves.toBe(true);
    const info = await qdrantService.getCollectionInfo(name);
    expect(Object.keys(info.payload_schema || {}).sort()).toEqual(['document_id', 'embedding_version', 'organization_id']);
  } finally {
    jest.restoreAllMocks();
    await real.call(qdrantService, `/collections/${name}`, { method: 'DELETE' }).catch(() => {});
  }
});
