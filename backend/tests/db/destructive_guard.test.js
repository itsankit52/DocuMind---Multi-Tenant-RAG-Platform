/**
 * Audit CI-03: the destructive test helpers protect themselves even if a run skipped the global
 * guard: truncateAll checks the database name, the storage bucket is a test bucket, and the
 * standalone Jest config only runs the database-free AI provider suites.
 */
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const h = require('../streaming/stream.helpers');

afterEach(() => jest.restoreAllMocks());
afterAll(() => pool.end());

test('truncateAll refuses a database whose name does not end in _test, and truncates nothing', async () => {
  const seen = [];
  jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
    seen.push(sql);
    return { rows: [{ name: 'documind' }] };
  });
  await expect(h.truncateAll()).rejects.toThrow('not a *_test database');
  expect(seen.some(sql => /TRUNCATE/i.test(sql))).toBe(false);
});

test('the suites use a test storage bucket', () => {
  expect(env.MINIO_BUCKET).toMatch(/test/i);
});

test('the standalone config only matches the two AI provider suites', () => {
  const config = require('../../jest.test.config');
  expect(config.testMatch.map(p => p.replace('<rootDir>/', '')).sort())
    .toEqual(['tests/ai/cloudflare_live.test.js', 'tests/ai/cloudflare_providers.test.js']);
});
