/**
 * Phase 5.2 — organization and team security:
 *   H1/L1  email-verified password sign-up (migration 018, src/auth/email-verification.js)
 *   M1     conversations private to their creator
 *   M2     add-member only changes an active member's role (no adding by email, no oracle)
 *   M3     per-user upload/reprocess limit
 *   +      PATCH /api/organizations/:id (rename, admin only, audited)
 * Real API, PostgreSQL (documind_test) and Redis DB 15. Email uses the in-process memory provider.
 */
const supertest = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const mailer = require('../../src/email/mailer');
const logger = require('../../src/observability/logger');
const { getRedisClient } = require('../../src/middleware/rate-limiter');
const { MAX_PENDING_PER_EMAIL } = require('../../src/auth/email-verification');
const { latestVerificationToken, registerAndVerify } = require('./signup.helpers');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

const register = (body) => supertest(app).post('/api/auth/register').send(body);
const verify = (token, password = 'Password123!') => supertest(app).post('/api/auth/verify-email').send({ token, password });
const login = (email, password) => supertest(app).post('/api/auth/login').send({ email, password });
const usersWith = async (email) => (await pool.query('SELECT id FROM users WHERE lower(email) = $1', [email])).rowCount;

async function clearLimits(pattern) {
  const redis = getRedisClient();
  if (!redis.isOpen) await redis.connect();
  const keys = [];
  for await (const k of redis.scanIterator({ MATCH: pattern, COUNT: 100 })) keys.push(...[].concat(k));
  if (keys.length) await redis.del(keys);
}

let org;
const api = (token, orgId = org.orgId) => {
  const t = supertest(app);
  const wrap = (m) => (url) => t[m](url).set('Authorization', `Bearer ${token}`).set('X-Organization-Id', orgId);
  return { get: wrap('get'), post: wrap('post'), patch: wrap('patch'), delete: wrap('delete') };
};

beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('p52', ['admin', 'member', 'viewer', 'removed']);
});
beforeEach(async () => {
  await clearLimits('ratelimit:*');
  await clearLimits('signup-notice:*'); // audit SEC-09 daily notice counters
});
afterAll(async () => {
  await clearLimits('ratelimit:*');
  await h.truncateAll();
  await pool.end();
});

describe('H1/L1: email-verified sign-up', () => {
  test('register answers 202 and creates no account; the link creates it; then login works', async () => {
    const res = await register({ email: 'Verify.Me@documind.test', password: 'Password123!', fullName: 'V' });
    expect(res.status).toBe(202);
    expect(res.body.data).toEqual(expect.objectContaining({ verificationRequired: true }));
    expect(await usersWith('verify.me@documind.test')).toBe(0);
    expect((await login('verify.me@documind.test', 'Password123!')).status).toBe(401);

    const mail = mailer.outbox.filter(m => m.to === 'verify.me@documind.test').pop();
    expect(mail.subject).toMatch(/Confirm your email/);
    const { rows: [row] } = await pool.query("SELECT token_hash FROM email_verifications WHERE email = 'verify.me@documind.test'");
    const token = latestVerificationToken('verify.me@documind.test');
    expect(row.token_hash).not.toContain(token); // only the hash is stored

    const ok = await verify(token);
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual({ verified: true, created: true });
    expect(ok.headers['set-cookie']).toBeUndefined(); // no session from the link
    expect((await login('verify.me@documind.test', 'Password123!')).status).toBe(200);
  });

  test('a link works once; unknown, malformed and expired links get the same 400', async () => {
    await register({ email: 'once@documind.test', password: 'Password123!' });
    const token = latestVerificationToken('once@documind.test');
    expect((await verify(token)).status).toBe(200);
    expect((await verify(token)).status).toBe(400);
    expect((await verify('A'.repeat(43))).status).toBe(400);
    expect((await verify('../etc')).status).toBe(400);
    expect((await supertest(app).post('/api/auth/verify-email').send({})).status).toBe(400);

    await register({ email: 'late@documind.test', password: 'Password123!' });
    await pool.query("UPDATE email_verifications SET expires_at = now() - interval '1 minute' WHERE email = 'late@documind.test'");
    const late = await verify(latestVerificationToken('late@documind.test'));
    expect(late.status).toBe(400);
    expect(late.body.message).toBe('This verification link is invalid or has expired.');
    expect(await usersWith('late@documind.test')).toBe(0);
  });

  test('pre-registration takeover is blocked: a password sent at sign-up is never used (SEC-02)', async () => {
    // The attacker signs up with the victim's address and their own password; the victim, who
    // holds the mailbox, uses that (indistinguishable) link and chooses their own password.
    await register({ email: 'victim@documind.test', password: 'AttackerPass1!' });
    const attackerRequestedToken = latestVerificationToken('victim@documind.test');
    const { rows } = await pool.query("SELECT password_hash FROM email_verifications WHERE email = 'victim@documind.test'");
    expect(rows.every(r => r.password_hash === null)).toBe(true); // nothing to inherit

    expect((await verify(attackerRequestedToken, 'VictimPass1!')).status).toBe(200);
    expect((await login('victim@documind.test', 'AttackerPass1!')).status).toBe(401);
    expect((await login('victim@documind.test', 'VictimPass1!')).status).toBe(200);
  });

  test('a link needs a valid password; a rejected password does not use the link up', async () => {
    await register({ email: 'pw@documind.test' });
    const token = latestVerificationToken('pw@documind.test');
    const short = await verify(token, 'short');
    expect(short.status).toBe(400);
    expect(short.body.message).toMatch(/at least 8/);
    expect((await supertest(app).post('/api/auth/verify-email').send({ token })).status).toBe(400);
    expect(await usersWith('pw@documind.test')).toBe(0);
    expect((await verify(token, 'LongEnough1!')).status).toBe(200);
    expect((await login('pw@documind.test', 'LongEnough1!')).status).toBe(200);
  });

  test('a flood of sign-ups by someone else cannot lock the owner out: any open link works', async () => {
    for (let i = 0; i < MAX_PENDING_PER_EMAIL; i += 1) await register({ email: 'locked@documind.test', password: 'Attacker123!' });
    await register({ email: 'locked@documind.test' }); // the owner: at the cap, no new mail
    const token = latestVerificationToken('locked@documind.test'); // any link already in the mailbox
    expect((await verify(token, 'OwnerChoice1!')).status).toBe(200);
    expect((await login('locked@documind.test', 'OwnerChoice1!')).status).toBe(200);
  });

  test('an existing address gets a notice email, not a link, and the same response', async () => {
    const before = mailer.outbox.length;
    const res = await register({ email: `${'p52_admin'}@documind.test`, password: 'Whatever123!' });
    expect(res.status).toBe(202);
    const sent = mailer.outbox.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toMatch(/already|tried/i);
    expect(sent[0].text).not.toMatch(/verify-email#token=/);
  });

  // Audit SEC-09: notices to an existing address are capped per day
  test('at most 3 existing-account notices per address per day; then the same 202 without mail', async () => {
    const email = 'p52_admin@documind.test';
    for (let i = 0; i < 3; i += 1) {
      const before = mailer.outbox.length;
      expect((await register({ email, password: 'Whatever123!' })).status).toBe(202);
      expect(mailer.outbox.length).toBe(before + 1);
    }
    const before = mailer.outbox.length;
    const res = await register({ email, password: 'Whatever123!' });
    expect(res.status).toBe(202);
    expect(mailer.outbox.length).toBe(before);
  });

  test(`at most ${MAX_PENDING_PER_EMAIL} open links per address; further sign-ups send no mail`, async () => {
    for (let i = 0; i < MAX_PENDING_PER_EMAIL; i += 1) await register({ email: 'flood@documind.test', password: 'Password123!' });
    const before = mailer.outbox.length;
    const res = await register({ email: 'flood@documind.test', password: 'Password123!' });
    expect(res.status).toBe(202);
    expect(mailer.outbox.length).toBe(before);
  });

  test('email disabled → 503 for every address (Google sign-in is unaffected)', async () => {
    const saved = env.EMAIL_PROVIDER;
    env.EMAIL_PROVIDER = 'disabled';
    try {
      const fresh = await register({ email: 'nomail@documind.test', password: 'Password123!' });
      const existing = await register({ email: 'p52_admin@documind.test', password: 'Password123!' });
      expect([fresh.status, existing.status]).toEqual([503, 503]);
      expect(fresh.body.message).toBe(existing.body.message);
    } finally {
      env.EMAIL_PROVIDER = saved;
    }
  });
});

describe('MailerSend provider (fetch mocked; no email leaves the process)', () => {
  const KEY = 'mlsn.test_key_not_real';
  const accepted = () => new Response(null, { status: 202, headers: { 'x-message-id': '5e42957d51f1d94a1070a733' } });
  let saved;
  let fetchSpy;
  let logSpy;
  let warnSpy;
  const sendFailures = () => logSpy.mock.calls.filter(c => c[0] === 'Email send failed').map(c => c[1]);
  beforeEach(() => {
    saved = { p: env.EMAIL_PROVIDER, k: env.MAILERSEND_API_KEY, f: env.EMAIL_FROM_ADDRESS, n: env.EMAIL_FROM_NAME };
    Object.assign(env, { EMAIL_PROVIDER: 'mailersend', MAILERSEND_API_KEY: KEY, EMAIL_FROM_ADDRESS: 'noreply@documind.test', EMAIL_FROM_NAME: 'DocuMind' });
    fetchSpy = jest.spyOn(global, 'fetch');
    logSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    fetchSpy.mockRestore();
    logSpy.mockRestore();
    warnSpy.mockRestore();
    Object.assign(env, { EMAIL_PROVIDER: saved.p, MAILERSEND_API_KEY: saved.k, EMAIL_FROM_ADDRESS: saved.f, EMAIL_FROM_NAME: saved.n });
  });

  test('sends through the MailerSend API (202, empty body); the emailed link verifies the account', async () => {
    fetchSpy.mockResolvedValueOnce(accepted());
    const res = await register({ email: 'ms1@documind.test', password: 'Password123!' });
    expect(res.status).toBe(202);
    expect(res.body.data).toEqual(expect.objectContaining({ verificationRequired: true }));

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://api.mailersend.com/v1/email');
    expect(init.method).toBe('POST');
    expect(init.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(init.headers['content-type']).toBe('application/json');
    expect(init.signal).toBeDefined(); // timeout
    const body = JSON.parse(init.body);
    expect(body).toEqual({
      from: { email: 'noreply@documind.test', name: 'DocuMind' }, to: [{ email: 'ms1@documind.test' }],
      subject: 'Confirm your email for DocuMind', text: expect.any(String), html: expect.any(String),
    });
    const token = /verify-email#token=([A-Za-z0-9_-]{43})/.exec(body.text)[1];
    expect(body.html).toContain(`verify-email#token=${token}`);
    expect((await verify(token)).status).toBe(200);
    expect((await login('ms1@documind.test', 'Password123!')).status).toBe(200);
    expect(sendFailures()).toEqual([]);
  });

  test('existing address: notice email through MailerSend, same 202, no link', async () => {
    fetchSpy.mockResolvedValueOnce(accepted());
    const res = await register({ email: 'p52_admin@documind.test', password: 'Whatever123!' });
    expect(res.status).toBe(202);
    const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(body.to).toEqual([{ email: 'p52_admin@documind.test' }]);
    expect(body.text).not.toMatch(/verify-email#token=/);
  });

  test('provider rejection (422 unverified domain) → 503 without detail; only status and codes logged', async () => {
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'The given data was invalid.',
      errors: { 'from.email': ['The from.email domain must be verified in your account to send emails. #MS42207'],
        'to.0.email': ['ms2@documind.test is not allowed. #MS42225'] } }), { status: 422 }));
    const failed = await register({ email: 'ms2@documind.test', password: 'Password123!' });
    expect(failed.status).toBe(503);
    expect(failed.text).not.toMatch(/mlsn|mailersend|MS422|verified in your account/i);
    expect(sendFailures()).toEqual([{ provider: 'mailersend', reason: 'provider_error', status: 422, codes: ['MS42207', 'MS42225'] }]);
    expect(JSON.stringify(logSpy.mock.calls)).not.toMatch(/mlsn\.test_key|ms2@|noreply@/);
  });

  test('202 with every recipient suppressed → 503; paused sending is accepted with a warning', async () => {
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'There are some warnings for your request.',
      warnings: [{ type: 'ALL_SUPPRESSED', warning: 'None of the recipients were sent this email.', recipients: [{ email: 'ms3@documind.test' }] }] }), { status: 202 }))
      .mockResolvedValueOnce(new Response(null, { status: 202, headers: { 'x-send-paused': 'true' } }));
    expect((await register({ email: 'ms3@documind.test', password: 'Password123!' })).status).toBe(503);
    expect(sendFailures()).toEqual([{ provider: 'mailersend', reason: 'provider_error', status: 202, codes: ['ALL_SUPPRESSED'] }]);
    expect((await register({ email: 'ms4@documind.test', password: 'Password123!' })).status).toBe(202);
    expect(warnSpy).toHaveBeenCalledWith('Email accepted but sending is paused on the MailerSend account', { provider: 'mailersend' });
    expect(JSON.stringify([logSpy.mock.calls, warnSpy.mock.calls])).not.toMatch(/ms3@|ms4@/);
  });

  test('network failure, timeout, 429 and non-JSON 502 → 503', async () => {
    fetchSpy.mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))
      .mockResolvedValueOnce(new Response('{"message":"Too Many Attempts."}', { status: 429, headers: { 'retry-after': '60' } }))
      .mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status: 502 }));
    for (const email of ['ms5@documind.test', 'ms6@documind.test', 'ms7@documind.test', 'ms8@documind.test']) {
      expect((await register({ email, password: 'Password123!' })).status).toBe(503);
    }
    expect(sendFailures()).toEqual([
      { provider: 'mailersend', reason: 'provider_error' },
      { provider: 'mailersend', reason: 'timeout' },
      { provider: 'mailersend', reason: 'provider_error', status: 429, codes: undefined },
      { provider: 'mailersend', reason: 'provider_error', status: 502, codes: undefined },
    ]);
  });

  test('a failed send leaves no pending link, so failures never turn into a silent 202', async () => {
    const pending = async () => (await pool.query("SELECT count(*)::int n FROM email_verifications WHERE email = 'ms9@documind.test'")).rows[0].n;
    fetchSpy.mockResolvedValue(new Response('{"message":"x #MS42225"}', { status: 422 }));
    for (let i = 0; i < MAX_PENDING_PER_EMAIL + 1; i += 1) {
      expect((await register({ email: 'ms9@documind.test', password: 'Password123!' })).status).toBe(503);
    }
    expect(await pending()).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(MAX_PENDING_PER_EMAIL + 1); // every attempt really tried to send

    fetchSpy.mockReset().mockResolvedValueOnce(accepted());
    expect((await register({ email: 'ms9@documind.test', password: 'Password123!' })).status).toBe(202);
    expect(await pending()).toBe(1);
    const token = /verify-email#token=([A-Za-z0-9_-]{43})/.exec(JSON.parse(fetchSpy.mock.calls[0][1].body).text)[1];
    expect((await verify(token)).status).toBe(200);
  });
});

describe('email configuration validation', () => {
  const load = (overrides) => {
    const savedEnv = {};
    for (const k of Object.keys(overrides)) savedEnv[k] = process.env[k];
    const exit = jest.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit ${code}`); });
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [k, v] of Object.entries(overrides)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      let loaded;
      jest.isolateModules(() => { loaded = require('../../src/config/env'); });
      return loaded;
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      exit.mockRestore();
      err.mockRestore();
    }
  };
  const ms = { EMAIL_PROVIDER: 'mailersend', MAILERSEND_API_KEY: 'mlsn.test_key_not_real', EMAIL_FROM_ADDRESS: 'noreply@documind.test', APP_BASE_URL: 'http://localhost:5173' };

  test('mailersend needs its key, a sender and APP_BASE_URL; brevo and resend are no longer accepted', () => {
    expect(load(ms)).toMatchObject({ EMAIL_PROVIDER: 'mailersend', EMAIL_FROM_NAME: 'DocuMind' });
    expect(() => load({ ...ms, MAILERSEND_API_KEY: undefined })).toThrow('exit 1');
    expect(() => load({ ...ms, EMAIL_FROM_ADDRESS: undefined })).toThrow('exit 1');
    expect(() => load({ ...ms, EMAIL_FROM_ADDRESS: 'not-an-address' })).toThrow('exit 1');
    expect(() => load({ ...ms, APP_BASE_URL: undefined })).toThrow('exit 1');
    expect(() => load({ EMAIL_PROVIDER: 'brevo' })).toThrow('exit 1');
    expect(() => load({ EMAIL_PROVIDER: 'resend' })).toThrow('exit 1');
  });

  test('blank lines (as copied from .env.example) mean unset, not invalid', () => {
    const blank = load({ EMAIL_PROVIDER: '', MAILERSEND_API_KEY: '', EMAIL_FROM_ADDRESS: '', SHUTDOWN_TIMEOUT_MS: '' });
    expect(blank).toMatchObject({ EMAIL_PROVIDER: 'memory', SHUTDOWN_TIMEOUT_MS: 20000 }); // test default; not 0
    expect(blank.MAILERSEND_API_KEY).toBeUndefined();
    expect(blank.EMAIL_FROM_ADDRESS).toBeUndefined();
    expect(load({ SHUTDOWN_TIMEOUT_MS: '15000' }).SHUTDOWN_TIMEOUT_MS).toBe(15000);
    expect(() => load({ ...ms, MAILERSEND_API_KEY: '' })).toThrow('exit 1'); // blank key with mailersend
    expect(() => load({ EMAIL_PROVIDER: 'bogus' })).toThrow('exit 1');
  });

  test('sender name cannot break the From header', () => {
    expect(load({ ...ms, EMAIL_FROM_NAME: 'DocuMind Team' }).EMAIL_FROM_NAME).toBe('DocuMind Team');
    for (const bad of ['Evil <x@y.z>', 'A"B', 'A\r\nBcc: x@y.z']) {
      expect(() => load({ ...ms, EMAIL_FROM_NAME: bad })).toThrow('exit 1');
    }
  });
});

describe('M1: conversations are private to their creator', () => {
  let memberConv;
  beforeAll(async () => {
    const res = await api(org.users.member.token).post('/api/conversations').send({ title: 'Private notes' });
    memberConv = res.body.data.conversation.id;
  });

  test.each(['admin', 'viewer'])('%s cannot list, read, message, rename or delete a colleague\'s conversation', async (role) => {
    const as = api(org.users[role].token);
    const list = await as.get('/api/conversations');
    expect(list.status).toBe(200);
    expect(list.body.data.conversations.map(c => c.id)).not.toContain(memberConv);
    expect((await as.get(`/api/conversations/${memberConv}`)).status).toBe(404);
    expect((await as.get(`/api/conversations/${memberConv}/messages`)).status).toBe(404);
    expect((await as.post(`/api/conversations/${memberConv}/messages`).send({ content: 'planted' })).status).toBe(404);
    if (role === 'admin') {
      expect((await as.patch(`/api/conversations/${memberConv}`).send({ title: 'x' })).status).toBe(404);
      expect((await as.delete(`/api/conversations/${memberConv}`)).status).toBe(404);
    }
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1', [memberConv]);
    expect(rows[0].n).toBe(0);
  });

  test('the owner sees, renames and deletes their own conversation', async () => {
    const as = api(org.users.member.token);
    expect((await as.get('/api/conversations')).body.data.conversations.map(c => c.id)).toContain(memberConv);
    expect((await as.get(`/api/conversations/${memberConv}`)).status).toBe(200);
    expect((await as.patch(`/api/conversations/${memberConv}`).send({ title: 'Renamed' })).status).toBe(200);
    expect((await as.delete(`/api/conversations/${memberConv}`)).status).toBe(200);
  });
});

describe('M2: members join only through invitations', () => {
  const addByEmail = (email, role = 'member') =>
    api(org.users.admin.token).post(`/api/organizations/${org.orgId}/members`).send({ email, role });

  test('an existing account that is not a member gets the same 404 as an unknown address', async () => {
    await registerAndVerify(app, { email: 'outsider@documind.test', password: 'Password123!' });
    const outsider = await addByEmail('outsider@documind.test');
    const unknown = await addByEmail('nobody-at-all@documind.test');
    expect(outsider.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(outsider.body).toEqual(unknown.body);
    const { rows } = await pool.query(
      "SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = 'outsider@documind.test'");
    expect(rows).toHaveLength(0);
  });

  test('a removed member is not silently re-added', async () => {
    const res = await addByEmail('p52_removed@documind.test');
    expect(res.status).toBe(404);
    const { rows } = await pool.query('SELECT status FROM memberships WHERE user_id = $1', [org.users.removed.id]);
    expect(rows[0].status).toBe('removed');
  });

  test('an active member\'s role can still be changed (200, audited)', async () => {
    const res = await addByEmail('p52_viewer@documind.test', 'member');
    expect(res.status).toBe(200);
    expect(res.body.data.membership.role).toBe('member');
    await addByEmail('p52_viewer@documind.test', 'viewer');
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM audit_logs WHERE organization_id = $1 AND action = 'MEMBER_ROLE_CHANGE'", [org.orgId]);
    expect(rows[0].n).toBeGreaterThanOrEqual(2);
  });
});

describe('organization rename', () => {
  const rename = (token, body) => api(token).patch(`/api/organizations/${org.orgId}`).send(body);

  test('an admin renames; the slug is unchanged; ORG_UPDATE is audited', async () => {
    const res = await rename(org.users.admin.token, { name: '  Renamed Org  ' });
    expect(res.status).toBe(200);
    expect(res.body.data.organization).toMatchObject({ name: 'Renamed Org', slug: 'p52' });
    const { rows } = await pool.query(
      "SELECT metadata FROM audit_logs WHERE organization_id = $1 AND action = 'ORG_UPDATE'", [org.orgId]);
    expect(rows[0].metadata).toMatchObject({ previousName: 'Org p52', name: 'Renamed Org' });
  });

  test('members and viewers get 403; invalid or extra fields get 400', async () => {
    expect((await rename(org.users.member.token, { name: 'Nope' })).status).toBe(403);
    expect((await rename(org.users.viewer.token, { name: 'Nope' })).status).toBe(403);
    expect((await rename(org.users.admin.token, { name: 'x' })).status).toBe(400);
    expect((await rename(org.users.admin.token, { name: 'Valid name', slug: 'hijack' })).status).toBe(400);
    const { rows } = await pool.query('SELECT slug FROM organizations WHERE id = $1', [org.orgId]);
    expect(rows[0].slug).toBe('p52');
  });
});

describe('M3: upload/reprocess limit', () => {
  test(`more than ${env.DOCUMENT_INGEST_RATE_LIMIT} ingest requests per hour → 429 before the file is stored`, async () => {
    const redis = getRedisClient();
    const key = `ratelimit:ingest:${org.orgId}:${org.users.member.id}`;
    await redis.set(key, String(env.DOCUMENT_INGEST_RATE_LIMIT), { EX: 3600 });
    const pdf = await createTestPdf(['limit']);
    const res = await api(org.users.member.token).post('/api/documents').attach('file', pdf, 'limit.pdf');
    expect(res.status).toBe(429);
    const reprocess = await api(org.users.member.token).post('/api/documents/00000000-0000-4000-8000-000000000000/reprocess');
    expect(reprocess.status).toBe(429);
    const { rows } = await pool.query("SELECT 1 FROM documents WHERE original_name = 'limit.pdf'");
    expect(rows).toHaveLength(0);
  });
});
