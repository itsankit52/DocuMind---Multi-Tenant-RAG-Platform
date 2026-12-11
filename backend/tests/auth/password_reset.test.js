/**
 * Audit SEC-04 — password reset by email and password change (migration 024,
 * src/auth/password-reset.js, src/auth/password.controller.js).
 * Real API, PostgreSQL (documind_test) and Redis DB 15. Email uses the in-process memory provider.
 */
const supertest = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const mailer = require('../../src/email/mailer');
const { getRedisClient } = require('../../src/middleware/rate-limiter');
const { MAX_OPEN_LINKS_PER_ACCOUNT } = require('../../src/auth/password-reset');
const h = require('../streaming/stream.helpers');

const OLD = 'Password123!';
const NEW = 'BrandNewPass456!';

const requestReset = (email) => supertest(app).post('/api/auth/password-reset/request').send({ email });
const confirm = (token, password = NEW) => supertest(app).post('/api/auth/password-reset/confirm').send({ token, password });
const login = (email, password) => supertest(app).post('/api/auth/login').send({ email, password });

async function signedIn(email, password = OLD) {
  const agent = supertest.agent(app);
  const res = await agent.post('/api/auth/login').send({ email, password });
  expect(res.status).toBe(200);
  return agent;
}

/** All reset tokens mailed to `email`, oldest first. */
function resetTokens(email) {
  return mailer.outbox
    .filter(m => m.to === email)
    .map(m => /\/reset-password#token=([A-Za-z0-9_-]+)/.exec(m.text))
    .filter(Boolean)
    .map(m => m[1]);
}
const latestToken = (email) => resetTokens(email).pop();

// iat has one-second precision; make sure sessions under test were issued before the change.
const nextSecond = () => new Promise(r => setTimeout(r, 1100));

async function clearLimits() {
  const redis = getRedisClient();
  if (!redis.isOpen) await redis.connect();
  const keys = [];
  for await (const k of redis.scanIterator({ MATCH: 'ratelimit:*', COUNT: 100 })) keys.push(...[].concat(k));
  if (keys.length) await redis.del(keys);
}

const events = async (userId) => (await pool.query(
  'SELECT event FROM security_events WHERE user_id = $1 ORDER BY created_at', [userId],
)).rows.map(r => r.event);

let n = 0;
let user; // { id, email } — a fresh account per test
beforeAll(() => h.truncateAll());
beforeEach(async () => {
  await clearLimits();
  mailer.outbox.length = 0;
  n += 1;
  const o = await h.createOrgWithUsers(`pr${n}`, ['admin']);
  user = { id: o.users.admin.id, email: `pr${n}_admin@documind.test` };
});
afterAll(async () => {
  await clearLimits();
  await h.truncateAll();
  await pool.end();
});

describe('SEC-04: reset by email', () => {
  test('request answers the same for any address and mails only an active account', async () => {
    const known = await requestReset(user.email.toUpperCase());
    const unknown = await requestReset('nobody-here@documind.test');
    expect(known.status).toBe(202);
    expect(unknown.status).toBe(202);
    expect(unknown.body).toEqual(known.body);
    expect(mailer.outbox.map(m => m.to)).toEqual([user.email]);
    expect(latestToken(user.email)).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // Only the hash is stored
    const { rows } = await pool.query('SELECT token_hash FROM password_resets WHERE user_id = $1', [user.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).not.toContain(latestToken(user.email));

    // A deactivated account gets nothing
    await pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [user.id]);
    mailer.outbox.length = 0;
    expect((await requestReset(user.email)).status).toBe(202);
    expect(mailer.outbox).toHaveLength(0);
  });

  test('using the link sets the password, ends every session and is single-use', async () => {
    const session = await signedIn(user.email);
    expect((await session.get('/api/auth/me')).status).toBe(200);
    await requestReset(user.email);
    await requestReset(user.email);
    const [first, second] = resetTokens(user.email);
    await nextSecond();

    const res = await confirm(second);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ reset: true });

    expect((await login(user.email, OLD)).status).toBe(401);
    expect((await login(user.email, NEW)).status).toBe(200);
    // The earlier session: access token refused, refresh token revoked
    expect((await session.get('/api/auth/me')).status).toBe(401);
    expect((await session.post('/api/auth/refresh')).status).toBe(401);
    // This link and every other open link are used up
    expect((await confirm(second, 'Another1234!')).status).toBe(400);
    expect((await confirm(first, 'Another1234!')).status).toBe(400);
    expect((await login(user.email, NEW)).status).toBe(200);
    expect(await events(user.id)).toContain('PASSWORD_RESET');
  });

  test('expired, unknown and malformed links are refused; short passwords are refused', async () => {
    await requestReset(user.email);
    const token = latestToken(user.email);
    expect((await confirm(token, 'short')).status).toBe(400);
    expect((await confirm('x'.repeat(43))).status).toBe(400);
    expect((await confirm('not a token')).status).toBe(400);
    expect((await confirm(undefined)).status).toBe(400);

    await pool.query("UPDATE password_resets SET expires_at = now() - interval '1 second' WHERE user_id = $1", [user.id]);
    const expired = await confirm(token);
    expect(expired.status).toBe(400);
    expect(expired.body.message).toMatch(/invalid or has expired/);
    expect((await login(user.email, OLD)).status).toBe(200); // unchanged
  });

  test('a deactivated account cannot use a link issued before deactivation', async () => {
    await requestReset(user.email);
    await pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [user.id]);
    expect((await confirm(latestToken(user.email))).status).toBe(400);
  });

  test(`at most ${MAX_OPEN_LINKS_PER_ACCOUNT} open links per account; more requests send nothing`, async () => {
    for (let i = 0; i < MAX_OPEN_LINKS_PER_ACCOUNT + 2; i += 1) {
      expect((await requestReset(user.email)).status).toBe(202);
    }
    expect(resetTokens(user.email)).toHaveLength(MAX_OPEN_LINKS_PER_ACCOUNT);
  });

  test('a failed send leaves no usable row and answers 503', async () => {
    const spy = jest.spyOn(mailer, 'send').mockRejectedValueOnce(new mailer.EmailUnavailableError('down'));
    try {
      expect((await requestReset(user.email)).status).toBe(503);
    } finally { spy.mockRestore(); }
    expect((await pool.query('SELECT 1 FROM password_resets WHERE user_id = $1', [user.id])).rowCount).toBe(0);
  });
});

describe('SEC-04: change while signed in', () => {
  test('needs the current password', async () => {
    const session = await signedIn(user.email);
    const wrong = await session.post('/api/auth/password/change').send({ currentPassword: 'WrongPass999!', newPassword: NEW });
    expect(wrong.status).toBe(401);
    // Audit FE-08: the client tells this apart from an expired session by the code
    expect(wrong.body).toMatchObject({ message: 'Incorrect password.', code: 'INCORRECT_PASSWORD' });
    const short = await session.post('/api/auth/password/change').send({ currentPassword: OLD, newPassword: 'short' });
    expect(short.status).toBe(400);
    expect((await supertest(app).post('/api/auth/password/change').send({ currentPassword: OLD, newPassword: NEW })).status).toBe(401);
    expect((await login(user.email, OLD)).status).toBe(200);
  });

  test('ends other sessions and open reset links, keeps this browser signed in', async () => {
    const other = await signedIn(user.email);
    const current = await signedIn(user.email);
    await requestReset(user.email);
    const link = latestToken(user.email);
    await nextSecond();

    const res = await current.post('/api/auth/password/change').send({ currentPassword: OLD, newPassword: NEW });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ changed: true });

    expect((await current.get('/api/auth/me')).status).toBe(200); // fresh session cookies
    expect((await current.post('/api/auth/refresh')).status).toBe(200);
    expect((await other.get('/api/auth/me')).status).toBe(401);
    expect((await other.post('/api/auth/refresh')).status).toBe(401);
    expect((await confirm(link, 'Another1234!')).status).toBe(400);
    expect((await login(user.email, OLD)).status).toBe(401);
    expect((await login(user.email, NEW)).status).toBe(200);
    expect(await events(user.id)).toContain('PASSWORD_CHANGED');
  });
});

describe('SEC-04: database roles', () => {
  test('only the API login role can use reset data; the tenant role cannot read it', async () => {
    const { rows: [p] } = await pool.query(`SELECT
      has_table_privilege('documind_api', 'password_resets', 'SELECT,INSERT,UPDATE,DELETE') AS api,
      has_column_privilege('documind_api', 'users', 'password_changed_at', 'SELECT,UPDATE') AS api_col,
      has_table_privilege('documind_app', 'password_resets', 'SELECT') AS app,
      has_column_privilege('documind_app', 'users', 'password_changed_at', 'SELECT') AS app_col,
      has_table_privilege('documind_worker', 'password_resets', 'SELECT') AS worker`);
    expect(p).toEqual({ api: true, api_col: true, app: false, app_col: false, worker: false });
  });

  test('the reset runs under the API login role', async () => {
    await requestReset(user.email);
    const token = latestToken(user.email);
    const reset = require('../../src/auth/password-reset');
    const realConnect = pool.connect.bind(pool);
    // Route the service's transaction through a connection that has switched to documind_api.
    const spy = jest.spyOn(pool, 'connect').mockImplementation(async () => {
      const c = await realConnect();
      await c.query('SET ROLE documind_api');
      const release = c.release.bind(c);
      c.release = (...a) => { c.query('RESET ROLE').finally(() => release(...a)); };
      return c;
    });
    try {
      await expect(reset.resetPassword(token, NEW)).resolves.toEqual({ userId: user.id });
    } finally {
      spy.mockRestore();
    }
    expect((await login(user.email, NEW)).status).toBe(200);
  });
});
