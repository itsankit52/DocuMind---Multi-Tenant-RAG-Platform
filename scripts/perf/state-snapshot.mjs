#!/usr/bin/env node
/**
 * Read-only state snapshot for before/after validation of a benchmark series.
 *   node scripts/perf/state-snapshot.mjs <out.json>
 * Captures: per-table row counts + cumulative insert/update/delete counters (documind, documind_test),
 * Redis keyspace sizes (INFO keyspace — counts only, no key reads), Docker container IDs/creation
 * times and volume names, MinIO bench-bucket object count, RabbitMQ bench queue depths, Qdrant
 * collection names, and git working-tree fingerprint. No secrets are written.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(path.join(ROOT, 'backend', 'package.json'));
const { Client } = require('pg');
const { createClient } = require('redis');
const Minio = require('minio');
const dev = require('dotenv').parse(readFileSync(path.join(ROOT, 'backend', '.env')));
const out = process.argv[2];
if (!out || existsSync(out)) { console.error('usage: state-snapshot.mjs <new-file.json>'); process.exit(2); }

const snap = { at: new Date().toISOString(), postgres: {} };
for (const db of ['documind', 'documind_test']) {
  const u = new URL(dev.DATABASE_URL);
  u.pathname = `/${db}`;
  const c = new Client({ connectionString: u.toString() });
  await c.connect();
  await c.query('BEGIN READ ONLY');
  const { rows } = await c.query(`SELECT relname, n_tup_ins::bigint ins, n_tup_upd::bigint upd, n_tup_del::bigint del FROM pg_stat_user_tables ORDER BY relname`);
  const tables = {};
  for (const r of rows) {
    const { rows: [n] } = await c.query(`SELECT count(*)::bigint n FROM public.${JSON.stringify(r.relname)}`);
    tables[r.relname] = { rows: Number(n.n), ins: Number(r.ins), upd: Number(r.upd), del: Number(r.del) };
  }
  await c.query('ROLLBACK');
  await c.end();
  snap.postgres[db] = tables;
}

const r = createClient({ url: 'redis://127.0.0.1:6380/15' });
await r.connect();
snap.redisKeyspace = (await r.info('keyspace')).split('\n').filter((l) => /^db\d+:/.test(l)).map((l) => l.trim());
await r.quit();

const { stdout: cs } = await run('docker', ['ps', '-a', '--filter', 'name=documind-', '--format', '{{.ID}}|{{.Names}}|{{.CreatedAt}}|{{.Status}}']);
snap.containers = cs.trim().split('\n').filter((l) => !/documind-prod-|prometheus|grafana|ollama/.test(l)).map((l) => l.replace(/\|Up .*$/, '|Up'));
const { stdout: vs } = await run('docker', ['volume', 'ls', '--format', '{{.Name}}']);
snap.volumes = vs.trim().split('\n');

const m = new Minio.Client({ endPoint: dev.MINIO_ENDPOINT, port: Number(dev.MINIO_PORT) || 9000, useSSL: dev.MINIO_USE_SSL === 'true', accessKey: dev.MINIO_ACCESS_KEY, secretKey: dev.MINIO_SECRET_KEY });
snap.minio = { buckets: (await m.listBuckets()).map((b) => b.name), benchObjects: await new Promise((res, rej) => { let n = 0; m.listObjectsV2('documind-bench-documents', '', true).on('data', () => { n += 1; }).on('end', () => res(n)).on('error', rej); }) };

const { stdout: q } = await run('docker', ['exec', 'documind-rabbitmq', 'rabbitmqctl', 'list_queues', 'name', 'messages', 'consumers', '--quiet']);
snap.rabbitmq = q.trim().split('\n').map((l) => l.trim().split(/\s+/).join(' ')).sort();
snap.qdrantCollections = (await (await fetch('http://127.0.0.1:6333/collections')).json()).result.collections.map((c) => c.name).sort();

const { stdout: st } = await run('git', ['-C', ROOT, 'status', '--porcelain']);
const { stdout: diff } = await run('git', ['-C', ROOT, 'diff', 'HEAD'], { maxBuffer: 64 << 20 });
const { stdout: head } = await run('git', ['-C', ROOT, 'rev-parse', 'HEAD']);
snap.git = { head: head.trim(), status: st.trim().split('\n'), trackedDiffSha256: createHash('sha256').update(diff).digest('hex') };
const { stdout: srcFiles } = await run('git', ['-C', ROOT, 'ls-files', '-s', 'backend/src', 'frontend/src']);
snap.git.sourceIndexSha256 = createHash('sha256').update(srcFiles).digest('hex');

writeFileSync(out, JSON.stringify(snap, null, 2));
console.log(`snapshot -> ${path.relative(ROOT, out)}`);
