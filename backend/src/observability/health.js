/**
 * Health endpoints (Step 13).
 *
 *   GET /health        — unchanged Step 4 contract (process is up)
 *   GET /health/live   — liveness: the process answers; never touches dependencies
 *   GET /health/ready  — readiness: required dependencies reachable within a timeout
 *
 * Responses expose only dependency names, up/down and latency — never hosts, URLs,
 * credentials, error text or tenant data. Failure details go to the (redacted) log.
 */

const express = require('express');
const env = require('../config/env');
const logger = require('./logger');
const { metrics: m, safe } = require('./metrics');

const startedAt = Date.now();

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`check timed out after ${ms}ms`);
      err.code = 'HEALTH_CHECK_TIMEOUT'; // lets callers tell a timeout from a dependency error
      reject(err);
    }, ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([Promise.resolve().then(() => promise), timeout]).finally(() => clearTimeout(timer));
}

const expectHealthy = (result) => {
  if (!result || result.status !== 'healthy') throw new Error((result && result.error) || 'unhealthy');
};

/**
 * Default dependency checks. Required ones (Postgres, schema) gate readiness; the others are optional (the rate limiter
 * fails open; chat/RAG report their own 503) -> "degraded".
 * Modules are loaded lazily so importing this file never opens connections.
 *
 * successCacheMs: a successful result of that check is reused for this long (failures never are,
 * beyond the router's short READY_CACHE_MS). Used for the remote services Render's ~4 s health
 * checks would otherwise call ~10,000 times a day each (B2 HeadBucket, Qdrant).
 */
const EXTERNAL_SUCCESS_CACHE_MS = 60000;

const DEFAULT_CHECKS = {
  postgres: { required: true, run: () => require('../db').pool.query('SELECT 1') },
  // Audit INF-02: every migration bundled with this build is applied (src/db/schema-check.js).
  schema: {
    required: true,
    successCacheMs: EXTERNAL_SUCCESS_CACHE_MS,
    run: () => require('../db/schema-check').assertSchemaCurrent(require('../db').pool),
  },
  redis: {
    required: false,
    run: async () => {
      const client = require('../middleware/rate-limiter').getRedisClient();
      if (!client.isReady) throw new Error('redis client not ready');
      await client.ping();
    },
  },
  // required: false — the API publishes via the transactional outbox (document.service.js) and
  // falls back gracefully when the broker is unreachable. The worker owns the persistent
  // RabbitMQ connection; on CloudAMQP free tier (1-connection limit) marking this required
  // would cause the API to return 503 on /health/ready whenever the worker holds the connection.
  rabbitmq: { required: false, run: () => require('../queue/rabbitmq.service').connect() },
  // Audit INF-03: B2 and Qdrant are not required. Sign-in, document lists and chat history work
  // without them; upload, download and search report their own errors. Down -> "degraded".
  minio: {
    required: false,
    successCacheMs: EXTERNAL_SUCCESS_CACHE_MS,
    run: async () => {
      const minio = require('../storage/minio.service');
      if (!(await minio.client.bucketExists(minio.defaultBucket))) throw new Error('bucket missing');
    },
  },
  qdrant: { required: false, successCacheMs: EXTERNAL_SUCCESS_CACHE_MS, run: async () => expectHealthy(await require('../vector/qdrant.service').healthCheck()) },
  // Audit INF-07: a stopped worker is otherwise invisible (it has no public endpoint). Down when
  // a runnable job has waited longer than WORKER_BACKLOG_ALERT_SECONDS (migration 026); the
  // number itself is not returned. Not required: the API itself works.
  worker_backlog: {
    required: false,
    successCacheMs: EXTERNAL_SUCCESS_CACHE_MS,
    run: async () => {
      const { rows: [r] } = await require('../db').pool.query('SELECT public.oldest_waiting_job_seconds() AS s');
      if (r.s > env.WORKER_BACKLOG_ALERT_SECONDS) throw new Error('worker backlog');
    },
  },
  // Optional: a Workers AI outage degrades chat/RAG/processing (they report their own errors) but
  // must not take the whole API out of rotation — auth, documents and history keep working.
  // Lightweight: verifies token + model availability via the models/search metadata endpoint
  // (no inference, no neurons) and is cached for CLOUDFLARE_HEALTH_CACHE_TTL_MS.
  cloudflare_ai: {
    required: false,
    run: async () => {
      const llm = require('../llm/llm.service');
      const embeddings = require('../embeddings/embedding.service');
      expectHealthy(await llm.client.healthCheck([llm.model, embeddings.model]));
    },
  },
};

/**
 * @param {Map} [successes] per-router memo of recent successful runs ({ at, latencyMs }) for checks
 *   with successCacheMs; a reused success makes no dependency call and records no metric.
 */
async function runChecks(checks, timeoutMs, successes = null) {
  const entries = await Promise.all(Object.entries(checks).map(async ([name, check]) => {
    const prior = successes && check.successCacheMs ? successes.get(name) : null;
    if (prior && Date.now() - prior.at < check.successCacheMs) {
      return [name, { status: 'up', required: check.required, latencyMs: prior.latencyMs }];
    }
    const start = Date.now();
    let up = true;
    try {
      await withTimeout(check.run(), timeoutMs);
    } catch (err) {
      up = false;
      logger.warn('Readiness check failed', { dependency: name, error: err });
    }
    const latencyMs = Date.now() - start;
    if (successes && check.successCacheMs) {
      if (up) successes.set(name, { at: Date.now(), latencyMs });
      else successes.delete(name);
    }
    safe(() => {
      m.dependencyUp.set({ dependency: name }, up ? 1 : 0);
      m.dependencyCheckDuration.observe({ dependency: name }, latencyMs / 1000);
    });
    return [name, { status: up ? 'up' : 'down', required: check.required, latencyMs }];
  }));
  return Object.fromEntries(entries);
}

// /health/ready is public (Render's health check needs it). Each run touches Postgres, B2 (a
// billed API call), Qdrant and RabbitMQ, so results are shared: concurrent requests wait for one
// run, and a finished run (failures included) is reused for READY_CACHE_MS. Anonymous floods can
// no longer fan out into dependency calls. Checks with successCacheMs additionally reuse a success
// for longer; a failure is re-checked after READY_CACHE_MS.
const READY_CACHE_MS = 5000;

function createHealthRouter({
  checks = DEFAULT_CHECKS,
  timeoutMs = env.HEALTH_CHECK_TIMEOUT_MS,
  cacheMs = checks === DEFAULT_CHECKS ? READY_CACHE_MS : 0,
} = {}) {
  const router = express.Router();
  let inflight = null;
  let cached = null; // { results, at }
  const successes = new Map();
  const readyResults = () => {
    if (cached && Date.now() - cached.at < cacheMs) return Promise.resolve(cached.results);
    if (!inflight) {
      inflight = runChecks(checks, timeoutMs, successes)
        .then((results) => { cached = { results, at: Date.now() }; return results; })
        .finally(() => { inflight = null; });
    }
    return inflight;
  };

  // Step 4 contract — kept byte-for-byte compatible.
  router.get('/', (req, res) => {
    res.status(200).json({
      status: 'healthy',
      timestamp: new Date().toISOString(),
      service: 'documind-api',
      environment: env.NODE_ENV,
    });
  });

  // Phase 5.9: which build is running (deployment verification). The commit is public
  // information about the code, never configuration: no environment values are returned.
  router.get('/version', (req, res) => {
    const raw = process.env.APP_GIT_COMMIT && process.env.APP_GIT_COMMIT !== 'unknown'
      ? process.env.APP_GIT_COMMIT
      : process.env.RENDER_GIT_COMMIT;
    const commit = typeof raw === 'string' && /^[0-9a-f]{7,40}$/i.test(raw) ? raw.toLowerCase() : null;
    res.status(200).json({
      service: 'documind-api',
      commit,
      shortCommit: commit ? commit.slice(0, 7) : null,
      node: process.versions.node,
    });
  });

  router.get('/live', (req, res) => {
    res.status(200).json({
      status: 'alive',
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      timestamp: new Date().toISOString(),
    });
  });

  router.get('/ready', async (req, res) => {
    const results = await readyResults();
    const requiredDown = Object.values(results).some(r => r.required && r.status === 'down');
    const optionalDown = Object.values(results).some(r => !r.required && r.status === 'down');
    const status = requiredDown ? 'not_ready' : optionalDown ? 'degraded' : 'ready';
    res.status(requiredDown ? 503 : 200).json({ status, timestamp: new Date().toISOString(), checks: results });
  });

  return router;
}

module.exports = { createHealthRouter, runChecks, withTimeout, DEFAULT_CHECKS, READY_CACHE_MS, EXTERNAL_SUCCESS_CACHE_MS };
