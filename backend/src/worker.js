// Must precede every module that loads src/db: selects WORKER_DATABASE_URL for this process.
process.env.DOCUMIND_PROCESS_ROLE = 'worker';
require('dotenv').config();
const env = require('./config/env');
const logger = require('./observability/logger');
const { init: initMetrics } = require('./observability/metrics');

logger.configure({ service: 'documind-worker', environment: env.NODE_ENV, level: env.LOG_LEVEL, format: env.LOG_FORMAT });
logger.captureConsole();
initMetrics({ service: 'documind-worker' });

const DocumentWorker = require('./workers/document.worker');
const rabbitmqService = require('./queue/rabbitmq.service');
const { pool } = require('./db');
const qdrantService = require('./vector/qdrant.service');
const { createWorkerServer } = require('./observability/worker-server');
const { createWorkerMaintenance } = require('./workers/maintenance-scheduler');

const worker = new DocumentWorker();

const observabilityServer = createWorkerServer({
  isConsuming: () => Boolean(worker.isRunning && rabbitmqService.channel),
  checkDb: () => pool.query('SELECT 1'),
});

// Phase 4.4 (R1/R2): outbox relay + stale-job sweep on one shared schedule
// (WORKER_MAINTENANCE_INTERVAL_MS), and immediately at startup and after every RabbitMQ reconnect.
const maintenance = createWorkerMaintenance();

let shuttingDown = false;
let restartTimer = null;
let consumerStartedOnce = false;

// Dependencies may still be starting (or restarting) — retry with capped exponential backoff
// instead of exiting, and re-subscribe if the RabbitMQ connection drops after startup.
async function startWithRetry(attempt = 1) {
  if (shuttingDown) return;
  try {
    await worker.start();
    // R1: catch up right away — republish events whose direct publish failed and recover
    // abandoned jobs — instead of waiting up to a whole maintenance interval.
    maintenance.runNow(consumerStartedOnce ? 'reconnect' : 'startup').catch(() => {});
    consumerStartedOnce = true;
    const { connection } = rabbitmqService;
    if (connection) {
      connection.once('close', () => {
        if (shuttingDown) return;
        logger.warn('RabbitMQ connection lost; worker will reconnect');
        worker.isRunning = false;
        worker.consumerTag = null;
        scheduleRestart(1);
      });
    }
  } catch (err) {
    worker.isRunning = false;
    await rabbitmqService.close().catch(() => {});
    scheduleRestart(attempt + 1, err);
  }
}

function scheduleRestart(attempt, err) {
  if (shuttingDown) return;
  const delayMs = Math.min(1000 * 2 ** Math.min(attempt - 1, 5), 30000);
  logger.warn('Worker dependencies unavailable; retrying', { attempt, delayMs, ...(err ? { error: err } : {}) });
  restartTimer = setTimeout(() => startWithRetry(attempt), delayMs);
}

async function run() {
  observabilityServer.listen(env.WORKER_METRICS_PORT, () => {
    logger.info('Worker metrics server listening', { port: env.WORKER_METRICS_PORT });
  });
  observabilityServer.on('error', (err) => {
    // Observability must not stop the worker (e.g. port already in use)
    logger.warn('Worker metrics server unavailable', { error: err });
  });

  await startWithRetry();

  // R2: one interval for both tasks — republish upload/reprocess events whose direct publish
  // never reached RabbitMQ, then requeue (via the outbox) or fail jobs abandoned by a dead worker.
  maintenance.start();
}

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (restartTimer) clearTimeout(restartTimer);
  const maintenanceStopped = maintenance.stop(); // no new runs; resolves when a running one ends
  logger.info('Worker shutdown requested', { signal });

  const forceExit = setTimeout(() => {
    logger.error('Worker shutdown timed out; forcing exit', { timeoutMs: env.SHUTDOWN_TIMEOUT_MS });
    process.exit(1);
  }, env.SHUTDOWN_TIMEOUT_MS + 5000);
  forceExit.unref();

  try {
    await worker.stop({ drainTimeoutMs: env.SHUTDOWN_TIMEOUT_MS });
    await maintenanceStopped; // let a running relay/sweep finish its transaction before pool.end()
    await pool.end();
    await qdrantService.close().catch(() => {});
    observabilityServer.close();
    logger.info('Worker stopped cleanly');
    process.exit(exitCode);
  } catch (err) {
    logger.error('Error during worker shutdown', { error: err });
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Audit BE-01: log a bug, then drain the current job and exit non-zero (Docker restarts the
// container) instead of dying abruptly with no log line.
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection; shutting down', { error: reason });
  shutdown('unhandledRejection', 1);
});
process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception; shutting down', { error: err });
  shutdown('uncaughtException', 1);
});

run();
