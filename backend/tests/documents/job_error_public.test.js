/**
 * Audit SEC-11: users see a fixed, safe job error; the raw text stays in the database.
 * Unit cases plus the real GET /api/documents/:id/processing (documind_test, MinIO, Redis DB 15).
 */
const supertest = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const minioService = require('../../src/storage/minio.service');
const { getRedisClient } = require('../../src/middleware/rate-limiter');
const { publicJobError, GENERIC } = require('../../src/documents/job-error');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

describe('publicJobError', () => {
  test.each([
    [null, null],
    ['', null],
    ['Unsupported document: PDF has 900 pages; the limit is 500.', 'PDF has 900 pages; the limit is 500.'],
    ['Unsupported document: PDF text extraction took longer than 60s.', 'The PDF took too long to read.'],
    ['Unsupported document: DOCX archive rejected (inflated size 157286400 exceeds cap).', 'The DOCX file could not be opened safely. It may be damaged or too large when unpacked.'],
    ["Unsupported document extension '.xyz' for text extraction.", 'This file type is not supported.'],
    ['Unsupported document: Invalid PDF structure at /tmp/x', 'This file could not be read. It may be damaged, encrypted or in an unsupported format.'],
    ['Document contains no extractable text.', 'The document contains no extractable text.'],
    ['No valid chunks generated from extracted text.', 'The document contains no extractable text.'],
    ['Extracted text exceeded maximum allowed limit of 20MB.', 'The document contains too much text to process.'],
    ['Document exceeded maximum chunk limit of 5000 chunks.', 'The document contains too much text to process.'],
    ['Abandoned job superseded by a newer processing job for this document.', 'Replaced by a newer processing run.'],
    ['Processing abandoned: worker lost after 3 attempt(s).', 'Processing was interrupted. Try reprocessing the document.'],
    ['Qdrant upsert failed: 403 Forbidden https://cluster.internal:6333 api-key=abc', GENERIC],
    ['Failed to retrieve file from MinIO: getaddrinfo ENOTFOUND b2.internal', GENERIC],
    ['Workers AI 401: Authentication error (account 0123abcd)', GENERIC],
  ])('%j → %j', (raw, expected) => {
    expect(publicJobError(raw)).toBe(expected);
  });
});

describe('GET /api/documents/:id/processing', () => {
  let org;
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
    org = await h.createOrgWithUsers('sec11', ['member']);
  });
  afterAll(async () => {
    await clearLimits();
    await h.truncateAll();
    await require('../../src/queue/rabbitmq.service').close().catch(() => {});
    await pool.end();
  });

  test('returns the safe message, never the raw provider text', async () => {
    const as = (r) => r.set('Authorization', `Bearer ${org.users.member.token}`).set('X-Organization-Id', org.orgId);
    const up = await as(supertest(app).post('/api/documents')).attach('file', await createTestPdf(['sec11']), 'sec11.pdf');
    expect(up.status).toBe(201);
    const id = up.body.data.document.id;
    const raw = 'Qdrant upsert failed: 403 Forbidden https://cluster.internal:6333 api-key=abc';
    await pool.query("UPDATE document_processing_jobs SET status = 'failed', error_log = $2 WHERE document_id = $1", [id, raw]);

    const res = await as(supertest(app).get(`/api/documents/${id}/processing`));
    expect(res.status).toBe(200);
    expect(res.body.data.job.errorLog).toBe(GENERIC);
    expect(res.text).not.toContain('cluster.internal');
    expect(res.text).not.toContain('api-key');
    // the raw text is kept for operators
    const { rows } = await pool.query('SELECT error_log FROM document_processing_jobs WHERE document_id = $1', [id]);
    expect(rows[0].error_log).toBe(raw);
  });
});
