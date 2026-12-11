/**
 * Phase 5.5 — GET /api/organizations/:id/analytics: admin only, counts scoped to the organization
 * by RLS, no message text or per-person figures. Real API, PostgreSQL (documind_test), Redis DB 15.
 */
const supertest = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const { fillDays } = require('../../src/analytics/org-analytics');
const { getRedisClient } = require('../../src/middleware/rate-limiter');
const h = require('../streaming/stream.helpers');

let A;
let B;
const get = (token, url) => supertest(app).get(url).set('Authorization', `Bearer ${token}`);
const url = (orgId, qs = '') => `/api/organizations/${orgId}/analytics${qs}`;

async function clearLimits() {
  const redis = getRedisClient();
  if (!redis.isOpen) await redis.connect();
  const keys = [];
  for await (const k of redis.scanIterator({ MATCH: 'ratelimit:*', COUNT: 100 })) keys.push(...[].concat(k));
  if (keys.length) await redis.del(keys);
}

async function seed(org, { docs, questions }) {
  const admin = org.users.admin.id;
  for (let i = 0; i < docs.length; i += 1) {
    const { rows: [d] } = await pool.query(
      `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
       VALUES ($1, $2, $3, $3, 'application/pdf', $4, $5, $6) RETURNING id`,
      [org.orgId, admin, `f${i}.pdf`, 1000 * (i + 1), `organizations/${org.orgId}/documents/x${i}`, docs[i]]);
    await pool.query(
      `INSERT INTO document_processing_jobs (document_id, organization_id, stage, status, started_at, finished_at)
       VALUES ($1, $2, 'done', $3, now() - interval '10 seconds', now())`,
      // Audit DB-01: the worker writes 'completed'; 'success' is the legacy value. Both count.
      [d.id, org.orgId, docs[i] === 'ready' ? (i === 0 ? 'completed' : 'success') : 'failed']);
  }
  const { rows: [c] } = await pool.query(
    "INSERT INTO conversations (organization_id, user_id, title) VALUES ($1, $2, 'private title') RETURNING id", [org.orgId, admin]);
  for (let i = 0; i < questions; i += 1) {
    await pool.query("INSERT INTO messages (conversation_id, organization_id, user_id, role, content) VALUES ($1, $2, $3, 'user', 'secret question text')",
      [c.id, org.orgId, (org.users[i % 2 ? 'member' : 'admin'] || org.users.admin).id]);
    await pool.query("INSERT INTO messages (conversation_id, organization_id, user_id, role, content) VALUES ($1, $2, NULL, 'assistant', 'secret answer text')",
      [c.id, org.orgId]);
  }
  // Outside the 7-day window
  await pool.query("INSERT INTO messages (conversation_id, organization_id, user_id, role, content, created_at) VALUES ($1, $2, $3, 'user', 'old', now() - interval '20 days')",
    [c.id, org.orgId, admin]);
}

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('p55a', ['admin', 'member', 'viewer']);
  B = await h.createOrgWithUsers('p55b', ['admin']);
  await seed(A, { docs: ['ready', 'ready', 'failed'], questions: 4 });
  await seed(B, { docs: ['ready'], questions: 9 });
});
beforeEach(clearLimits);
afterAll(async () => {
  await clearLimits();
  await h.truncateAll();
  await pool.end();
});

test('an admin gets the organization\'s counts only', async () => {
  const res = await get(A.users.admin.token, url(A.orgId));
  expect(res.status).toBe(200);
  const a = res.body.data;
  expect(a.periodDays).toBe(30);
  expect(a.documents).toEqual({ total: 3, byStatus: { ready: 2, failed: 1 }, storageBytes: 6000 });
  expect(a.processing).toMatchObject({ succeeded: 2, failed: 1 });
  expect(a.processing.medianSeconds).toBeGreaterThanOrEqual(9);
  expect(a.chat).toEqual({ questions: 5, answers: 4, activeUsers: 2, conversations: 1, failedAnswers: 0 });
  expect(a.questionsByDay).toHaveLength(30);
  expect(a.questionsByDay.reduce((s, d) => s + d.questions, 0)).toBe(5);
  const body = JSON.stringify(res.body);
  expect(body).not.toMatch(/secret|private title/);
  expect(body).not.toContain(A.users.member.id);
});

test('the period filters time-based counts; other values are rejected', async () => {
  const res = await get(A.users.admin.token, url(A.orgId, '?days=7'));
  expect(res.status).toBe(200);
  expect(res.body.data.chat.questions).toBe(4);
  expect(res.body.data.questionsByDay).toHaveLength(7);
  for (const qs of ['?days=5', '?days=abc', '?other=1']) {
    expect((await get(A.users.admin.token, url(A.orgId, qs))).status).toBe(400);
  }
});

test('members, viewers and other organizations\' admins get 403', async () => {
  expect((await get(A.users.member.token, url(A.orgId))).status).toBe(403);
  expect((await get(A.users.viewer.token, url(A.orgId))).status).toBe(403);
  expect((await get(B.users.admin.token, url(A.orgId))).status).toBe(403);
});

test('fillDays returns every UTC day of the period with zeros for quiet days', () => {
  const days = fillDays([{ day: '2026-12-09', n: 3 }], 3, new Date('2026-12-10T12:00:00Z'));
  expect(days).toEqual([
    { day: '2026-12-08', questions: 0 }, { day: '2026-12-09', questions: 3 }, { day: '2026-12-10', questions: 0 },
  ]);
});
