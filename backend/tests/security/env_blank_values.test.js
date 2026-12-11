/**
 * Audit BE-06: blank values copied from .env.example mean "use the default" for non-secret
 * settings; numbers must be numbers; a blank secret still fails.
 */
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

const EXAMPLE = dotenv.parse(fs.readFileSync(path.join(__dirname, '..', '..', '.env.example')));
// What the user must fill in themselves (secrets / connection strings); taken from the test env.
const REQUIRED = ['DATABASE_URL', 'REDIS_URL', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'];

/** Load src/config/env.js with exactly these variables (process.exit becomes a throw). */
function load(vars) {
  const saved = { ...process.env };
  const exit = jest.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit ${code}`); });
  const err = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, vars, { DOTENV_CONFIG_PATH: path.join(__dirname, 'no-such.env'), DOTENV_CONFIG_QUIET: 'true' });
    let loaded;
    jest.isolateModules(() => { loaded = require('../../src/config/env'); });
    return loaded;
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
    exit.mockRestore();
    err.mockRestore();
  }
}

const fromExample = (overrides = {}) => {
  const vars = { ...EXAMPLE, NODE_ENV: 'test' };
  for (const k of REQUIRED) vars[k] = process.env[k];
  return { ...vars, ...overrides };
};

test('.env.example with only the secrets filled in loads, and blanks become defaults', () => {
  expect(Object.values(EXAMPLE).some(v => v === '')).toBe(true); // the file does have blank lines
  const env = load(fromExample());
  expect(env.JWT_ACCESS_EXPIRATION).toBe('15m');
  expect(env.JWT_REFRESH_EXPIRATION).toBe('7d');
  expect(env.COOKIE_SAME_SITE).toBe('Strict');
  expect(env.PG_TENANT_SETTING).toBe('app.current_tenant');
  expect(env.MINIO_PORT).toBe(9000);
  expect(env.RABBITMQ_QUEUE).toBe('documind.document.process');
  expect(env.QDRANT_URL).toBe('http://localhost:6333');
  expect(env.METRICS_ENABLED).toBe(true);
  expect(env.MINIO_USE_SSL).toBe(false);
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'number') expect([k, Number.isFinite(v)]).toEqual([k, true]);
  }
});

test.each([
  ['PORT', 'abc'],
  ['MINIO_PORT', '90x'],
  ['RAG_SCORE_THRESHOLD', 'high'],
  ['CHAT_RATE_LIMIT', 'NaN'],
  ['MAX_FILE_SIZE_MB', '500'], // audit DOC-13: bounded (uploads are buffered in memory)
])('an invalid %s=%j stops startup (non-numbers used to become NaN)', (key, value) => {
  expect(() => load(fromExample({ [key]: value }))).toThrow('exit 1');
});

test('a blank secret still stops startup (never a development default)', () => {
  expect(() => load(fromExample({ JWT_REFRESH_SECRET: '' }))).toThrow('exit 1');
  expect(() => load(fromExample({ JWT_ACCESS_SECRET: '' }))).toThrow('exit 1');
});

test('explicit values are unchanged', () => {
  const env = load(fromExample({ PORT: '4000', COOKIE_SAME_SITE: 'None', RAG_SCORE_THRESHOLD: '0.35', JWT_ACCESS_EXPIRATION: '5m' }));
  expect(env).toMatchObject({ PORT: 4000, COOKIE_SAME_SITE: 'None', RAG_SCORE_THRESHOLD: 0.35, JWT_ACCESS_EXPIRATION: '5m' });
});
