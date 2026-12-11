#!/usr/bin/env node
/**
 * Strict quiet-host + isolation readiness check (read-only). Exit 0 = all pass, 1 = fail.
 *
 *   node scripts/perf/readiness.mjs [--expect-bench-api] [--cpu-attempts N] [--json out.json]
 *
 * --expect-bench-api : port 3100 must be held by the isolated bench API (`node src/server.js`
 *                      answering /health/live); otherwise 3100 must be free.
 * CPU rule: 10 consecutive 1 s samples of \Processor(_Total)\% Processor Time, all < 25 %.
 * Retries the CPU window up to N times (default 5) with 30 s between attempts; never relaxes it.
 * Database checks use BEGIN READ ONLY + ROLLBACK. Redis: PING/DBSIZE on DB 15 only.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(path.join(ROOT, 'backend', 'package.json'));
const { Client } = require('pg');
const { createClient } = require('redis');
const dev = require('dotenv').parse(readFileSync(path.join(ROOT, 'backend', '.env')));
// Audit PERF-02: the expected schema is whatever backend/migrations ships (was a hardcoded 14)
const MIGRATIONS = readdirSync(path.join(ROOT, 'backend', 'migrations')).filter((f) => f.endsWith('.sql')).sort();
const F = JSON.parse(readFileSync(path.join(ROOT, 'docs', 'perf', 'fixtures.json'), 'utf8'));

const args = process.argv.slice(2);
const expectApi = args.includes('--expect-bench-api');
const cpuAttempts = Number(args[args.indexOf('--cpu-attempts') + 1]) || 5;
const jsonOut = args.includes('--json') ? args[args.indexOf('--json') + 1] : null;
const CLUSTER = '7710504457115926562';
const CONTAINERS = ['documind-postgres', 'documind-redis', 'documind-rabbitmq', 'documind-minio', 'documind-qdrant'];
const rows = [];
const add = (check, expected, actual, ok) => rows.push({ check, expected, actual, status: ok ? 'PASS' : 'FAIL' });
// `; exit 0`: Get-NetTCPConnection exits 1 when nothing matches, which is a valid (empty) answer.
const ps = async (cmd) => (await run('powershell', ['-NoProfile', '-Command', `${cmd}; exit 0`], { maxBuffer: 1 << 20 })).stdout.trim();

// 1. Ports
const listen = await ps("Get-NetTCPConnection -LocalPort 3000,3100,5173,9464 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { \"$($_.LocalPort):$($_.OwningProcess)\" }");
const held = listen ? listen.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
const others = held.filter((h) => !h.startsWith('3100:'));
const on3100 = held.filter((h) => h.startsWith('3100:'));
let apiOk = true;
let apiNote = 'free';
if (on3100.length) {
  const pid = on3100[0].split(':')[1];
  const cmd = await ps(`(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`);
  const live = await fetch('http://127.0.0.1:3100/health/live').then((r) => r.status).catch(() => 0);
  apiOk = expectApi && /src\/server\.js/.test(cmd) && live === 200;
  apiNote = `bench API pid ${pid} (live ${live})`;
} else if (expectApi) { apiOk = false; apiNote = 'bench API NOT running'; }
add('Required ports', `3000/5173/9464 free; 3100 ${expectApi ? 'bench API only' : 'free'}`,
  `${others.length ? `occupied: ${others.join(', ')}` : '3000/5173/9464 free'}; 3100 ${apiNote}`, !others.length && apiOk);

// 2. Background processes
// $PID excludes this checking PowerShell, whose own command line contains the pattern text.
const procs = await ps("@(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID } | Where-Object { $_.CommandLine -match 'nodemon|src/worker\\.js|vite' -or $_.CommandLine -match '(npm-cli\\.js|npx-cli\\.js|pnpm|yarn)(\\.js|\\.cjs)?\"?\\s+(install|i|ci|add|update)\\b' }).Count");
add('Background processes', 'no nodemon/worker/Vite/installers', `${procs} found`, procs === '0');

// 3. CPU
let samples = [];
let cpuOk = false;
let attempt = 0;
for (attempt = 1; attempt <= cpuAttempts; attempt += 1) {
  const out = await ps("(Get-Counter '\\Processor(_Total)\\% Processor Time' -SampleInterval 1 -MaxSamples 10).CounterSamples | ForEach-Object { [math]::Round($_.CookedValue,1) }");
  samples = out.split(/\r?\n/).map(Number);
  cpuOk = samples.length === 10 && samples.every((s) => s < 25);
  if (cpuOk || attempt === cpuAttempts) break;
  await new Promise((r) => setTimeout(r, 30000));
}
add('CPU', '< 25 % for 10 consecutive 1 s samples', `attempt ${attempt}/${cpuAttempts}: ${samples.join(', ')}`, cpuOk);

// 4. RAM
const availMB = Math.round(Number(await ps('(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory')) / 1024);
add('Available RAM', '>= 600 MB', `${availMB} MB`, availMB >= 600);

// 5. Docker
const { stdout: dps } = await run('docker', ['ps', '--filter', 'name=documind-', '--format', '{{.Names}}|{{.Status}}']);
const status = Object.fromEntries(dps.trim().split('\n').filter(Boolean).map((l) => l.split('|')));
const unhealthy = CONTAINERS.filter((c) => !/\(healthy\)/.test(status[c] || ''));
add('Docker containers', 'all 5 healthy', unhealthy.length ? `not healthy: ${unhealthy.join(', ')}` : '5/5 healthy', !unhealthy.length);

// 6-8. PostgreSQL / benchmark DB / fixtures (read-only)
const url = new URL(dev.DATABASE_URL);
url.pathname = '/documind_test';
let pgOk = false; let dbOk = false; let fxOk = false; let pgNote = ''; let dbNote = ''; let fxNote = '';
try {
  const c = new Client({ connectionString: url.toString() });
  await c.connect();
  await c.query('BEGIN READ ONLY');
  const { rows: [i] } = await c.query("SELECT current_database() db, (SELECT system_identifier::text FROM pg_control_system()) cl, pg_is_in_recovery() rec");
  const { rows: [m] } = await c.query('SELECT count(*)::int n, max(filename) last FROM schema_migrations');
  const { rows: [fx] } = await c.query(
    `SELECT (SELECT count(*) FROM organizations WHERE id = $1 AND slug = 'documind-bench')::int org,
            (SELECT count(*) FROM users WHERE email LIKE '%@documind-bench.test')::int users,
            (SELECT count(*) FROM documents WHERE id = $2 AND organization_id = $1)::int doc,
            (SELECT count(*) FROM conversations WHERE id = $3 AND organization_id = $1)::int conv`,
    [F.organizationId, F.documentId, F.conversationId]);
  const { rows: [act] } = await c.query("SELECT count(*)::int n FROM pg_stat_activity WHERE datname = 'documind_test' AND pid <> pg_backend_pid() AND state = 'active'");
  await c.query('ROLLBACK');
  await c.end();
  pgOk = i.cl === CLUSTER && !i.rec;
  pgNote = `cluster ${i.cl}, in recovery ${i.rec}`;
  dbOk = i.db === 'documind_test' && m.n === MIGRATIONS.length && m.last === MIGRATIONS[MIGRATIONS.length - 1] && act.n === 0;
  dbNote = `${i.db}, ${m.n} migrations (${m.last}), other active sessions ${act.n}`;
  fxOk = fx.org === 1 && fx.users === 10 && fx.doc === 1 && fx.conv === 1;
  fxNote = `org ${fx.org}, users ${fx.users}, document ${fx.doc}, conversation ${fx.conv}`;
} catch (e) { pgNote = `error ${e.code || e.message}`; }
add('PostgreSQL', `healthy, cluster ${CLUSTER}`, pgNote, pgOk);
add('Benchmark database', `documind_test accessible, ${MIGRATIONS.length} migrations, idle`, dbNote, dbOk);
add('Benchmark fixtures', 'org + 10 users + document + conversation', fxNote, fxOk);

// 9. Redis DB 15
let rOk = false; let rNote = '';
try {
  const r = createClient({ url: 'redis://127.0.0.1:6380/15' });
  await r.connect();
  const info = await r.sendCommand(['CLIENT', 'INFO']);
  const db = /\bdb=(\d+)/.exec(info)?.[1];
  const keys = await r.dbSize();
  await r.quit();
  rOk = db === '15';
  rNote = `db=${db}, keys=${keys}`;
} catch (e) { rNote = `error ${e.code || e.message}`; }
add('Redis DB', '15', rNote, rOk);

const pass = rows.every((r) => r.status === 'PASS');
const result = { at: new Date().toISOString(), pass, availableRamMB: availMB, cpuSamples: samples, cpuAttempt: attempt, loadavgNote: os.platform(), rows };
console.log('| Check | Expected | Actual | Status |\n|---|---|---|---|');
for (const r of rows) console.log(`| ${r.check} | ${r.expected} | ${r.actual} | ${r.status} |`);
console.log(`READINESS ${pass ? 'PASS' : 'FAIL'}`);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(result, null, 2));
process.exit(pass ? 0 : 1);
