/**
 * Audit SEC-12: password re-checks by a signed-in user (password change, link Google) share a
 * per-account limit, so guessing from many IP addresses does not get more attempts.
 * Real PostgreSQL (documind_test) and Redis DB 15.
 */
const { pool } = require('../../src/db');
const { getRedisClient } = require('../../src/middleware/rate-limiter');
const h = require('../streaming/stream.helpers');

let org;
const wrongChange = (token) => h.requestWithAuth(token, org.orgId).post('/api/auth/password/change')
  .send({ currentPassword: 'not-the-password', newPassword: 'another-password-1' });
const link = (token) => h.requestWithAuth(token, org.orgId).post('/api/auth/google/link').send({ password: 'not-the-password' });

beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('recheck', ['admin', 'member']);
});
beforeEach(async () => {
  const redis = getRedisClient();
  if (!redis.isOpen) await redis.connect();
  const keys = await redis.keys('ratelimit:*');
  if (keys.length) await redis.del(keys);
});
afterAll(async () => {
  await h.truncateAll();
  await pool.end();
});

test('ten wrong password changes also block the same account on link-Google; other accounts are not affected', async () => {
  for (let i = 0; i < 10; i += 1) expect((await wrongChange(org.users.admin.token)).status).toBe(401);

  // link-Google has its own per-IP limiter (30 per 15 min, unused so far): the 429 is the per-account one
  const blocked = await link(org.users.admin.token);
  expect(blocked.status).toBe(429);
  expect((await link(org.users.member.token)).status).not.toBe(429);
});

test('the per-account counter is keyed by user id', async () => {
  await wrongChange(org.users.member.token);
  const redis = getRedisClient();
  expect(await redis.keys('ratelimit:auth:password-recheck:*')).toEqual([`ratelimit:auth:password-recheck:${org.users.member.id}`]);
});
