/**
 * Phase 5.1 — GET /api/documents server-side search, status/type filters and sort.
 * Backward compatible: page/limit alone behave as before; unknown parameters are ignored.
 * Real API, PostgreSQL (documind_test) and Redis DB 15. Rows are inserted directly (no files needed).
 */
const supertest = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const { getRedisClient } = require('../../src/middleware/rate-limiter');
const h = require('../streaming/stream.helpers');

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
let A;
let B;
const list = (org, qs = '') => supertest(app).get(`/api/documents${qs}`)
  .set('Authorization', `Bearer ${org.users.admin.token}`).set('X-Organization-Id', org.orgId);
const names = (res) => res.body.data.documents.map(d => d.original_name);

async function clearLimits() {
  const redis = getRedisClient();
  if (!redis.isOpen) await redis.connect();
  const keys = [];
  for await (const k of redis.scanIterator({ MATCH: 'ratelimit:*', COUNT: 100 })) keys.push(...[].concat(k));
  if (keys.length) await redis.del(keys);
}

async function insert(org, name, { status = 'ready', mime = 'application/pdf', size = 100, ageMinutes = 0, deleted = false } = {}) {
  await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status, created_at, deleted_at)
     VALUES ($1, $2, $3, $3, $4, $5, $6, $7, now() - make_interval(mins => $8), CASE WHEN $9 THEN now() END)`,
    [org.orgId, org.users.admin.id, name, mime, size, `organizations/${org.orgId}/documents/${name}`, status, ageMinutes, deleted]);
}

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('p51a', ['admin']);
  B = await h.createOrgWithUsers('p51b', ['admin']);
  await insert(A, 'Leave policy.pdf', { size: 300, ageMinutes: 30 });
  await insert(A, 'handbook.docx', { mime: DOCX, size: 900, ageMinutes: 20 });
  await insert(A, 'broken.pdf', { status: 'failed', size: 50, ageMinutes: 10 });
  await insert(A, 'queued 100%_done.pdf', { status: 'uploaded', size: 10, ageMinutes: 5 });
  await insert(A, 'old policy.pdf', { deleted: true });
  await insert(B, 'policy of B.pdf');
});
beforeEach(clearLimits);
afterAll(async () => {
  await clearLimits();
  await h.truncateAll();
  await pool.end();
});

test('without filters: newest first, deleted and foreign documents excluded (unchanged)', async () => {
  const res = await list(A, '?page=1&limit=50');
  expect(res.status).toBe(200);
  expect(names(res)).toEqual(['queued 100%_done.pdf', 'broken.pdf', 'handbook.docx', 'Leave policy.pdf']);
  expect(res.body.data.pagination.totalCount).toBe(4);
});

test('search is case-insensitive, matches part of the name and treats % and _ literally', async () => {
  expect(names(await list(A, '?search=POLICY'))).toEqual(['Leave policy.pdf']);
  expect(names(await list(A, `?search=${encodeURIComponent('100%_')}`))).toEqual(['queued 100%_done.pdf']);
  expect(names(await list(A, `?search=${encodeURIComponent('%')}`))).toEqual(['queued 100%_done.pdf']);
  const none = await list(A, '?search=nothing-like-this');
  expect(none.body.data).toMatchObject({ documents: [], pagination: { totalCount: 0 } });
});

test('status groups, type and sort; totals count the filtered set', async () => {
  expect(names(await list(A, '?status=pending'))).toEqual(['queued 100%_done.pdf']);
  expect(names(await list(A, '?status=failed'))).toEqual(['broken.pdf']);
  expect(names(await list(A, '?type=docx'))).toEqual(['handbook.docx']);
  const pdfReady = await list(A, '?type=pdf&status=ready');
  expect(names(pdfReady)).toEqual(['Leave policy.pdf']);
  expect(pdfReady.body.data.pagination.totalCount).toBe(1);
  expect(names(await list(A, '?sort=name'))).toEqual(['broken.pdf', 'handbook.docx', 'Leave policy.pdf', 'queued 100%_done.pdf']);
  expect(names(await list(A, '?sort=size'))).toEqual(['handbook.docx', 'Leave policy.pdf', 'broken.pdf', 'queued 100%_done.pdf']);
  expect(names(await list(A, '?sort=oldest'))).toEqual(['Leave policy.pdf', 'handbook.docx', 'broken.pdf', 'queued 100%_done.pdf']);
  expect(names(await list(A, '?sort=name&page=2&limit=2'))).toEqual(['Leave policy.pdf', 'queued 100%_done.pdf']);
});

test('another organization\'s documents never match a search', async () => {
  expect(names(await list(A, '?search=of%20B'))).toEqual([]);
  expect(names(await list(B, '?search=policy'))).toEqual(['policy of B.pdf']);
});

test('invalid values are rejected with 400; unknown parameters are ignored', async () => {
  for (const qs of ['?status=deleted', '?type=exe', '?sort=created_at;drop', `?search=${'x'.repeat(101)}`]) {
    expect((await list(A, qs)).status).toBe(400);
  }
  expect((await list(A, '?foo=bar')).status).toBe(200);
});
