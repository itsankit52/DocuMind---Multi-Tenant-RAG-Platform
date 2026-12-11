/**
 * Audit DOC-08 / DOC-10: UTF-8 file names are stored correctly; a name without an extension and
 * names over 255 characters are a 400 and nothing is stored. Real API, PostgreSQL, MinIO, Redis.
 */
const supertest = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const minioService = require('../../src/storage/minio.service');
const { getRedisClient } = require('../../src/middleware/rate-limiter');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

let org;
let pdf;
const as = (r) => r.set('Authorization', `Bearer ${org.users.member.token}`).set('X-Organization-Id', org.orgId);
const clearLimits = async () => {
  const redis = getRedisClient();
  if (!redis.isOpen) await redis.connect();
  const keys = await redis.keys('ratelimit:*');
  if (keys.length) await redis.del(keys);
};
const docCount = async () => (await pool.query('SELECT count(*)::int AS n FROM documents WHERE organization_id = $1', [org.orgId])).rows[0].n;

beforeAll(async () => {
  await minioService.ensureBucketExists();
  await h.truncateAll();
  org = await h.createOrgWithUsers('doc0810', ['member']);
  pdf = await createTestPdf(['file names']);
});
beforeEach(clearLimits);
afterAll(async () => {
  await clearLimits();
  await h.truncateAll();
  await require('../../src/queue/rabbitmq.service').close().catch(() => {});
  await pool.end();
});

test('a UTF-8 file name is stored as sent', async () => {
  const res = await as(supertest(app).post('/api/documents')).attach('file', pdf, 'résumé – 履歴書.pdf');
  expect(res.status).toBe(201);
  const { rows: [d] } = await pool.query('SELECT original_name, mime_type FROM documents WHERE id = $1', [res.body.data.document.id]);
  expect(d.original_name).toBe('résumé – 履歴書.pdf');
  expect(d.mime_type).toBe('application/pdf');
});

test('a file named "pdf" (no extension) is refused, nothing stored', async () => {
  const before = await docCount();
  const res = await as(supertest(app).post('/api/documents')).attach('file', pdf, 'pdf');
  expect(res.status).toBe(400);
  expect(res.body.message).toBe('The file name has no extension. Allowed extensions: .pdf, .docx.');
  expect(await docCount()).toBe(before);
});

test('a 256-character name is a 400 before anything is uploaded', async () => {
  const before = await docCount();
  const upload = jest.spyOn(minioService, 'uploadObject');
  const res = await as(supertest(app).post('/api/documents')).attach('file', pdf, `${'a'.repeat(252)}.pdf`);
  expect(res.status).toBe(400);
  expect(res.body.message).toBe('The file name is too long (at most 255 characters).');
  expect(upload).not.toHaveBeenCalled();
  upload.mockRestore();
  expect(await docCount()).toBe(before);
  // 255 exactly is fine
  expect((await as(supertest(app).post('/api/documents')).attach('file', pdf, `${'b'.repeat(251)}.pdf`)).status).toBe(201);
});

test('renaming to an over-long name is a 400 and the name is unchanged', async () => {
  const up = await as(supertest(app).post('/api/documents')).attach('file', pdf, 'short.pdf');
  const id = up.body.data.document.id;
  await pool.query("UPDATE documents SET status = 'ready' WHERE id = $1", [id]);
  await pool.query("UPDATE document_processing_jobs SET status = 'completed' WHERE document_id = $1", [id]);
  const res = await as(supertest(app).patch(`/api/documents/${id}`)).send({ filename: 'c'.repeat(300) });
  expect(res.status).toBe(400);
  expect(res.body.message).toBe('The file name is too long (at most 255 characters).');
  const { rows: [d] } = await pool.query('SELECT filename FROM documents WHERE id = $1', [id]);
  expect(d.filename).toBe('short.pdf');
});
