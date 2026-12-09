#!/usr/bin/env node
/**
 * Start ONLY the DocuMind API, isolated for benchmarking, with process-level env overrides.
 * Nothing is written to .env. Credentials are taken from backend/.env in memory only and are
 * never printed. Every isolated target is verified first; any mismatch aborts (exit 2).
 *
 *   node scripts/perf/start-bench-api.mjs            # verify + start (foreground)
 *   node scripts/perf/start-bench-api.mjs --verify   # verify only
 *
 * Targets: Postgres DB documind_test · Redis DB 15 · MinIO bucket documind-bench-documents ·
 * Qdrant collection documind_bench_chunks · RabbitMQ queues documind.bench.* · port 3100.
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BACKEND = path.join(ROOT, 'backend');
const require = createRequire(path.join(BACKEND, 'package.json'));
const dotenv = require('dotenv');
const { Client } = require('pg');
const { createClient } = require('redis');

const ISOLATED = {
  dbName: 'documind_test',
  redisUrl: 'redis://127.0.0.1:6380/15',
  MINIO_BUCKET: 'documind-bench-documents',
  QDRANT_COLLECTION: 'documind_bench_chunks',
  RABBITMQ_QUEUE: 'documind.bench.process',
  RABBITMQ_RETRY_QUEUE: 'documind.bench.process.retry',
  RABBITMQ_DLQ: 'documind.bench.process.dlq',
  RABBITMQ_EXCHANGE: 'documind.bench.exchange',
  PORT: '3100',
};

const fail = (msg) => { console.error(`ABORT: ${msg}`); process.exit(2); };
const dev = dotenv.parse(readFileSync(path.join(BACKEND, '.env')));

// documind_test on the SAME cluster as dev, same credentials, different database name
const dbUrl = new URL(dev.DATABASE_URL);
const devDbName = dbUrl.pathname.replace(/^\//, '');
dbUrl.pathname = `/${ISOLATED.dbName}`;

const env = {
  ...process.env,
  DATABASE_URL: dbUrl.toString(),
  REDIS_URL: ISOLATED.redisUrl,
  MINIO_BUCKET: ISOLATED.MINIO_BUCKET,
  QDRANT_COLLECTION: ISOLATED.QDRANT_COLLECTION,
  RABBITMQ_QUEUE: ISOLATED.RABBITMQ_QUEUE,
  RABBITMQ_RETRY_QUEUE: ISOLATED.RABBITMQ_RETRY_QUEUE,
  RABBITMQ_DLQ: ISOLATED.RABBITMQ_DLQ,
  RABBITMQ_EXCHANGE: ISOLATED.RABBITMQ_EXCHANGE,
  PORT: ISOLATED.PORT,
  METRICS_ENABLED: 'true',
  // Phase 5.2+: sign-up completes through the emailed link. The isolated API uses the development
  // "log" provider; its email lines are copied to BENCH_MAIL_LOG for bench-fixtures.mjs.
  EMAIL_PROVIDER: 'log',
};
export const BENCH_MAIL_LOG = path.join(os.tmpdir(), 'documind-bench-mail.log');
delete env.WORKER_DATABASE_URL; // API never uses it; avoid inheriting anything unexpected

async function verify() {
  const checks = [];
  // Names must differ from development
  for (const k of ['MINIO_BUCKET', 'QDRANT_COLLECTION', 'RABBITMQ_QUEUE', 'RABBITMQ_RETRY_QUEUE', 'RABBITMQ_DLQ', 'RABBITMQ_EXCHANGE']) {
    if (env[k] === (dev[k] || '')) fail(`${k} equals the development value`);
    if (!/bench/.test(env[k])) fail(`${k} is not a benchmark name`);
  }
  if (devDbName === ISOLATED.dbName) fail('development DATABASE_URL already names documind_test?');

  // PostgreSQL identity
  const pg = new Client({ connectionString: env.DATABASE_URL });
  await pg.connect();
  const { rows: [id] } = await pg.query(
    `SELECT current_database() AS db, current_user AS usr, current_setting('port') AS port,
            (SELECT system_identifier::text FROM pg_control_system()) AS cluster`);
  const { rows: [mig] } = await pg.query('SELECT count(*)::int AS n, max(filename) AS last FROM schema_migrations');
  await pg.end();
  if (id.db !== ISOLATED.dbName) fail(`connected to ${id.db}, expected ${ISOLATED.dbName}`);
  checks.push(`postgres: db=${id.db} user=${id.usr} cluster=${id.cluster} migrations=${mig.n} (${mig.last})`);

  // Redis DB 15
  const redis = createClient({ url: env.REDIS_URL });
  await redis.connect();
  const info = await redis.sendCommand(['CLIENT', 'INFO']);
  const keys = await redis.dbSize();
  await redis.quit();
  const dbMatch = /\bdb=(\d+)/.exec(info);
  if (!dbMatch || dbMatch[1] !== '15') fail(`redis selected db=${dbMatch?.[1]}, expected 15`);
  checks.push(`redis: db=${dbMatch[1]} keys=${keys}`);

  checks.push(`names: bucket=${env.MINIO_BUCKET} collection=${env.QDRANT_COLLECTION} queue=${env.RABBITMQ_QUEUE} exchange=${env.RABBITMQ_EXCHANGE} port=${env.PORT}`);
  return checks;
}

const checks = await verify().catch((e) => fail(`verification error: ${e.code || e.message}`));
checks.forEach((c) => console.log(`verified ${c}`));
if (process.argv.includes('--verify')) process.exit(0);

console.log(`starting isolated API on 127.0.0.1:${ISOLATED.PORT} (pid follows)`);
writeFileSync(BENCH_MAIL_LOG, '');
const child = spawn(process.execPath, ['src/server.js'], { cwd: BACKEND, env, stdio: ['inherit', 'pipe', 'inherit'] });
let pending = '';
child.stdout.on('data', (chunk) => {
  process.stdout.write(chunk);
  pending += chunk.toString('utf8');
  const lines = pending.split('\n');
  pending = lines.pop();
  for (const line of lines) {
    if (line.includes('Email (development log provider)')) appendFileSync(BENCH_MAIL_LOG, `${line}\n`);
  }
});
console.log(`api pid=${child.pid}`);
const stop = () => child.kill('SIGTERM');
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
child.on('exit', (code, sig) => { console.log(`api exited code=${code} signal=${sig}`); process.exit(code ?? 0); });
