/**
 * Phase 5.3 — document lifecycle:
 *   - retryable cleanup after deletion (migration 020, src/documents/document-cleanup.js)
 *   - duplicate detection on upload (same checksum in the same organization; non-blocking)
 *   - processing history in GET /api/documents/:id/processing
 * Real API, PostgreSQL (documind_test), MinIO and Redis DB 15. Qdrant calls are stubbed where a
 * failure has to be forced.
 */
const supertest = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const minioService = require('../../src/storage/minio.service');
const qdrantService = require('../../src/vector/qdrant.service');
const cleanup = require('../../src/documents/document-cleanup');
const { getRedisClient } = require('../../src/middleware/rate-limiter');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

let orgA;
let orgB;
const api = (token, orgId) => {
  const t = supertest(app);
  const wrap = (m) => (url) => t[m](url).set('Authorization', `Bearer ${token}`).set('X-Organization-Id', orgId);
  return { get: wrap('get'), post: wrap('post'), delete: wrap('delete') };
};
const asMember = (o) => api(o.users.member.token, o.orgId);
const upload = async (o, pdf, name) => {
  const res = await asMember(o).post('/api/documents').attach('file', pdf, name);
  expect(res.status).toBe(201);
  return res.body.data.document;
};
const row = async (id) => (await pool.query(
  'SELECT deleted_at, cleanup_completed_at, cleanup_attempts FROM documents WHERE id = $1', [id])).rows[0];
const objectExists = (key) => minioService.client.statObject(minioService.defaultBucket, key).then(() => true, () => false);

async function clearLimits() {
  const redis = getRedisClient();
  if (!redis.isOpen) await redis.connect();
  const keys = [];
  for await (const k of redis.scanIterator({ MATCH: 'ratelimit:*', COUNT: 100 })) keys.push(...[].concat(k));
  if (keys.length) await redis.del(keys);
}

beforeAll(async () => {
  await minioService.ensureBucketExists();
  await h.truncateAll();
  orgA = await h.createOrgWithUsers('p53a', ['admin', 'member']);
  orgB = await h.createOrgWithUsers('p53b', ['admin', 'member']);
});
beforeEach(clearLimits);
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await clearLimits();
  await h.truncateAll();
  await pool.end();
});

describe('deletion cleanup', () => {
  test('a normal delete removes the stored file and records the cleanup as complete', async () => {
    const doc = await upload(orgA, await createTestPdf(['clean delete']), 'clean.pdf');
    expect(await objectExists(doc.storage_key)).toBe(true);
    expect((await asMember(orgA).delete(`/api/documents/${doc.id}`)).status).toBe(200);
    expect(await objectExists(doc.storage_key)).toBe(false);
    const r = await row(doc.id);
    expect(r.cleanup_completed_at).not.toBeNull();
    expect(r.cleanup_attempts).toBe(0);
  });

  test('a failed cleanup does not fail the delete; it is recorded and retried by the worker sweep', async () => {
    const doc = await upload(orgA, await createTestPdf(['retry delete']), 'retry.pdf');
    jest.spyOn(qdrantService, 'deleteByDocument').mockRejectedValueOnce(new Error('qdrant down'));
    expect((await asMember(orgA).delete(`/api/documents/${doc.id}`)).status).toBe(200);
    let r = await row(doc.id);
    expect(r.deleted_at).not.toBeNull();
    expect(r.cleanup_completed_at).toBeNull();
    expect(r.cleanup_attempts).toBe(1);

    // Too recent for the sweep (leaves the API's own attempt alone)
    expect((await cleanup.sweepDeletedDocuments()).candidates).toBe(0);

    await pool.query("UPDATE documents SET deleted_at = now() - interval '1 hour' WHERE id = $1", [doc.id]);
    const summary = await cleanup.sweepDeletedDocuments();
    expect(summary).toMatchObject({ cleaned: 1, failed: 0 });
    r = await row(doc.id);
    expect(r.cleanup_completed_at).not.toBeNull();
    expect(await objectExists(doc.storage_key)).toBe(false);
  });

  test('the sweep gives up after the attempt limit and never touches live documents', async () => {
    const live = await upload(orgB, await createTestPdf(['live doc']), 'live.pdf');
    const stuck = await upload(orgB, await createTestPdf(['stuck doc']), 'stuck.pdf');
    jest.spyOn(qdrantService, 'deleteByDocument').mockRejectedValueOnce(new Error('qdrant down'));
    await asMember(orgB).delete(`/api/documents/${stuck.id}`);
    await pool.query(
      "UPDATE documents SET deleted_at = now() - interval '1 hour', cleanup_attempts = $2 WHERE id = $1",
      [stuck.id, cleanup.MAX_ATTEMPTS]);
    expect((await cleanup.sweepDeletedDocuments()).candidates).toBe(0);
    expect((await row(stuck.id)).cleanup_completed_at).toBeNull();
    expect(await objectExists(live.storage_key)).toBe(true);
    expect((await row(live.id)).deleted_at).toBeNull();
  });

  test('discovery returns ids only and is not executable by the application roles', async () => {
    const { rows: [f] } = await pool.query(
      `SELECT pg_get_function_result(oid) AS result, prosecdef, pg_get_userbyid(proowner) AS owner FROM pg_proc
        WHERE oid = 'public.worker_document_cleanup_candidates(integer, integer, integer)'::regprocedure`);
    expect(f).toEqual({ result: 'TABLE(document_id uuid, organization_id uuid)', prosecdef: true, owner: 'documind_worker_router' });
    const { rows } = await pool.query(
      `SELECT r, has_function_privilege(r, 'public.worker_document_cleanup_candidates(integer, integer, integer)', 'EXECUTE') AS x
         FROM unnest(ARRAY['documind_worker', 'documind_app', 'documind_api', 'documind_runtime']) AS r ORDER BY r`);
    expect(Object.fromEntries(rows.map(x => [x.r, x.x]))).toEqual({
      documind_api: false, documind_app: false, documind_runtime: false, documind_worker: true,
    });
  });
});

describe('duplicate detection', () => {
  test('re-uploading the same content reports the earlier document but still uploads', async () => {
    const pdf = await createTestPdf(['duplicate content']);
    const first = await upload(orgA, pdf, 'original.pdf');
    expect(first.duplicateOf).toBeNull();
    const second = await upload(orgA, pdf, 'copy.pdf');
    expect(second.id).not.toBe(first.id);
    expect(second.duplicateOf).toMatchObject({ id: first.id, filename: 'original.pdf' });
    const { rows } = await pool.query(
      "SELECT metadata FROM audit_logs WHERE action = 'DOCUMENT_UPLOAD' AND resource_id = $1", [second.id]);
    expect(rows[0].metadata.duplicateOf).toBe(first.id);
  });

  test('another organization\'s identical file is never reported; deleted documents are ignored', async () => {
    const pdf = await createTestPdf(['cross tenant duplicate']);
    const inA = await upload(orgA, pdf, 'a.pdf');
    expect((await upload(orgB, pdf, 'b.pdf')).duplicateOf).toBeNull();
    await asMember(orgA).delete(`/api/documents/${inA.id}`);
    expect((await upload(orgA, pdf, 'again.pdf')).duplicateOf).toBeNull();
  });
});

describe('processing history', () => {
  test('lists every processing run, newest first, without error text', async () => {
    const doc = await upload(orgA, await createTestPdf(['history']), 'history.pdf');
    await pool.query(
      "UPDATE document_processing_jobs SET status = 'failed', error_log = 'secret detail', started_at = now() - interval '5 seconds', finished_at = now(), created_at = now() - interval '1 minute' WHERE document_id = $1",
      [doc.id]);
    await pool.query("UPDATE documents SET status = 'failed' WHERE id = $1", [doc.id]);
    expect((await asMember(orgA).post(`/api/documents/${doc.id}/reprocess`)).status).toBeLessThan(300);

    const res = await asMember(orgA).get(`/api/documents/${doc.id}/processing`);
    expect(res.status).toBe(200);
    const { history } = res.body.data;
    expect(history).toHaveLength(2);
    expect(history[1]).toMatchObject({ status: 'failed' });
    expect(history[1].durationMs).toBeGreaterThanOrEqual(4000);
    expect(new Date(history[0].queuedAt) > new Date(history[1].queuedAt)).toBe(true);
    expect(JSON.stringify(history)).not.toContain('secret detail');

    expect((await asMember(orgB).get(`/api/documents/${doc.id}/processing`)).status).toBe(404);
  });
});
