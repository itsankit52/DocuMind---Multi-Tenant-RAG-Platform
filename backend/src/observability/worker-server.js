/**
 * Worker observability server (Step 13).
 *
 * The document worker has no HTTP API, so it exposes a tiny server for Prometheus and probes:
 *   GET /metrics       — Prometheus text format (same protection rules as the API)
 *   GET /health/live   — process alive
 *   GET /health/ready  — consuming from RabbitMQ and PostgreSQL reachable
 *
 * Phase 4.2: the readiness PostgreSQL check has its own timeout (WORKER_READY_DB_TIMEOUT_MS,
 * default 5 s; the API keeps HEALTH_CHECK_TIMEOUT_MS), and readiness failures are logged at most
 * once per READY_FAILURE_LOG_INTERVAL_MS with safe fields only: dependency states, a reason
 * ('timeout' | 'error'), the error class and an error code (e.g. ECONNREFUSED, 57P01) — never
 * the error message, which can carry hosts or connection details. The rate limit applies to
 * this one log line only; every other worker log is unaffected.
 */

const http = require('http');
const env = require('../config/env');
const logger = require('./logger');
const { register, metrics: m, safe } = require('./metrics');
const { isPrivateAddress, tokenMatches } = require('./http');
const { withTimeout } = require('./health');

const READY_FAILURE_LOG_INTERVAL_MS = 60000;
const SAFE_TOKEN = /^[A-Za-z0-9_]{1,40}$/;

function send(res, status, body, contentType = 'application/json') {
  res.writeHead(status, { 'Content-Type': contentType });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

/** Safe, low-cardinality description of a failed database check (no message text). */
function describeDbFailure(err) {
  const code = err && typeof err.code === 'string' && SAFE_TOKEN.test(err.code) ? err.code : undefined;
  const name = err && typeof err.name === 'string' && SAFE_TOKEN.test(err.name) ? err.name : 'Error';
  return {
    reason: code === 'HEALTH_CHECK_TIMEOUT' ? 'timeout' : 'error',
    errorType: name,
    ...(code && code !== 'HEALTH_CHECK_TIMEOUT' ? { errorCode: code } : {}),
  };
}

/** Logs a readiness failure at most once per interval; counts the ones it suppressed. */
function createReadyFailureLogger({ intervalMs = READY_FAILURE_LOG_INTERVAL_MS, now = Date.now } = {}) {
  let lastLoggedAt = null;
  let suppressed = 0;
  return function logReadyFailure(fields) {
    const t = now();
    if (lastLoggedAt !== null && t - lastLoggedAt < intervalMs) {
      suppressed += 1;
      return false;
    }
    logger.warn('Worker readiness check failed', { ...fields, suppressedSinceLastLog: suppressed });
    lastLoggedAt = t;
    suppressed = 0;
    return true;
  };
}

/**
 * @param {object} opts
 * @param {() => boolean} opts.isConsuming    - worker is running with an open consumer channel
 * @param {() => Promise<void>} opts.checkDb  - throws when PostgreSQL is unreachable
 * @param {number} [opts.readyDbTimeoutMs]    - defaults to env.WORKER_READY_DB_TIMEOUT_MS
 * @param {number} [opts.failureLogIntervalMs]
 * @param {() => number} [opts.now]           - clock (tests)
 */
function createWorkerServer({
  isConsuming,
  checkDb,
  readyDbTimeoutMs = env.WORKER_READY_DB_TIMEOUT_MS,
  failureLogIntervalMs = READY_FAILURE_LOG_INTERVAL_MS,
  now = Date.now,
}) {
  const logReadyFailure = createReadyFailureLogger({ intervalMs: failureLogIntervalMs, now });

  return http.createServer(async (req, res) => {
    try {
      const path = (req.url || '').split('?')[0];
      safe(() => m.workerUp.set(isConsuming() ? 1 : 0));

      if (path === '/health/live') return send(res, 200, { status: 'alive' });

      if (path === '/health/ready') {
        let dbUp = true;
        let dbFailure = null;
        try {
          await withTimeout(checkDb(), readyDbTimeoutMs);
        } catch (err) {
          dbUp = false;
          dbFailure = describeDbFailure(err);
        }
        const consuming = isConsuming();
        const ready = consuming && dbUp;
        const checks = { rabbitmq_consumer: consuming ? 'up' : 'down', postgres: dbUp ? 'up' : 'down' };
        if (!ready) {
          safe(() => logReadyFailure({ checks, ...(dbFailure ? { postgres: dbFailure } : {}) }));
        }
        return send(res, ready ? 200 : 503, { status: ready ? 'ready' : 'not_ready', checks });
      }

      if (path === '/metrics') {
        if (!env.METRICS_ENABLED) return send(res, 404, { status: 'fail', message: 'Not found' });
        const allowed = env.METRICS_TOKEN
          ? tokenMatches(req.headers.authorization, env.METRICS_TOKEN)
          : isPrivateAddress(req.socket && req.socket.remoteAddress);
        if (!allowed) return send(res, 403, { status: 'fail', message: 'Forbidden' });
        return send(res, 200, await register.metrics(), register.contentType);
      }

      return send(res, 404, { status: 'fail', message: 'Not found' });
    } catch (err) {
      logger.error('Worker observability endpoint failed', { error: err });
      return send(res, 500, { status: 'error' });
    }
  });
}

module.exports = {
  createWorkerServer,
  createReadyFailureLogger,
  describeDbFailure,
  READY_FAILURE_LOG_INTERVAL_MS,
};
