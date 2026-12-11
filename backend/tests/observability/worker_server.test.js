/**
 * Phase 4.2 — worker readiness server.
 *  - 200 "ready" when consuming and PostgreSQL answers; 503 on a database error, a database
 *    timeout, or a stopped consumer (unchanged contract).
 *  - The PostgreSQL check uses WORKER_READY_DB_TIMEOUT_MS (default 5000), not the API's
 *    HEALTH_CHECK_TIMEOUT_MS.
 *  - Readiness failures are logged at most once per interval, with safe fields only (no error
 *    message, host or connection details); other log lines are never suppressed.
 * No database, broker or network dependency: checkDb is a stub.
 */

const env = require('../../src/config/env');
const logger = require('../../src/observability/logger');
const {
  createWorkerServer, describeDbFailure, READY_FAILURE_LOG_INTERVAL_MS,
} = require('../../src/observability/worker-server');
const { captureLogs } = require('./obs.helpers');

const SECRET_MESSAGE = 'connect ECONNREFUSED 10.0.0.5:5432 postgres://admin:hunter2@db.internal:5432/prod';

const servers = [];
async function start(opts) {
  const server = createWorkerServer({ isConsuming: () => true, checkDb: async () => {}, ...opts });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (path = '/health/ready') => {
    const res = await fetch(base + path);
    return { status: res.status, body: await res.json() };
  };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

const failureLines = (lines) => lines.map((l) => JSON.parse(l)).filter((e) => e.message === 'Worker readiness check failed');
const errorWith = (message, props) => Object.assign(new Error(message), props);

describe('worker readiness configuration', () => {
  test('defaults: worker readiness DB timeout 5000 ms; API HEALTH_CHECK_TIMEOUT_MS unchanged (2000)', () => {
    expect(env.WORKER_READY_DB_TIMEOUT_MS).toBe(5000);
    expect(env.HEALTH_CHECK_TIMEOUT_MS).toBe(2000);
    expect(READY_FAILURE_LOG_INTERVAL_MS).toBe(60000);
  });
});

describe('GET /health/ready', () => {
  test('200 ready when consuming and PostgreSQL answers', async () => {
    const get = await start({});
    expect(await get()).toEqual({ status: 200, body: { status: 'ready', checks: { rabbitmq_consumer: 'up', postgres: 'up' } } });
  });

  test('503 when the database check fails', async () => {
    const get = await start({ checkDb: async () => { throw errorWith(SECRET_MESSAGE, { code: 'ECONNREFUSED' }); } });
    expect(await get()).toEqual({ status: 503, body: { status: 'not_ready', checks: { rabbitmq_consumer: 'up', postgres: 'down' } } });
  });

  test('503 when the database check exceeds the readiness timeout', async () => {
    const get = await start({ readyDbTimeoutMs: 50, checkDb: () => new Promise(() => {}) });
    const started = Date.now();
    const res = await get();
    expect(res.status).toBe(503);
    expect(res.body.checks.postgres).toBe('down');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('a database answer slower than 2 s but within the timeout counts as up (the Phase 4.2 case)', async () => {
    // Real timers, scaled down: the check takes 3x the old-style budget but fits the new one.
    // Audit CI-04: wide margin (was 300 ms) so a loaded machine does not turn 120 ms into a timeout
    const get = await start({ readyDbTimeoutMs: 1500, checkDb: () => new Promise((r) => setTimeout(r, 120)) });
    expect((await get()).status).toBe(200);
  });

  test('uses WORKER_READY_DB_TIMEOUT_MS by default, not HEALTH_CHECK_TIMEOUT_MS', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      // A database answer arriving after HEALTH_CHECK_TIMEOUT_MS (but before 5 s) is waited for.
      const server = createWorkerServer({
        isConsuming: () => true,
        checkDb: () => new Promise((resolve) => { setTimeout(resolve, env.HEALTH_CHECK_TIMEOUT_MS + 500); }),
      });
      let ended = null;
      const req = { url: '/health/ready', headers: {}, socket: {} };
      const res = {
        writeHead: (status) => { res.status = status; },
        end: (body) => { ended = { status: res.status, body: JSON.parse(body) }; },
      };
      server.emit('request', req, res);
      await jest.advanceTimersByTimeAsync(env.HEALTH_CHECK_TIMEOUT_MS + 100);
      expect(ended).toBeNull(); // the old 2 s budget would already have answered 503
      await jest.advanceTimersByTimeAsync(500);
      expect(ended).toEqual({ status: 200, body: { status: 'ready', checks: { rabbitmq_consumer: 'up', postgres: 'up' } } });
    } finally {
      jest.useRealTimers();
    }
  });

  test('503 when the consumer is not running, even with the database up', async () => {
    const get = await start({ isConsuming: () => false });
    expect(await get()).toEqual({ status: 503, body: { status: 'not_ready', checks: { rabbitmq_consumer: 'down', postgres: 'up' } } });
  });

  test('/health/live never runs the database check', async () => {
    const checkDb = jest.fn(async () => { throw new Error('down'); });
    const get = await start({ checkDb });
    expect(await get('/health/live')).toEqual({ status: 200, body: { status: 'alive' } });
    expect(checkDb).not.toHaveBeenCalled();
  });
});

describe('readiness failure logging', () => {
  test('logs safe fields only: reason, error class and code — never the message, host or URL', async () => {
    const get = await start({ checkDb: async () => { throw errorWith(SECRET_MESSAGE, { code: 'ECONNREFUSED' }); } });
    const lines = await captureLogs(() => get());
    const [entry, ...rest] = failureLines(lines);
    expect(rest).toHaveLength(0);
    expect(entry.level).toBe('warn');
    expect(entry.checks).toEqual({ rabbitmq_consumer: 'up', postgres: 'down' });
    expect(entry.postgres).toEqual({ reason: 'error', errorType: 'Error', errorCode: 'ECONNREFUSED' });
    expect(entry.suppressedSinceLastLog).toBe(0);
    const raw = lines.join('\n');
    for (const leak of ['hunter2', '10.0.0.5', 'db.internal', 'postgres://', 'admin:']) expect(raw).not.toContain(leak);
  });

  test('a timeout is reported as reason "timeout" without an error code', async () => {
    const get = await start({ readyDbTimeoutMs: 30, checkDb: () => new Promise(() => {}) });
    const [entry] = failureLines(await captureLogs(() => get()));
    expect(entry.postgres).toEqual({ reason: 'timeout', errorType: 'Error' });
  });

  test('a stopped consumer is logged without database fields', async () => {
    const get = await start({ isConsuming: () => false });
    const [entry] = failureLines(await captureLogs(() => get()));
    expect(entry.checks).toEqual({ rabbitmq_consumer: 'down', postgres: 'up' });
    expect(entry.postgres).toBeUndefined();
  });

  test('at most one log line per interval; the next one reports how many were suppressed', async () => {
    let t = 1_000_000;
    const get = await start({ now: () => t, checkDb: async () => { throw errorWith('x', { code: '57P01' }); } });
    const lines = await captureLogs(async () => {
      await get(); // logged
      t += 15000; await get(); // suppressed
      t += 15000; await get(); // suppressed
      t += 29999; await get(); // suppressed (59,999 ms after the first)
      t += 1; await get(); // 60,000 ms: logged, reports 3 suppressed
    });
    const entries = failureLines(lines);
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.suppressedSinceLastLog)).toEqual([0, 3]);
    expect(entries[1].postgres.errorCode).toBe('57P01');
  });

  test('successful checks are not logged and do not reset the rate limit', async () => {
    let t = 0;
    let fail = true;
    const get = await start({ now: () => t, checkDb: async () => { if (fail) throw new Error('down'); } });
    const lines = await captureLogs(async () => {
      await get(); // failure logged
      fail = false; t += 10000; await get(); // success: nothing logged
      fail = true; t += 10000; await get(); // within 60 s: suppressed
    });
    expect(failureLines(lines).map((e) => e.suppressedSinceLastLog)).toEqual([0]);
  });

  test('the rate limit never suppresses other worker log lines', async () => {
    let t = 0;
    const get = await start({ now: () => t, checkDb: async () => { throw new Error('down'); } });
    const lines = await captureLogs(async () => {
      await get();
      logger.error('unrelated worker error', { jobId: 'j1' });
      t += 1000; await get(); // suppressed readiness line
      logger.warn('another unrelated warning');
      logger.error('unrelated worker error', { jobId: 'j2' });
    });
    const messages = lines.map((l) => JSON.parse(l).message);
    expect(messages.filter((m) => m === 'Worker readiness check failed')).toHaveLength(1);
    expect(messages.filter((m) => m === 'unrelated worker error')).toHaveLength(2);
    expect(messages).toContain('another unrelated warning');
  });

  test('each server instance has its own rate limit', async () => {
    const failing = { checkDb: async () => { throw new Error('down'); } };
    const a = await start(failing);
    const b = await start(failing);
    const lines = await captureLogs(async () => { await a(); await b(); });
    expect(failureLines(lines)).toHaveLength(2);
  });
});

describe('describeDbFailure', () => {
  test('keeps only well-formed codes and class names', () => {
    expect(describeDbFailure(errorWith('m', { code: '28P01' }))).toEqual({ reason: 'error', errorType: 'Error', errorCode: '28P01' });
    expect(describeDbFailure(errorWith('m', { code: 'bad code with spaces: host=x' }))).toEqual({ reason: 'error', errorType: 'Error' });
    expect(describeDbFailure(errorWith('m', { code: 'HEALTH_CHECK_TIMEOUT' }))).toEqual({ reason: 'timeout', errorType: 'Error' });
    class DatabaseError extends Error {}
    const dbErr = new DatabaseError('m');
    dbErr.name = 'DatabaseError';
    expect(describeDbFailure(dbErr).errorType).toBe('DatabaseError');
    expect(describeDbFailure(undefined)).toEqual({ reason: 'error', errorType: 'Error' });
    expect(describeDbFailure('a string')).toEqual({ reason: 'error', errorType: 'Error' });
  });
});

describe('worker /metrics access (audit INF-10)', () => {
  const saved = { METRICS_ENABLED: env.METRICS_ENABLED, METRICS_TOKEN: env.METRICS_TOKEN };
  afterEach(() => Object.assign(env, saved));

  const scrape = async (headers) => {
    const server = createWorkerServer({ isConsuming: () => true, checkDb: async () => {} });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return (await fetch(`http://127.0.0.1:${server.address().port}/metrics`, { headers })).status;
  };

  test('without a token, a direct private client may scrape but a proxied request is refused', async () => {
    env.METRICS_ENABLED = true;
    env.METRICS_TOKEN = undefined;
    expect(await scrape({})).toBe(200);
    expect(await scrape({ 'X-Forwarded-For': '203.0.113.9' })).toBe(403);
    expect(await scrape({ Forwarded: 'for=203.0.113.9' })).toBe(403);
    expect(await scrape({ 'X-Real-IP': '203.0.113.9' })).toBe(403);
  });
});
