/**
 * Audit FE-15: GET /api/auth/google/status tells a signed-out visitor whether Google sign-in is
 * configured (so the sign-in page can hide the button). Public; returns only the flag.
 */
const supertest = require('supertest');
const app = require('../../src/app');
const env = require('../../src/config/env');
const { pool } = require('../../src/db');

const saved = env.GOOGLE_OAUTH_ENABLED;
afterEach(() => { env.GOOGLE_OAUTH_ENABLED = saved; });
afterAll(() => pool.end());

test.each([[true], [false]])('enabled=%s is reported without a session', async (enabled) => {
  env.GOOGLE_OAUTH_ENABLED = enabled;
  const res = await supertest(app).get('/api/auth/google/status');
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ status: 'success', data: { enabled } });
  expect(res.headers['cache-control']).toBe('public, max-age=300');
});
