#!/usr/bin/env node
/**
 * Baseline driver: runs api-baseline.k6.js once per endpoint group at a given VU level, with
 * resource monitoring, stop conditions and server-side counter deltas.
 *
 *   BENCH_SECRETS=<file outside repo> node scripts/perf/run-baseline.mjs <VUS> [group,group,...]
 *
 * Stop conditions (abort the running k6 and skip the remaining groups):
 *   available RAM < 300 MB · DB pool fully used (total = max and idle = 0) for >= 10 s ·
 *   a documind-* container not healthy · API /health/live failing twice · k6 thresholds
 *   (error rate > 5 %, p95 > 5 s) abort k6 itself.
 * Server-side numbers come from Prometheus counter/histogram DELTAS around each run; nothing
 * else hits port 3100 during a run, so the deltas belong to that group (warm-up excluded).
 */
import { spawn, execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASE = 'http://127.0.0.1:3100';
const VUS = Number(process.argv[2]);
const SECRETS = process.env.BENCH_SECRETS;
const POOL_MAX = 20; // DATABASE_POOL_MAX (default and dev .env value)
const DURATION = process.env.DURATION || '60s';
const COOLDOWN_MS = 15000;
const ORDER = ['health_live', 'org_my', 'health_ready', 'auth_me', 'org_members', 'doc_list', 'doc_get',
  'org_invitations', 'doc_processing', 'doc_download', 'conv_list', 'conv_get'];
const ROUTES = {
  health_live: '/health/live', health_ready: '/health/ready', auth_me: '/api/auth/me',
  org_my: '/api/organizations/my-organizations', org_members: '/api/organizations/:organizationId/members',
  org_invitations: '/api/organizations/:organizationId/invitations', doc_list: '/api/documents',
  doc_get: '/api/documents/:documentId', doc_processing: '/api/documents/:documentId/processing',
  doc_download: '/api/documents/:documentId/download', conv_list: '/api/conversations',
  conv_get: '/api/conversations/:conversationId',
};
const groups = process.argv[3] ? process.argv[3].split(',') : ORDER;
if (![1, 5, 10].includes(VUS) || !SECRETS) { console.error('usage: BENCH_SECRETS=... run-baseline.mjs 1|5|10 [groups]'); process.exit(2); }

const FIXTURES = path.join(ROOT, 'docs', 'perf', 'fixtures.json');
const F = JSON.parse(readFileSync(FIXTURES, 'utf8'));
const OUT_DIR = path.join(ROOT, 'docs', 'perf', 'results');
mkdirSync(OUT_DIR, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const MB = 1024 * 1024;

// ── Prometheus text parsing ────────────────────────────────────────────────
async function scrape() {
  const text = await (await fetch(`${BASE}/metrics`)).text();
  const out = [];
  for (const line of text.split('\n')) {
    const m = /^([a-z_:]+)(\{([^}]*)\})?\s+([-+0-9.eE]+|NaN)$/.exec(line);
    if (!m) continue;
    const labels = {};
    for (const [, k, v] of (m[3] || '').matchAll(/(\w+)="([^"]*)"/g)) labels[k] = v;
    out.push({ name: m[1], labels, value: Number(m[4]) });
  }
  return out;
}
const sum = (s, name, pred = () => true) => s.filter(x => x.name === name && pred(x.labels)).reduce((a, x) => a + x.value, 0);
const gauge = (s, name, state) => s.find(x => x.name === name && x.labels.state === state)?.value;

function serverDelta(before, after, group) {
  const route = (l) => l.route === ROUTES[group] && l.method === 'GET';
  const cnt = sum(after, 'http_request_duration_seconds_count', route) - sum(before, 'http_request_duration_seconds_count', route);
  const secs = sum(after, 'http_request_duration_seconds_sum', route) - sum(before, 'http_request_duration_seconds_sum', route);
  const byStatus = {};
  for (const x of after.filter(y => y.name === 'http_request_duration_seconds_count' && route(y.labels))) {
    const prev = before.find(y => y.name === x.name && y.labels.route === x.labels.route && y.labels.status_code === x.labels.status_code && y.labels.method === 'GET')?.value || 0;
    if (x.value - prev) byStatus[x.labels.status_code] = x.value - prev;
  }
  // bucket-based p95 (APPROXIMATE: upper bound of the bucket containing the 95th percentile)
  const buckets = after.filter(y => y.name === 'http_request_duration_seconds_bucket' && route(y.labels) && y.labels.status_code === '200')
    .map(y => ({ le: y.labels.le, v: y.value - (before.find(b => b.name === y.name && b.labels.route === y.labels.route && b.labels.le === y.labels.le && b.labels.status_code === '200' && b.labels.method === 'GET')?.value || 0) }));
  const agg = {};
  for (const b of buckets) agg[b.le] = (agg[b.le] || 0) + b.v;
  const les = Object.keys(agg).filter(k => k !== '+Inf').map(Number).sort((a, b) => a - b);
  const total = agg['+Inf'] || 0;
  const p95le = total ? les.find(le => agg[String(le)] >= 0.95 * total) : undefined;
  const ops = {};
  let qCount = 0;
  let qSecs = 0;
  for (const x of after.filter(y => y.name === 'db_query_duration_seconds_count')) {
    const d = x.value - (before.find(y => y.name === x.name && y.labels.operation === x.labels.operation)?.value || 0);
    if (d) { ops[x.labels.operation] = d; qCount += d; }
  }
  qSecs = sum(after, 'db_query_duration_seconds_sum') - sum(before, 'db_query_duration_seconds_sum');
  const dbErrors = sum(after, 'db_query_errors_total') - sum(before, 'db_query_errors_total');
  return {
    requests: cnt, byStatus,
    meanServerMs: cnt ? (secs / cnt) * 1000 : null,
    p95ServerBucketUpperBoundMs: p95le !== undefined ? p95le * 1000 : null,
    dbQueries: qCount, dbQueriesPerRequest: cnt ? qCount / cnt : null, dbQueriesByOperation: ops,
    dbTimePerRequestMs: cnt ? (qSecs / cnt) * 1000 : null, dbQueryErrors: dbErrors,
  };
}

// ── Resource sampling ──────────────────────────────────────────────────────
function cpuTimes() { return os.cpus().reduce((a, c) => { const t = c.times; a.idle += t.idle; a.total += t.user + t.nice + t.sys + t.idle + t.irq; return a; }, { idle: 0, total: 0 }); }
async function apiPid() {
  const { stdout } = await run('powershell', ['-NoProfile', '-Command', '(Get-NetTCPConnection -LocalPort 3100 -State Listen | Select-Object -First 1).OwningProcess']);
  return Number(stdout.trim());
}
async function procStats(pid) {
  const { stdout } = await run('powershell', ['-NoProfile', '-Command', `$p=Get-Process -Id ${pid}; "$($p.CPU) $($p.WorkingSet64) $($p.PrivateMemorySize64)"`]);
  const [cpu, ws, priv] = stdout.trim().split(/\s+/).map(Number);
  return { cpuSeconds: cpu, workingSetMB: ws / MB, privateMB: priv / MB };
}
async function dockerStats() {
  const { stdout } = await run('docker', ['stats', '--no-stream', '--format', '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}']);
  const { stdout: ps } = await run('docker', ['ps', '--filter', 'name=documind-', '--format', '{{.Names}}|{{.Status}}']);
  const toMB = (s) => { const m = /([\d.]+)\s*([KMG]i?B)/.exec(s); if (!m) return null; const f = { KiB: 1 / 1024, KB: 1 / 1000, MiB: 1, MB: 1, GiB: 1024, GB: 1000 }[m[2]]; return Number(m[1]) * f; };
  const stats = Object.fromEntries(stdout.trim().split('\n').map(l => { const [n, c, m] = l.split('|'); return [n, { cpuPct: parseFloat(c), memMB: toMB(m.split('/')[0]) }]; }));
  const unhealthy = ps.trim().split('\n').filter(l => !/\(healthy\)/.test(l)).map(l => l.split('|')[0]);
  return { stats, unhealthy };
}

async function snapshot(pid) {
  const [proc, docker] = await Promise.all([procStats(pid), dockerStats()]);
  return { t: Date.now(), availableRamMB: os.freemem() / MB, proc, docker };
}

// ── Run one group ──────────────────────────────────────────────────────────
async function refreshSessions() {
  await run(process.execPath, [path.join(ROOT, 'scripts', 'perf', 'bench-fixtures.mjs'), 'refresh'], { env: process.env });
}

async function warmUp(group, cookies) {
  const k6Paths = { org_members: `/api/organizations/${F.organizationId}/members`, org_invitations: `/api/organizations/${F.organizationId}/invitations?page=1&limit=10` };
  const p = { ...Object.fromEntries(Object.entries(ROUTES).map(([g, r]) => [g, r])), ...k6Paths,
    doc_list: '/api/documents?page=1&limit=50', conv_list: '/api/conversations?page=1&limit=50',
    doc_get: `/api/documents/${F.documentId}`, doc_processing: `/api/documents/${F.documentId}/processing`,
    doc_download: `/api/documents/${F.documentId}/download`, conv_get: `/api/conversations/${F.conversationId}` }[group];
  for (let i = 0; i < 10; i += 1) {
    const res = await fetch(BASE + p, { headers: { Cookie: cookies[i % cookies.length], 'X-Organization-Id': F.organizationId } });
    await res.arrayBuffer();
  }
}

async function runGroup(group, pid) {
  await refreshSessions();
  const cookies = JSON.parse(readFileSync(`${SECRETS}.k6.json`, 'utf8'));
  await warmUp(group, cookies);
  const pre = await snapshot(pid);
  if (pre.availableRamMB < 300) return { group, skipped: `available RAM ${pre.availableRamMB.toFixed(0)} MB < 300 MB before start` };
  if (pre.docker.unhealthy.length) return { group, skipped: `unhealthy containers: ${pre.docker.unhealthy.join(', ')}` };

  const summaryPath = path.join(OUT_DIR, `k6-${VUS}vu-${group}-${stamp}.json`);
  const before = await scrape();
  const cpu0 = cpuTimes();
  const k6 = spawn('k6', ['run', '--quiet', '--no-color', path.join(ROOT, 'scripts', 'perf', 'api-baseline.k6.js')], {
    env: { ...process.env, BASE, GROUP: group, VUS: String(VUS), DURATION, COOKIES: `${SECRETS}.k6.json`, FIXTURES, SUMMARY: summaryPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let k6log = '';
  k6.stdout.on('data', d => { k6log += d; });
  k6.stderr.on('data', d => { k6log += d; });
  const done = new Promise(r => k6.on('exit', (code) => r(code)));

  const samples = [];
  const pool = [];
  let stopReason = null;
  let poolFullSince = null;
  let liveFails = 0;
  let exited = false;
  done.then(() => { exited = true; });
  let lastHeavy = 0;
  while (!exited) {
    await sleep(1000);
    if (exited) break;
    try {
      const s = await scrape();
      const p = { t: Date.now(), total: gauge(s, 'db_pool_connections', 'total'), idle: gauge(s, 'db_pool_connections', 'idle'), waiting: gauge(s, 'db_pool_connections', 'waiting'), inFlight: sum(s, 'http_requests_in_flight') };
      pool.push(p);
      if (p.total >= POOL_MAX && p.idle === 0) { poolFullSince ??= p.t; if (p.t - poolFullSince >= 10000) stopReason = 'DB pool fully utilized for >= 10 s'; } else poolFullSince = null;
      liveFails = 0;
    } catch { liveFails += 1; if (liveFails >= 2) stopReason = 'API not responding (metrics/liveness failed twice)'; }
    if (os.freemem() / MB < 300) stopReason = `available RAM ${(os.freemem() / MB).toFixed(0)} MB < 300 MB`;
    if (Date.now() - lastHeavy >= 5000) {
      lastHeavy = Date.now();
      try {
        const snap = await snapshot(pid);
        samples.push(snap);
        if (snap.docker.unhealthy.length) stopReason = `unhealthy containers: ${snap.docker.unhealthy.join(', ')}`;
        if (snap.availableRamMB < 300) stopReason = `available RAM ${snap.availableRamMB.toFixed(0)} MB < 300 MB`;
      } catch (e) { stopReason = `API process not found (${e.message.slice(0, 60)})`; }
    }
    if (stopReason && !exited) { k6.kill(); break; }
  }
  const exitCode = await done;
  const cpu1 = cpuTimes();
  const after = await scrape().catch(() => null);
  const post = await snapshot(pid).catch(() => null);

  let k6summary = null;
  try { k6summary = JSON.parse(readFileSync(summaryPath, 'utf8')); } catch { /* aborted before summary */ }
  const m = k6summary?.metrics || {};
  const dur = m.http_req_duration?.values || {};
  const result = {
    group, vus: VUS, model: ['org_my', 'org_members', 'org_invitations'].includes(group) ? 'paced 1.6 req/s per user' : 'closed loop, no think time',
    k6ExitCode: exitCode, stopReason,
    k6AbortedByThreshold: exitCode === 99,
    testRunDurationMs: k6summary?.state?.testRunDurationMs ?? null,
    client: k6summary ? {
      requests: m.http_reqs?.values?.count, rps: m.http_reqs?.values?.rate,
      failedRate: m.http_req_failed?.values?.rate, failed: m.http_req_failed?.values?.passes,
      checksPassed: m.checks?.values?.passes, checksFailed: m.checks?.values?.fails,
      latencyMs: { min: dur.min, avg: dur.avg, p50: dur.med, p90: dur['p(90)'], p95: dur['p(95)'], p99: dur['p(99)'], max: dur.max },
      waitingMs: { avg: m.http_req_waiting?.values?.avg, p95: m.http_req_waiting?.values?.['p(95)'] },
      respBytes: { avg: m.resp_bytes?.values?.avg, min: m.resp_bytes?.values?.min, max: m.resp_bytes?.values?.max },
      dataReceivedBytes: m.data_received?.values?.count, droppedIterations: m.dropped_iterations?.values?.count ?? 0,
    } : null,
    server: after ? serverDelta(before, after, group) : null,
    resources: {
      hostCpuPct: (1 - (cpu1.idle - cpu0.idle) / (cpu1.total - cpu0.total)) * 100,
      availableRamMB: { before: pre.availableRamMB, min: Math.min(...samples.map(s => s.availableRamMB), pre.availableRamMB), after: post?.availableRamMB },
      api: { workingSetMB: { before: pre.proc.workingSetMB, max: Math.max(...samples.map(s => s.proc.workingSetMB), pre.proc.workingSetMB), after: post?.proc.workingSetMB },
        cpuPctOfOneCore: post ? ((post.proc.cpuSeconds - pre.proc.cpuSeconds) / ((post.t - pre.t) / 1000)) * 100 : null },
      dbPool: { maxTotal: Math.max(0, ...pool.map(p => p.total ?? 0)), minIdle: Math.min(...pool.map(p => p.idle ?? 0)), maxWaiting: Math.max(0, ...pool.map(p => p.waiting ?? 0)), maxInFlight: Math.max(0, ...pool.map(p => p.inFlight ?? 0)), samples: pool.length },
      docker: Object.fromEntries(Object.keys(pre.docker.stats).map(n => [n, {
        maxCpuPct: Math.max(...samples.map(s => s.docker.stats[n]?.cpuPct ?? 0)),
        memMB: { before: pre.docker.stats[n]?.memMB, max: Math.max(...samples.map(s => s.docker.stats[n]?.memMB ?? 0), pre.docker.stats[n]?.memMB ?? 0) },
      }])),
    },
  };
  if (exitCode !== 0 && !stopReason) result.k6log = k6log.slice(-600);
  return result;
}

const pid = await apiPid();
const results = [];
console.log(`baseline ${VUS} VU · api pid ${pid} · groups: ${groups.join(', ')}`);
for (const [i, g] of groups.entries()) {
  const r = await runGroup(g, pid);
  results.push(r);
  const c = r.client;
  console.log(`${g.padEnd(16)} ${r.skipped ? `SKIPPED: ${r.skipped}` : `req=${c?.requests} rps=${c?.rps?.toFixed(1)} p95=${c?.latencyMs.p95?.toFixed(2)}ms err=${((c?.failedRate || 0) * 100).toFixed(2)}% q/req=${r.server?.dbQueriesPerRequest?.toFixed(2)} ram=${r.resources.availableRamMB.min.toFixed(0)}MB${r.stopReason ? ` STOP: ${r.stopReason}` : ''}${r.k6AbortedByThreshold ? ' ABORTED BY THRESHOLD' : ''}`}`);
  writeFileSync(path.join(OUT_DIR, `baseline-${VUS}vu-${stamp}.json`), JSON.stringify({ vus: VUS, duration: DURATION, startedAt: stamp, results }, null, 2));
  if (r.stopReason || r.k6AbortedByThreshold || r.skipped) { console.log('stop condition reached: remaining groups not run'); break; }
  if (i < groups.length - 1) await sleep(COOLDOWN_MS);
}
console.log(`results: docs/perf/results/baseline-${VUS}vu-${stamp}.json`);
