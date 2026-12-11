/**
 * Audit SEC-10: a wrong password for an existing account must not wait for the LOGIN_FAILED
 * write, so it answers as fast as an unknown address. The event is still recorded.
 */
const supertest = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const securityEvents = require('../../src/auth/security-events');
const h = require('../streaming/stream.helpers');

let org;
const EMAIL = 'login-timing_admin@documind.test';
beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('login-timing', ['admin']);
});
afterAll(async () => {
  jest.restoreAllMocks();
  await h.truncateAll();
  await require('../../src/queue/rabbitmq.service').close().catch(() => {});
  await pool.end();
});

test('a wrong password answers without waiting for the event write', async () => {
  let release;
  const spy = jest.spyOn(securityEvents, 'record').mockImplementation(() => new Promise((r) => { release = r; }));
  const res = await Promise.race([
    supertest(app).post('/api/auth/login').send({ email: EMAIL, password: 'wrong-password-1' }),
    new Promise(r => setTimeout(() => r({ status: 'blocked' }), 5000)),
  ]);
  expect(res.status).toBe(401);
  expect(spy).toHaveBeenCalledWith(org.users.admin.id, 'LOGIN_FAILED', expect.any(Object));
  release();
  spy.mockRestore();
});

test('the event is still recorded', async () => {
  await supertest(app).post('/api/auth/login').send({ email: EMAIL, password: 'wrong-password-2' }).expect(401);
  let rows = [];
  for (let i = 0; i < 50 && rows.length === 0; i += 1) {
    ({ rows } = await pool.query("SELECT 1 FROM security_events WHERE user_id = $1 AND event = 'LOGIN_FAILED'", [org.users.admin.id]));
    if (!rows.length) await new Promise(r => setTimeout(r, 100));
  }
  expect(rows).toHaveLength(1);
});
