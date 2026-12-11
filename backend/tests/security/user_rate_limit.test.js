/**
 * Audit BE-09: a general per-user limit covers the authenticated API (including /auth/me and the
 * document list), and RAG queries are limited per user instead of per organization.
 * Real app, real Redis (database 15).
 */
const supertest = require('supertest');
const app = require('../../src/app');
const env = require('../../src/config/env');
const { pool } = require('../../src/db');
const { getRedisClient } = require('../../src/middleware/rate-limiter');
const h = require('../streaming/stream.helpers');

let org;
let redis;
const as = (user, r) => r.set('Authorization', `Bearer ${org.users[user].token}`).set('X-Organization-Id', org.orgId);
const counterKey = (user) => `ratelimit:api-user:${org.users[user].id}`;

beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('user-rl', ['admin', 'member']);
  redis = getRedisClient();
  if (!redis.isOpen) await redis.connect();
});
beforeEach(async () => {
  const keys = [...await redis.keys('ratelimit:api-user:*'), ...await redis.keys('ratelimit:rag:*')];
  if (keys.length) await redis.del(keys);
});
afterAll(async () => {
  await h.truncateAll();
  await require('../../src/queue/rabbitmq.service').close().catch(() => {});
  await pool.end();
});

test.each([
  ['GET /api/documents', (r) => r.get('/api/documents')],
  ['GET /api/conversations', (r) => r.get('/api/conversations')],
  ['GET /api/auth/me', (r) => r.get('/api/auth/me')],
  ['GET /api/auth/security-events', (r) => r.get('/api/auth/security-events')],
  ['GET /api/organizations/my-organizations', (r) => r.get('/api/organizations/my-organizations')],
])('%s is counted per user', async (_label, call) => {
  const res = await as('admin', call(supertest(app)));
  expect(res.status).toBe(200);
  expect(await redis.get(counterKey('admin'))).toBe('1');
});

test('over the limit: 429 for that user only', async () => {
  await redis.set(counterKey('admin'), String(env.API_USER_RATE_LIMIT), { EX: 60 });
  expect((await as('admin', supertest(app).get('/api/documents'))).status).toBe(429);
  expect((await as('member', supertest(app).get('/api/documents'))).status).toBe(200);
});

test('RAG queries are counted per user, not per organization', async () => {
  await as('admin', supertest(app).post('/api/rag/query')).send({});
  const keys = await redis.keys('ratelimit:rag:*');
  expect(keys).toHaveLength(1);
  expect(keys[0]).toContain(`${org.orgId}:${org.users.admin.id}:`);
});
