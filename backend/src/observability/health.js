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
    timer = setTimeout(() => reject(new Error(`check timed out after ${ms}ms`)), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([Promise.resolve().then(() => promise), timeout]).finally(() => clearTimeout(timer));
}

const expectHealthy = (result) => {
  if (!result || result.status !== 'healthy') throw new Error((result && result.error) || 'unhealthy');
};

/**
 * Default dependency checks. Required ones gate readiness; Redis, RabbitMQ and Cloudflare Workers AI are optional (the rate limiter
 * fails open; chat/RAG report their own 503) -> "degraded".
 * Modules are loaded lazily so importing this file never opens connections.
 */
const DEFAULT_CHECKS = {
  postgres: { required: true, run: () => require('../db').pool.query('SELECT 1') },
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
  minio: {
    required: true,
    run: async () => {
      const minio = require('../storage/minio.service');
      if (!(await minio.client.bucketExists(minio.defaultBucket))) throw new Error('bucket missing');
    },
  },
  qdrant: { required: true, run: async () => expectHealthy(await require('../vector/qdrant.service').healthCheck()) },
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

async function runChecks(checks, timeoutMs) {
  const entries = await Promise.all(Object.entries(checks).map(async ([name, check]) => {
    const start = Date.now();
    let up = true;
    try {
      await withTimeout(check.run(), timeoutMs);
    } catch (err) {
      up = false;
      logger.warn('Readiness check failed', { dependency: name, error: err });
    }
    const latencyMs = Date.now() - start;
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
// run, and a finished run is reused for READY_CACHE_MS. Anonymous floods can no longer fan out
// into dependency calls.
const READY_CACHE_MS = 5000;

function createHealthRouter({
  checks = DEFAULT_CHECKS,
  timeoutMs = env.HEALTH_CHECK_TIMEOUT_MS,
  cacheMs = checks === DEFAULT_CHECKS ? READY_CACHE_MS : 0,
} = {}) {
  const router = express.Router();
  let inflight = null;
  let cached = null; // { results, at }
  const readyResults = () => {
    if (cached && Date.now() - cached.at < cacheMs) return Promise.resolve(cached.results);
    if (!inflight) {
      inflight = runChecks(checks, timeoutMs)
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

module.exports = { createHealthRouter, runChecks, withTimeout, DEFAULT_CHECKS, READY_CACHE_MS };
