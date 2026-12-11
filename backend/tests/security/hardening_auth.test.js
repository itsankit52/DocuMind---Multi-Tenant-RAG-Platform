/**
 * Security hardening phases A and C: authentication and request-level controls.
 *
 *  - auth rate limits use fixed keys (path case / trailing slash cannot open a new bucket),
 *    a second per-account login limit, a /refresh limit and a per-process fallback while Redis
 *    is unavailable;
 *  - cross-site (foreign Origin) state-changing requests are refused;
 *  - API security headers;
 *  - JWT: fixed algorithm, typed tokens (a refresh token is never an access token);
 *  - server-side refresh tokens: rotation, concurrent-refresh grace, reuse detection (family
 *    revoked), logout revocation, pre-rotation (legacy) tokens rejected;
 *  - production refuses identical access and refresh secrets.
 */

const crypto = require('crypto');
const path = require('path');
const { spawnSync } = require('child_process');
const supertest = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../../src/app');
const env = require('../../src/config/env');
const { pool } = require('../../src/db');
const rateLimiter = require('../../src/middleware/rate-limiter');
const refreshTokens = require('../../src/auth/refresh-tokens');
const h = require('../streaming/stream.helpers');

const request = supertest(app);
const redis = rateLimiter.getRedisClient();
const PASSWORD = 'Password123!';
let org;
let email;

async function clearAuthLimits() {
  if (!redis.isOpen) await redis.connect();
  const keys = await redis.keys('ratelimit:auth:*');
  if (keys.length) await redis.del(keys);
  rateLimiter._resetMemoryFallback();
}

const cookieValue = (res, name) => {
  const line = [].concat(res.headers['set-cookie'] || []).find(c => c.startsWith(`${name}=`));
  return line ? decodeURIComponent(line.split(';')[0].slice(name.length + 1)) : null;
};

async function login() {
  const res = await request.post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return { access: res.body.data.accessToken, refresh: cookieValue(res, 'refreshToken') };
}

const refresh = (token) => request.post('/api/auth/refresh').set('Cookie', `refreshToken=${encodeURIComponent(token)}`);

beforeAll(async () => {
  await h.truncateAll();
  await clearAuthLimits();
  org = await h.createOrgWithUsers('hardening-auth', ['admin']);
  email = 'hardening-auth_admin@documind.test';
});

afterEach(async () => {
  jest.restoreAllMocks();
  await clearAuthLimits();
});

afterAll(async () => {
  await h.truncateAll();
  await pool.end();
});

describe('rate limits (phase A)', () => {
  test('route part of a key is normalized like Express matching', () => {
    const key = (baseUrl, p) => rateLimiter.routeKey({ baseUrl, path: p });
    expect(key('/api/rag', '/query')).toBe('/api/rag/query');
    expect(key('/api/RAG', '/Query/')).toBe('/api/rag/query');
    expect(key('/api//rag', '//query//')).toBe('/api/rag/query');
    expect(key('', '/')).toBe('/');
  });

  test('changing the path case or adding a slash does not reset the login limit', async () => {
    const paths = ['/api/auth/login', '/api/auth/LOGIN', '/api/auth/login/', '/API/Auth/Login'];
    for (let i = 0; i < 20; i += 1) {
      expect((await request.post(paths[i % paths.length]).send({})).status).toBe(400);
    }
    for (const p of paths) expect((await request.post(p).send({})).status).toBe(429);
  });

  test('per-account login limit applies whatever the client address (email hashed in the key)', async () => {
    const hashed = crypto.createHash('sha256').update(email).digest('hex');
    const key = `ratelimit:auth:login-account:${hashed}`;
    await redis.set(key, '30', { EX: 900 });
    const res = await request.post('/api/auth/login').send({ email: `  ${email.toUpperCase()} `, password: PASSWORD });
    expect(res.status).toBe(429);
    expect((await redis.keys('ratelimit:auth:login-account:*')).every(k => !k.includes('@'))).toBe(true);
  });

  test('/refresh is rate limited', async () => {
    await redis.set('ratelimit:auth:refresh:::ffff:127.0.0.1', '120', { EX: 900 });
    await redis.set('ratelimit:auth:refresh:127.0.0.1', '120', { EX: 900 });
    await redis.set('ratelimit:auth:refresh:::1', '120', { EX: 900 });
    expect((await request.post('/api/auth/refresh').send({})).status).toBe(429);
  });

  test('while Redis is failing, sign-in limits keep counting in memory (no lockout, no bypass)', async () => {
    jest.spyOn(redis, 'multi').mockImplementation(() => { throw new Error('redis down'); });
    for (let i = 0; i < 20; i += 1) expect((await request.post('/api/auth/login').send({})).status).toBe(400);
    expect((await request.post('/api/auth/login').send({})).status).toBe(429);
    // other limiters still fail open
    expect((await h.requestWithAuth(org.users.admin.token, org.orgId).get(`/api/organizations/${org.orgId}/members`)).status).toBe(200);
  });
});

describe('cross-site request guard and headers (phase A)', () => {
  const allowed = env.CORS_ORIGIN.split(',').map(o => o.trim()).filter(o => o && o !== '*');

  (env.CORS_ORIGIN.split(',').includes('*') ? test.skip : test)('a state-changing request from a foreign Origin is refused', async () => {
    for (const origin of ['https://evil.example', 'null']) {
      const res = await request.post('/api/auth/login').set('Origin', origin).send({ email, password: PASSWORD });
      expect(res.status).toBe(403);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    const del = await h.requestWithAuth(org.users.admin.token, org.orgId).post('/api/organizations').set('Origin', 'https://evil.example').send({ name: 'x' });
    expect(del.status).toBe(403);
  });

  test('the configured frontend origin and Origin-less clients are unaffected; GET is never blocked', async () => {
    if (allowed.length) expect((await request.post('/api/auth/login').set('Origin', allowed[0]).send({})).status).toBe(400);
    expect((await request.post('/api/auth/login').send({})).status).toBe(400);
    expect((await request.get('/api/auth/me').set('Origin', 'https://evil.example')).status).toBe(401);
  });

  test('API responses carry a deny-all CSP, no-referrer and the existing headers', async () => {
    const res = await request.get('/health');
    expect(res.headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('JWT hardening (phase A)', () => {
  test('login issues a typed HS256 access token that works', async () => {
    const { access } = await login();
    expect(jwt.decode(access, { complete: true }).header.alg).toBe('HS256');
    expect(jwt.decode(access).typ).toBe('access');
    expect((await request.get('/api/auth/me').set('Authorization', `Bearer ${access}`)).status).toBe(200);
  });

  test('a refresh token is never accepted as an access token, even if signed with the access secret', async () => {
    const { refresh: rt } = await login();
    expect((await request.get('/api/auth/me').set('Authorization', `Bearer ${rt}`)).status).toBe(401);
    const forged = jwt.sign({ userId: org.users.admin.id, typ: 'refresh' }, env.JWT_ACCESS_SECRET, { expiresIn: '5m' });
    expect((await request.get('/api/auth/me').set('Authorization', `Bearer ${forged}`)).status).toBe(401);
  });

  test('unsigned (alg none) and other-algorithm tokens are rejected', async () => {
    const none = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ userId: org.users.admin.id })).toString('base64url')}.`;
    expect((await request.get('/api/auth/me').set('Authorization', `Bearer ${none}`)).status).toBe(401);
    const hs512 = jwt.sign({ typ: 'access', userId: org.users.admin.id }, env.JWT_ACCESS_SECRET, { algorithm: 'HS512' });
    expect((await request.get('/api/auth/me').set('Authorization', `Bearer ${hs512}`)).status).toBe(401);
  });

  // Audit BE-12: the transition for tokens issued before typ existed is over
  test('an access token without typ is refused; the same token with typ access is accepted', async () => {
    const noTyp = jwt.sign({ userId: org.users.admin.id }, env.JWT_ACCESS_SECRET, { expiresIn: '5m' });
    expect((await request.get('/api/auth/me').set('Authorization', `Bearer ${noTyp}`)).status).toBe(401);
    expect((await request.get('/api/auth/me').set('Authorization', `Bearer ${org.users.admin.token}`)).status).toBe(200);
  });
});

describe('refresh-token rotation (phase C)', () => {
  test('the database stores only a hash of the token id', async () => {
    const { refresh: rt } = await login();
    const { rows } = await pool.query('SELECT token_hash FROM refresh_tokens WHERE user_id = $1', [org.users.admin.id]);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map(r => r.token_hash)).toContain(refreshTokens.hashOf(jwt.decode(rt).jti));
    expect(rows.every(r => !rt.includes(r.token_hash))).toBe(true);
  });

  test('refresh rotates: new access and refresh tokens; the session continues', async () => {
    const { refresh: rt } = await login();
    const res = await refresh(rt);
    expect(res.status).toBe(200);
    const next = cookieValue(res, 'refreshToken');
    expect(next).toBeTruthy();
    expect(next).not.toBe(rt);
    expect(jwt.decode(next).fam).toBe(jwt.decode(rt).fam);
    expect((await request.get('/api/auth/me').set('Authorization', `Bearer ${res.body.data.accessToken}`)).status).toBe(200);
    expect((await refresh(next)).status).toBe(200);
  });

  test('two tabs refreshing with the same token at once both succeed (grace window)', async () => {
    const { refresh: rt } = await login();
    const [a, b] = await Promise.all([refresh(rt), refresh(rt)]);
    expect([a.status, b.status]).toEqual([200, 200]);
  });

  test('replaying a consumed token after the grace window revokes the whole family', async () => {
    const { refresh: stolen } = await login();
    const legit = cookieValue(await refresh(stolen), 'refreshToken');
    await pool.query("UPDATE refresh_tokens SET revoked_at = now() - interval '5 minutes' WHERE token_hash = $1",
      [refreshTokens.hashOf(jwt.decode(stolen).jti)]);
    expect((await refresh(stolen)).status).toBe(401);
    expect((await refresh(legit)).status).toBe(401); // the legitimate successor is revoked too
    const { rows } = await pool.query('SELECT count(*)::int AS live FROM refresh_tokens WHERE family_id = $1 AND revoked_at IS NULL', [jwt.decode(stolen).fam]);
    expect(rows[0].live).toBe(0);
  });

  test('logout revokes the session server-side', async () => {
    const { refresh: rt } = await login();
    const out = await request.post('/api/auth/logout').set('Cookie', `refreshToken=${encodeURIComponent(rt)}`);
    expect(out.status).toBe(200);
    expect((await refresh(rt)).status).toBe(401);
  });

  test('a rotated token cannot revive the session inside the grace window after logout (SEC-03)', async () => {
    const { refresh: first } = await login();
    const second = cookieValue(await refresh(first), 'refreshToken');
    expect((await request.post('/api/auth/logout').set('Cookie', `refreshToken=${encodeURIComponent(second)}`)).status).toBe(200);
    expect((await refresh(first)).status).toBe(401); // still inside the 30 s grace window
    const { rows } = await pool.query('SELECT count(*)::int AS live FROM refresh_tokens WHERE family_id = $1 AND revoked_at IS NULL', [jwt.decode(first).fam]);
    expect(rows[0].live).toBe(0);
  });

  test('a rotated token cannot revive a family revoked by reuse detection', async () => {
    const { refresh: first } = await login();
    const second = cookieValue(await refresh(first), 'refreshToken');
    // Reuse detected elsewhere in the family: every live token is revoked
    await pool.query('UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL', [jwt.decode(first).fam]);
    expect((await refresh(first)).status).toBe(401);
    expect((await refresh(second)).status).toBe(401);
  });

  test('logout without a (valid) token still succeeds', async () => {
    expect((await request.post('/api/auth/logout')).status).toBe(200);
    expect((await request.post('/api/auth/logout').set('Cookie', 'refreshToken=garbage')).status).toBe(200);
  });

  test('legacy (unrecorded), access-type and malformed tokens are refused with 401', async () => {
    const legacy = jwt.sign({ userId: org.users.admin.id }, env.JWT_REFRESH_SECRET, { expiresIn: '7d' });
    expect((await refresh(legacy)).status).toBe(401);
    const { access } = await login();
    expect((await refresh(access)).status).toBe(401);
    expect((await refresh('not-a-jwt')).status).toBe(401);
    expect((await request.post('/api/auth/refresh').send({ refreshToken: { $ne: null } })).status).toBe(401);
  });

  test('a deactivated user cannot refresh, and their tokens are revoked', async () => {
    const { refresh: rt } = await login();
    await pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [org.users.admin.id]);
    try {
      expect((await refresh(rt)).status).toBe(401);
      const { rows } = await pool.query('SELECT count(*)::int AS live FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL', [org.users.admin.id]);
      expect(rows[0].live).toBe(0);
    } finally {
      await pool.query("UPDATE users SET status = 'active' WHERE id = $1", [org.users.admin.id]);
    }
  });
});

describe('configuration (phase A)', () => {
  test('production refuses identical access and refresh secrets', () => {
    const same = 's'.repeat(48);
    const out = spawnSync(process.execPath, ['-e', "require('./src/config/env')"], {
      cwd: path.join(__dirname, '..', '..'),
      // Placeholder values only; the process exits during validation and never connects.
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'production', DOTENV_CONFIG_PATH: 'nonexistent.env',
        DATABASE_URL: 'postgres://u:p@localhost:1/x', REDIS_URL: 'redis://localhost:1', JWT_ACCESS_SECRET: same, JWT_REFRESH_SECRET: same,
      },
      encoding: 'utf8',
      timeout: 30000,
    });
    expect(out.status).toBe(1);
    expect(out.stderr).toContain('JWT_REFRESH_SECRET must differ from JWT_ACCESS_SECRET');
    expect(out.stderr).not.toContain(same);
  });
});
