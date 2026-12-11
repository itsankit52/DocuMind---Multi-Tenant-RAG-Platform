/**
 * Audit DB-07: two concurrent reprocess requests for one document queue exactly one job.
 * The job insert is slowed down so both requests are inside the check at the same time.
 * Real API, PostgreSQL (documind_test), MinIO and Redis DB 15.
 */
const supertest = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const minioService = require('../../src/storage/minio.service');
const jobRepo = require('../../src/repositories/job.repository');
const { getRedisClient } = require('../../src/middleware/rate-limiter');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

let org;
const as = (r) => r.set('Authorization', `Bearer ${org.users.member.token}`).set('X-Organization-Id', org.orgId);
const clearLimits = async () => {
  const redis = getRedisClient();
  if (!redis.isOpen) await redis.connect();
  const keys = await redis.keys('ratelimit:*');
  if (keys.length) await redis.del(keys);
};

beforeAll(async () => {
  await minioService.ensureBucketExists();
  await h.truncateAll();
  await clearLimits();
  org = await h.createOrgWithUsers('db07', ['member']);
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await clearLimits();
  await h.truncateAll();
  await require('../../src/queue/rabbitmq.service').close().catch(() => {});
  await pool.end();
});

test('two concurrent reprocess requests: one queued, one 409', async () => {
  const up = await as(supertest(app).post('/api/documents')).attach('file', await createTestPdf(['db07']), 'db07.pdf');
  expect(up.status).toBe(201);
  const id = up.body.data.document.id;
  // Settle the upload's own job so the document can be reprocessed
  await pool.query("UPDATE document_processing_jobs SET status = 'failed', finished_at = now() WHERE document_id = $1", [id]);
  await pool.query("UPDATE documents SET status = 'failed' WHERE id = $1", [id]);

  const original = jobRepo.createJob;
  jest.spyOn(jobRepo, 'createJob').mockImplementation(async (...args) => {
    await new Promise(r => setTimeout(r, 400));
    return original(...args);
  });
  const [a, b] = await Promise.all([
    as(supertest(app).post(`/api/documents/${id}/reprocess`)),
    as(supertest(app).post(`/api/documents/${id}/reprocess`)),
  ]);
  const statuses = [a.status, b.status].sort((x, y) => x - y);
  expect(statuses[0]).toBeGreaterThanOrEqual(200);
  expect(statuses[0]).toBeLessThan(300);
  expect(statuses[1]).toBe(409);
  const { rows } = await pool.query(
    "SELECT count(*)::int AS n FROM document_processing_jobs WHERE document_id = $1 AND status IN ('pending', 'queued', 'retrying', 'processing')", [id]);
  expect(rows[0].n).toBe(1);
});
