const { Pool } = require('pg');
const env = require('../config/env');
const { metrics, safe, secondsSince } = require('../observability/metrics');
const logger = require('../observability/logger');
const jobPerf = require('../observability/job-perf');

/**
 * The worker process (src/worker.js sets DOCUMIND_PROCESS_ROLE=worker before loading this module)
 * connects with WORKER_DATABASE_URL when it is configured; everything else uses DATABASE_URL.
 * The chosen URL is never logged.
 */
function connectionStringFor(processRole, config) {
  if (processRole === 'worker' && config.WORKER_DATABASE_URL) return config.WORKER_DATABASE_URL;
  return config.DATABASE_URL;
}

/**
 * Phase 3.2 (H3): a bounded wait for a free connection (pg default 0 = wait forever), TCP
 * keep-alive so a connection that died silently (e.g. across a host suspend) is detected, and a
 * per-process application_name for pg_stat_activity. All client-side or standard startup
 * parameters; compatible with Render PostgreSQL and Neon (direct or pooled).
 */
/**
 * Phase 4.2: idle connections are closed after DB_POOL_IDLE_TIMEOUT_MS, or by role when unset.
 * The API keeps pg's own default (10 s). The worker keeps connections 30 s: its health check and
 * outbox relay run every 15 s, so with 10 s every one of them paid a fresh TLS connection
 * (~2 s to the remote database), which also made the 2 s readiness check flap.
 */
const DEFAULT_IDLE_TIMEOUT_MS = Object.freeze({ api: 10000, worker: 30000 });

function idleTimeoutFor(processRole, config) {
  if (Number.isInteger(config.DB_POOL_IDLE_TIMEOUT_MS)) return config.DB_POOL_IDLE_TIMEOUT_MS;
  return processRole === 'worker' ? DEFAULT_IDLE_TIMEOUT_MS.worker : DEFAULT_IDLE_TIMEOUT_MS.api;
}

function poolOptionsFor(processRole, config) {
  return {
    connectionString: connectionStringFor(processRole, config),
    max: config.DATABASE_POOL_MAX,
    connectionTimeoutMillis: config.DB_POOL_CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: idleTimeoutFor(processRole, config),
    keepAlive: true,
    keepAliveInitialDelayMillis: 30000,
    application_name: processRole === 'worker' ? 'documind-worker' : 'documind-api',
  };
}

const pool = new Pool(poolOptionsFor(process.env.DOCUMIND_PROCESS_ROLE, env));

// Low-cardinality operation label derived from the leading SQL keyword (never the SQL text).
const OPERATIONS = ['select', 'insert', 'update', 'delete', 'begin', 'commit', 'rollback', 'set', 'with'];
function sqlOperation(queryArg) {
  const text = typeof queryArg === 'string' ? queryArg : queryArg && queryArg.text;
  const match = /^\s*([a-z]+)/i.exec(text || '');
  const keyword = match ? match[1].toLowerCase() : '';
  return OPERATIONS.includes(keyword) ? keyword : 'other';
}

/**
 * Wrap a query function so promise-style calls are timed / error-counted.
 * Callback-style calls pass through untouched — pool.query itself uses client.query with a
 * callback internally, so each query is observed exactly once.
 */
function observeQuery(originalQuery) {
  return function observedQuery(...args) {
    const start = process.hrtime.bigint();
    const result = originalQuery.apply(this, args);
    if (!result || typeof result.then !== 'function') return result;
    const operation = sqlOperation(args[0]);
    // Per-job statement counter (worker): attributed to the job whose async context issued the
    // call, captured now — never a process-global counter. No store outside a job.
    const perf = jobPerf.current();
    safe(() => perf && perf.countStatement(operation));
    const addTime = () => safe(() => perf && perf.addStatementTime(process.hrtime.bigint() - start));
    return result.then(
      (value) => {
        safe(() => metrics.dbQueryDuration.observe({ operation }, secondsSince(start)));
        addTime();
        return value;
      },
      (err) => {
        safe(() => {
          metrics.dbQueryDuration.observe({ operation }, secondsSince(start));
          metrics.dbQueryErrors.inc({ operation });
        });
        addTime();
        throw err;
      },
    );
  };
}

// Checked-out-client connection errors must not crash the process either. pg-pool detaches its
// idle 'error' listener while a client is checked out, so a connection that dies mid-use (e.g.
// across a host suspend/resume) used to emit an unhandled 'error' and terminate Node. With this
// permanent listener the pending/next query rejects as usual (callers roll back or retry) and
// release() evicts the client, because pg-pool drops clients that are no longer queryable.
// Errors on idle clients are still reported once, by pool.on('error') below. A lost connection
// can emit twice (the server's FATAL message, then the socket close): report it once per client.
const CHECKED_OUT = Symbol('documind.pgClientCheckedOut');
const REPORTED = Symbol('documind.pgClientErrorReported');

function onClientError(client, err) {
  if (!client[CHECKED_OUT] || client[REPORTED]) return;
  client[REPORTED] = true;
  safe(() => metrics.dbQueryErrors.inc({ operation: 'connection' }));
  logger.error('PostgreSQL connection lost while in use', { error: err });
}

// pool.query(...) and queries on checked-out clients (transactions)
pool.query = observeQuery(pool.query);
pool.on('connect', (client) => {
  client.query = observeQuery(client.query);
  client.on('error', (err) => onClientError(client, err));
});
pool.on('acquire', (client) => { client[CHECKED_OUT] = true; });
pool.on('release', (_err, client) => { client[CHECKED_OUT] = false; });

// Idle-client errors (e.g. server restart) must not crash the process.
pool.on('error', (err) => {
  safe(() => metrics.dbQueryErrors.inc({ operation: 'connection' }));
  logger.error('PostgreSQL idle client error', { error: err });
});

module.exports = {
  query: (text, params) => pool.query(text, params),
  pool,
  sqlOperation,
  connectionStringFor,
  poolOptionsFor,
  DEFAULT_IDLE_TIMEOUT_MS,
};
