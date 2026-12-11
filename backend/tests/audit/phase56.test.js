/**
 * Phase 5.6 — audit and admin controls:
 *   - audit metadata sanitized on write and read (src/audit/sanitize.js)
 *   - GET /api/organizations/:id/audit-logs (admin only, RLS-scoped, keyset pagination, filters)
 *   - per-user security events (migration 019) and GET /api/auth/security-events
 * Real API, PostgreSQL (documind_test) and Redis DB 15.
 */
const supertest = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const auditRepo = require('../../src/repositories/audit.repository');
const { sanitizeMetadata, MAX_STRING } = require('../../src/audit/sanitize');
const securityEvents = require('../../src/auth/security-events');
const { getRedisClient } = require('../../src/middleware/rate-limiter');
const { registerAndVerify } = require('../auth/signup.helpers');
const h = require('../streaming/stream.helpers');

const PASSWORD = 'Password123!';
let orgA;
let orgB;

const api = (token, orgId) => {
  const t = supertest(app);
  const wrap = (m) => (url) => {
    const r = t[m](url).set('Authorization', `Bearer ${token}`);
    return orgId ? r.set('X-Organization-Id', orgId) : r;
  };
  return { get: wrap('get'), post: wrap('post') };
};
const auditUrl = (orgId, qs = '') => `/api/organizations/${orgId}/audit-logs${qs}`;

async function clearLimits() {
  const redis = getRedisClient();
  if (!redis.isOpen) await redis.connect();
  const keys = [];
  for await (const k of redis.scanIterator({ MATCH: 'ratelimit:*', COUNT: 100 })) keys.push(...[].concat(k));
  if (keys.length) await redis.del(keys);
}
const eventsOf = async (userId) =>
  (await pool.query('SELECT event, ip, user_agent, metadata FROM security_events WHERE user_id = $1 ORDER BY created_at', [userId])).rows;

beforeAll(async () => {
  await h.truncateAll();
  orgA = await h.createOrgWithUsers('p56a', ['admin', 'member', 'viewer']);
  orgB = await h.createOrgWithUsers('p56b', ['admin']);
});
beforeEach(clearLimits);
afterAll(async () => {
  await clearLimits();
  await h.truncateAll();
  await pool.end();
});

describe('metadata sanitizing', () => {
  const jwtLike = jwt.sign({ sub: 'x' }, 'k'.repeat(32));

  test('credential-like keys are dropped; tokens are redacted; strings are capped', () => {
    const out = sanitizeMetadata({
      password: 'p', refreshToken: 't', apiKey: 'k', Authorization: 'Bearer abc', nested: { secret: 's', ok: 1 },
      error: `failed with Bearer abc.def.ghi and ${jwtLike}`, long: 'x'.repeat(1000), fn: () => 1, buf: Buffer.from('x'),
      when: new Date('2026-12-11T10:00:00Z'), bad: new Date('nope'),
    });
    expect(Object.keys(out).sort()).toEqual(['bad', 'error', 'long', 'nested', 'when']);
    // Audit BE-07: dates are kept as ISO strings (an invalid date becomes null)
    expect(out.when).toBe('2026-12-11T10:00:00.000Z');
    expect(out.bad).toBeNull();
    expect(out.nested).toEqual({ ok: 1 });
    expect(out.error).not.toContain(jwtLike);
    expect(out.long.length).toBeLessThanOrEqual(MAX_STRING + 1);
  });

  test('oversized metadata becomes { truncated: true }; non-objects become {}', () => {
    const big = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, 'y'.repeat(200)]));
    expect(sanitizeMetadata(big)).toEqual({ truncated: true });
    expect(sanitizeMetadata(null)).toEqual({});
    expect(sanitizeMetadata(['a'])).toEqual({});
  });

  test('emails and checksums are kept (audit entries record them on purpose)', () => {
    const checksum = 'a'.repeat(64);
    expect(sanitizeMetadata({ email: 'someone@example.com', checksum, note: 'token=abc123' }))
      .toEqual({ email: 'someone@example.com', checksum, note: 'token=[REDACTED]' });
  });

  test('audit writes are sanitized before they reach the database', async () => {
    await auditRepo.log({
      organizationId: orgA.orgId, actorId: orgA.users.admin.id, action: 'SANITIZE_PROBE',
      resourceId: null, metadata: { token: 'raw-token-value', note: 'kept' },
    });
    const { rows } = await pool.query("SELECT metadata FROM audit_logs WHERE action = 'SANITIZE_PROBE'");
    expect(rows[0].metadata).toEqual({ note: 'kept' });
  });
});

describe('GET /api/organizations/:id/audit-logs', () => {
  beforeAll(async () => {
    for (let i = 0; i < 7; i += 1) {
      await auditRepo.log({ organizationId: orgA.orgId, actorId: orgA.users.member.id, action: 'PAGE_PROBE', resourceId: null, metadata: { i } });
    }
    await auditRepo.log({ organizationId: orgB.orgId, actorId: orgB.users.admin.id, action: 'ORG_B_SECRET', resourceId: null, metadata: {} });
  });

  test('an admin reads newest first with actor details and the list of actions', async () => {
    const res = await api(orgA.users.admin.token).get(auditUrl(orgA.orgId));
    expect(res.status).toBe(200);
    const { entries, actions } = res.body.data;
    expect(entries.length).toBeGreaterThanOrEqual(8);
    const times = entries.map(e => new Date(e.createdAt).getTime());
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    const probe = entries.find(e => e.action === 'PAGE_PROBE');
    expect(probe.actor).toEqual({ id: orgA.users.member.id, email: 'p56a_member@documind.test', fullName: 'p56a member' });
    expect(actions).toEqual(expect.arrayContaining(['PAGE_PROBE', 'SANITIZE_PROBE']));
    expect(JSON.stringify(res.body)).not.toContain('ORG_B_SECRET');
  });

  test('action filter and cursor pagination: every entry exactly once', async () => {
    const as = api(orgA.users.admin.token);
    const seen = [];
    let cursor = null;
    for (let i = 0; i < 10; i += 1) {
      const qs = `?action=PAGE_PROBE&limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await as.get(auditUrl(orgA.orgId, qs));
      expect(res.status).toBe(200);
      seen.push(...res.body.data.entries.map(e => e.metadata.i));
      if (cursor) expect(res.body.data.actions).toBeUndefined();
      cursor = res.body.data.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual([6, 5, 4, 3, 2, 1, 0]);
  });

  test('bad queries get 400: unknown cursor, malformed filter, extra parameter, limit out of range', async () => {
    const as = api(orgA.users.admin.token);
    for (const qs of ['?cursor=not-a-cursor', '?action=drop%20table', '?actorId=1', '?foo=bar', '?limit=0', '?limit=101', '?from=yesterday']) {
      expect((await as.get(auditUrl(orgA.orgId, qs))).status).toBe(400);
    }
  });

  test('members, viewers and other organizations\' admins get 403', async () => {
    expect((await api(orgA.users.member.token).get(auditUrl(orgA.orgId))).status).toBe(403);
    expect((await api(orgA.users.viewer.token).get(auditUrl(orgA.orgId))).status).toBe(403);
    expect((await api(orgB.users.admin.token).get(auditUrl(orgA.orgId))).status).toBe(403);
  });

  test('a member\'s conversation title never reaches the admin audit log (new and legacy rows)', async () => {
    const created = await api(orgA.users.member.token, orgA.orgId).post('/api/conversations').send({ title: 'secret-xyz private question' });
    expect(created.status).toBe(201);
    // A row written before titles were dropped from CONVERSATION_CREATED
    await auditRepo.log({
      organizationId: orgA.orgId, actorId: orgA.users.member.id, action: 'CONVERSATION_CREATED',
      resourceId: created.body.data.conversation.id, metadata: { title: 'legacy-secret-abc' },
    });
    const res = await api(orgA.users.admin.token).get(auditUrl(orgA.orgId, '?action=CONVERSATION_CREATED'));
    expect(res.status).toBe(200);
    expect(res.body.data.entries.length).toBeGreaterThanOrEqual(2);
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('secret-xyz');
    expect(body).not.toContain('legacy-secret-abc');
    // Nothing new is written with the title either
    const { rows } = await pool.query(
      "SELECT metadata::text AS m FROM audit_logs WHERE action = 'CONVERSATION_CREATED' AND resource_id = $1",
      [created.body.data.conversation.id],
    );
    expect(rows.some(r => r.m.includes('secret-xyz'))).toBe(false);
  });
});

describe('security events', () => {
  const email = 'events.user@documind.test';
  let userId;
  beforeAll(async () => {
    const res = await registerAndVerify(app, { email, password: PASSWORD });
    expect(res.status).toBe(200);
    ({ rows: [{ id: userId }] } = await pool.query('SELECT id FROM users WHERE email = $1', [email]));
  });

  test('account creation, sign-in, failed sign-in and sign-out are recorded for that user only', async () => {
    expect((await supertest(app).post('/api/auth/login').set('User-Agent', 'jest-agent').send({ email, password: 'wrong-password' })).status).toBe(401);
    const login = await supertest(app).post('/api/auth/login').set('User-Agent', 'jest-agent').send({ email, password: PASSWORD });
    expect(login.status).toBe(200);
    const refreshCookie = login.headers['set-cookie'].find(c => c.startsWith('refreshToken='));
    expect((await supertest(app).post('/api/auth/logout').set('Cookie', refreshCookie)).status).toBe(200);
    // unknown address: nothing recorded anywhere
    await supertest(app).post('/api/auth/login').send({ email: 'nobody@documind.test', password: PASSWORD });

    const events = await eventsOf(userId);
    expect(events.map(e => e.event)).toEqual(['ACCOUNT_CREATED', 'LOGIN_FAILED', 'LOGIN_SUCCEEDED', 'LOGOUT']);
    expect(events[1].user_agent).toBe('jest-agent');
    const all = JSON.stringify(await pool.query('SELECT * FROM security_events').then(r => r.rows));
    expect(all).not.toMatch(/wrong-password|Password123|refreshToken=/);
  });

  test('a replayed refresh token is recorded as REFRESH_TOKEN_REUSE', async () => {
    const login = await supertest(app).post('/api/auth/login').send({ email, password: PASSWORD });
    const cookie = login.headers['set-cookie'].find(c => c.startsWith('refreshToken='));
    expect((await supertest(app).post('/api/auth/refresh').set('Cookie', cookie)).status).toBe(200);
    // leave the reuse grace window (measured from when the token was consumed)
    await pool.query("UPDATE refresh_tokens SET revoked_at = revoked_at - interval '5 minutes' WHERE revoked_at IS NOT NULL");
    const replay = await supertest(app).post('/api/auth/refresh').set('Cookie', cookie);
    expect(replay.status).toBe(401);
    expect((await eventsOf(userId)).map(e => e.event)).toContain('REFRESH_TOKEN_REUSE');
  });

  test('GET /api/auth/security-events returns only the caller\'s events, newest first', async () => {
    const token = jwt.sign({ typ: 'access', userId }, env.JWT_ACCESS_SECRET, { expiresIn: '5m' });
    const res = await api(token).get('/api/auth/security-events');
    expect(res.status).toBe(200);
    const { events } = res.body.data;
    expect(events[0].event).not.toBe('ACCOUNT_CREATED');
    expect(events[events.length - 1].event).toBe('ACCOUNT_CREATED');
    const other = await api(orgA.users.admin.token).get('/api/auth/security-events');
    expect(other.body.data.events).toEqual([]);
    expect((await supertest(app).get('/api/auth/security-events')).status).toBe(401);
  });

  test('events older than the retention window are deleted on the next write', async () => {
    await pool.query(
      `INSERT INTO security_events (user_id, event, created_at) VALUES ($1, 'LOGOUT', now() - make_interval(days => $2))`,
      [userId, securityEvents.RETENTION_DAYS + 1],
    );
    await securityEvents.record(userId, 'LOGIN_SUCCEEDED');
    const { rows } = await pool.query(
      'SELECT count(*)::int AS n FROM security_events WHERE user_id = $1 AND created_at < now() - make_interval(days => $2)',
      [userId, securityEvents.RETENTION_DAYS]);
    expect(rows[0].n).toBe(0);
  });

  test('unknown event names are ignored and a failing write never throws', async () => {
    await expect(securityEvents.record(userId, 'NOT_AN_EVENT')).resolves.toBeUndefined();
    await expect(securityEvents.record('00000000-0000-4000-8000-000000000000', 'LOGOUT')).resolves.toBeUndefined();
  });
});
