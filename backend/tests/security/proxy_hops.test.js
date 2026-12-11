/**
 * Audit SEC-06: the API logs once how many X-Forwarded-For entries arrive, so TRUST_PROXY can be
 * set to Render's real hop count. Counts only; never addresses.
 */
const express = require('express');
const supertest = require('supertest');
const logger = require('../../src/observability/logger');
const { createProxyHopsProbe } = require('../../src/middleware/proxy-hops');

afterEach(() => jest.restoreAllMocks());

const appWith = (trustProxy) => express()
  .use(createProxyHopsProbe({ trustProxy }))
  .get('/x', (req, res) => res.json({ ok: true }));

test('logs the entry count and configured hops once, without any address', async () => {
  const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
  const app = appWith('1');
  await supertest(app).get('/x'); // no header: nothing to report yet
  expect(info).not.toHaveBeenCalled();

  await supertest(app).get('/x').set('X-Forwarded-For', '203.0.113.7, 198.51.100.2');
  await supertest(app).get('/x').set('X-Forwarded-For', '203.0.113.8');
  expect(info).toHaveBeenCalledTimes(1);
  expect(info).toHaveBeenCalledWith('proxy.hops.observed', { forwardedForEntries: 2, trustProxyHops: 1 });
  expect(JSON.stringify(info.mock.calls)).not.toMatch(/203\.0\.113|198\.51\.100/);
});

test('an unset TRUST_PROXY is reported as null', async () => {
  const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
  await supertest(appWith('')).get('/x').set('X-Forwarded-For', '203.0.113.7');
  expect(info).toHaveBeenCalledWith('proxy.hops.observed', { forwardedForEntries: 1, trustProxyHops: null });
});
