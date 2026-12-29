require('dotenv').config();
const env = require('./config/env');
const logger = require('./observability/logger');
const { init: initMetrics } = require('./observability/metrics');

// Structured JSON logs for every log statement (including legacy console.* calls)
logger.configure({ service: 'documind-api', environment: env.NODE_ENV, level: env.LOG_LEVEL, format: env.LOG_FORMAT });
logger.captureConsole();
initMetrics({ service: 'documind-api' });

const app = require('./app');
const { pool } = require('./db');
const { getRedisClient } = require('./middleware/rate-limiter');
const { streamRegistry } = require('./sse/sse-session');

const minioService = require('./storage/minio.service');
const rabbitmqService = require('./queue/rabbitmq.service');
const qdrantService = require('./vector/qdrant.service');
const qdrantWarmer = require('./vector/qdrant-warmer');

const PORT = env.PORT;
const BUCKET_CHECK_TIMEOUT_MS = 10000;

let server;
let stopIdentityRetention = null;

/** Create the bucket when it is missing. Only warns on failure: uploads report their own error. */
async function checkBucket() {
  // Audit INF-10: a storage endpoint that accepts the connection but never answers is reported
  // instead of being waited for forever.
  let timer;
  try {
    await Promise.race([
      minioService.ensureBucketExists(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`bucket check timed out after ${BUCKET_CHECK_TIMEOUT_MS}ms`)), BUCKET_CHECK_TIMEOUT_MS);
      }),
    ]);
    console.log(`🪣 MinIO bucket "${env.MINIO_BUCKET}" ready.`);
  } catch (err) {
    console.error('⚠️ MinIO bucket initialization warning:', err.message);
  } finally {
    clearTimeout(timer);
  }
}

async function startServer() {
  // Audit INF-02: never serve against a database that lacks a migration this build ships with.
  // Exiting fails the deploy; the previous instance keeps serving until the migration is applied.
  try {
    await require('./db/schema-check').assertSchemaCurrentWithRetry(pool);
  } catch (err) {
    console.error('Refusing to start:', err.code === 'SCHEMA_BEHIND' ? err.message : `schema check failed (${err.code || err.message})`);
    await pool.end().catch(() => {});
    process.exit(1);
  }

  server = app.listen(PORT, () => {
    console.log(`🚀 DocuMind Server running in ${env.NODE_ENV} mode on port ${PORT}`);
  });
  // Not awaited: a visitor who woke the sleeping free-plan instance should not wait for storage.
  checkBucket();
  // Audit DB-03: purge expired sign-up links, reset links and refresh tokens.
  stopIdentityRetention = require('./auth/identity-retention').startIdentityRetention();
}

startServer();

let shuttingDown = false;

async function closeResources() {
  try {
    if (stopIdentityRetention) stopIdentityRetention();
    await pool.end();
    console.log('PostgreSQL pool closed.');
    const redisClient = getRedisClient();
    if (redisClient && redisClient.isOpen) {
      await redisClient.quit();
      console.log('Redis client closed.');
    }
    if (rabbitmqService.connection) {
      await rabbitmqService.close();
      console.log('RabbitMQ connection closed.');
    }
    await qdrantService.close();
  } catch (err) {
    console.error('Error during shutdown:', err);
  }
}

async function handleShutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`
${signal} signal received. Closing HTTP server and resources...`);

  // Hard upper bound so a stuck connection cannot block container stop past its grace period.
  const forceExit = setTimeout(() => {
    console.error(`Graceful shutdown exceeded ${env.SHUTDOWN_TIMEOUT_MS}ms; forcing exit.`);
    process.exit(1);
  }, env.SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  // Refuse new SSE streams and abort in-flight ones (upstream LLM requests are cancelled,
  // clients receive an SERVER_SHUTTING_DOWN error event) so server.close() can drain.
  qdrantWarmer.stop();
  const activeStreams = streamRegistry.activeCount();
  streamRegistry.beginShutdown();
  if (activeStreams > 0) {
    console.log(`Aborted ${activeStreams} active chat stream(s).`);
  }

  if (!server) {
    await closeResources();
    process.exit(exitCode);
  }

  // Stop accepting new connections; in-flight requests finish, idle keep-alive sockets are closed.
  server.close(async () => {
    console.log('HTTP server closed.');
    await closeResources();
    process.exit(exitCode);
  });
  if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
}

// Graceful Shutdown
process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));

// Audit BE-01: a bug must not end the process abruptly (killing every tenant's stream with no
// log line). Log it, then drain and exit non-zero through the normal shutdown path; the platform
// restarts the service.
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection; shutting down', { error: reason });
  handleShutdown('unhandledRejection', 1);
});
process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception; shutting down', { error: err });
  handleShutdown('uncaughtException', 1);
});
