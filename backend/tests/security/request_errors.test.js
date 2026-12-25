/**
 * Audit BE-04 / BE-05 / BE-03 (id part): client mistakes get a clear 4xx, never
 * "Something went wrong!" or a 500. Real app and database (documind_test).
 */
const express = require('express');
const supertest = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const AppError = require('../../src/utils/AppError');
const { createErrorHandler } = require('../../src/middleware/error-handler');
const h = require('../streaming/stream.helpers');

let org;
const as = () => h.requestWithAuth(org.users.admin.token, org.orgId);

beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('reqerr', ['admin']);
});
afterAll(async () => {
  await h.truncateAll();
  await require('../../src/queue/rabbitmq.service').close().catch(() => {});
  await pool.end();
});

describe('BE-04: unreadable request bodies', () => {
  test('malformed JSON: 400 with a clear message', async () => {
    const res = await supertest(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{"email": ');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ status: 'fail', message: 'The request is not valid JSON.' });
  });

  test('a body over the 1 MB limit: 413', async () => {
    const res = await supertest(app).post('/api/auth/login').set('Content-Type', 'application/json')
      .send(JSON.stringify({ email: 'a@b.c', padding: 'x'.repeat(1100 * 1024) }));
    expect(res.status).toBe(413);
    expect(res.body.message).toBe('The request is too large.');
  });

  test('an unsupported body charset: 415, not 500', async () => {
    const res = await supertest(app).post('/api/auth/login').set('Content-Type', 'application/json; charset=klingon').send('{}');
    expect(res.status).toBe(415);
    expect(res.body.message).toBe('The request content could not be read.');
  });
});

describe('BE-05: values longer than their column', () => {
  test('organization name over 255 / slug over 100 characters: 400 from validation', async () => {
    const longName = await as().post('/api/organizations').send({ name: 'n'.repeat(256), slug: 'long-name' });
    expect(longName.status).toBe(400);
    expect(longName.body.message).toMatch(/at most 255/);
    const longSlug = await as().post('/api/organizations').send({ name: 'Fine name', slug: 's'.repeat(101) });
    expect(longSlug.status).toBe(400);
    expect(longSlug.body.message).toMatch(/at most 100/);
  });

  test('member email over 254 characters: 400', async () => {
    const res = await as().post(`/api/organizations/${org.orgId}/members`).send({ email: `${'a'.repeat(250)}@x.io`, role: 'viewer' });
    expect(res.status).toBe(400);
  });

  test('SQLSTATE 22001 maps to 400; raw input errors reaching the handler too', async () => {
    expect(AppError.from(Object.assign(new Error('value too long'), { code: '22001' }))).toMatchObject({ statusCode: 400, message: 'A value is too long.' });
    const probe = express();
    probe.get('/long', (req, res, next) => next(Object.assign(new Error('value too long for type character varying(100)'), { code: '22001' })));
    probe.get('/id', (req, res, next) => next(Object.assign(new Error('invalid input syntax for type uuid: "x"'), { code: '22P02' })));
    probe.get('/other', (req, res, next) => next(new Error('boom')));
    probe.use(createErrorHandler({ developmentDiagnostics: false }));
    expect((await supertest(probe).get('/long')).body).toEqual({ status: 'fail', message: 'A value is too long.' });
    expect((await supertest(probe).get('/id')).status).toBe(400);
    const other = await supertest(probe).get('/other');
    expect(other.status).toBe(500);
    expect(other.body.message).toBe('Something went wrong!');
  });
});

describe('BE-03: malformed conversation ids', () => {
  test.each(['get', 'patch', 'delete'])('%s /api/conversations/not-a-uuid is a 4xx', async (method) => {
    const res = await supertest(app)[method]('/api/conversations/not-a-uuid')
      .set('Authorization', `Bearer ${org.users.admin.token}`).set('X-Organization-Id', org.orgId)
      .send({ title: 'x' });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});

describe('CORS preflight', () => {
  const env = require('../../src/config/env');
  const allowed = env.CORS_ORIGIN.split(',')[0].trim();
  const preflight = (origin) => supertest(app).options('/api/documents').set('Origin', origin)
    .set('Access-Control-Request-Method', 'GET').set('Access-Control-Request-Headers', 'x-organization-id');

  test('an allowed origin may cache the preflight for 2 hours', async () => {
    const res = await preflight(allowed);
    expect(res.status).toBe(204);
    expect(res.headers['access-control-max-age']).toBe('7200');
    expect(res.headers['access-control-allow-origin']).toBe(allowed);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  test('another origin is still not allowed', async () => {
    const res = await preflight('https://evil.example');
    expect(res.headers['access-control-allow-origin']).not.toBe('https://evil.example');
    expect(res.headers['access-control-allow-origin']).not.toBe('*');
  });
});
