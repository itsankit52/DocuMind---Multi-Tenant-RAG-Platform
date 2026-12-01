#!/usr/bin/env node
/**
 * Median of repeated run-baseline.mjs results, per VU level and endpoint group.
 *
 *   node scripts/perf/median-baseline.mjs <label> <run.json> <run.json> <run.json> [...]
 *
 * Inputs: docs/perf/results/baseline-<N>vu-*.json files (any mix of VU levels; grouped by `vus`).
 * Output: docs/perf/results/median-<label>-<timestamp>.json (never overwrites) + a console table.
 * Every metric is the median of that metric across runs (not a recomputed latency distribution):
 * medians of p95 are reported as "median p95". Runs with a stop reason, skip or k6 threshold
 * abort are excluded for that group and counted in `excluded`.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const [label, ...files] = process.argv.slice(2);
if (!label || !/^[a-z0-9-]+$/.test(label) || files.length < 2) {
  console.error('usage: median-baseline.mjs <label:[a-z0-9-]> <run.json> <run.json> [...]');
  process.exit(2);
}

const median = (xs) => {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

const byVu = {};
for (const f of files) {
  const run = JSON.parse(readFileSync(path.resolve(f), 'utf8'));
  (byVu[run.vus] ??= []).push({ file: path.basename(f), run });
}

const METRICS = {
  requests: (r) => r.client?.requests,
  rps: (r) => r.client?.rps,
  errorPct: (r) => (r.client ? r.client.failedRate * 100 : undefined),
  minMs: (r) => r.client?.latencyMs.min,
  avgMs: (r) => r.client?.latencyMs.avg,
  p50Ms: (r) => r.client?.latencyMs.p50,
  p90Ms: (r) => r.client?.latencyMs.p90,
  p95Ms: (r) => r.client?.latencyMs.p95,
  p99Ms: (r) => r.client?.latencyMs.p99,
  maxMs: (r) => r.client?.latencyMs.max,
  bodyBytes: (r) => r.client?.respBytes.avg,
  serverMeanMs: (r) => r.server?.meanServerMs,
  dbQueriesPerRequest: (r) => r.server?.dbQueriesPerRequest,
  dbMsPerRequest: (r) => r.server?.dbTimePerRequestMs,
  apiCpuPctOfOneCore: (r) => r.resources?.api.cpuPctOfOneCore,
  apiWorkingSetMaxMB: (r) => r.resources?.api.workingSetMB.max,
  minAvailableRamMB: (r) => r.resources?.availableRamMB.min,
  postgresCpuMaxPct: (r) => r.resources?.docker['documind-postgres']?.maxCpuPct,
  poolMaxInUse: (r) => r.resources?.dbPool.maxTotal,
};

const out = { label, createdAt: new Date().toISOString(), inputs: {}, levels: {} };
for (const [vus, runs] of Object.entries(byVu)) {
  out.inputs[vus] = runs.map((x) => x.file);
  const groups = [...new Set(runs.flatMap((x) => x.run.results.map((r) => r.group)))];
  out.levels[vus] = {};
  for (const g of groups) {
    const all = runs.map((x) => x.run.results.find((r) => r.group === g)).filter(Boolean);
    const ok = all.filter((r) => !r.stopReason && !r.skipped && !r.k6AbortedByThreshold);
    const row = { runs: ok.length, excluded: all.length - ok.length };
    for (const [k, fn] of Object.entries(METRICS)) {
      row[k] = median(ok.map(fn));
      row[`${k}Range`] = ok.length ? [Math.min(...ok.map(fn).filter(Number.isFinite)), Math.max(...ok.map(fn).filter(Number.isFinite))] : null;
    }
    out.levels[vus][g] = row;
  }
}

let file;
do {
  file = path.join(ROOT, 'docs', 'perf', 'results', `median-${label}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
} while (existsSync(file));
writeFileSync(file, JSON.stringify(out, null, 2));

const f2 = (x) => (x == null ? '—' : x.toFixed(2));
for (const [vus, groups] of Object.entries(out.levels)) {
  console.log(`\n${vus} VU (${out.inputs[vus].length} runs)`);
  console.log('group            runs  req      rps       p50     p95     p99     err%   srvMean  spread(p95 min..max)');
  for (const [g, r] of Object.entries(groups)) {
    console.log(`${g.padEnd(16)} ${String(r.runs).padEnd(5)} ${String(Math.round(r.requests ?? 0)).padEnd(8)} ${f2(r.rps).padEnd(9)} ${f2(r.p50Ms).padEnd(7)} ${f2(r.p95Ms).padEnd(7)} ${f2(r.p99Ms).padEnd(7)} ${f2(r.errorPct).padEnd(6)} ${f2(r.serverMeanMs).padEnd(8)} ${f2(r.p95MsRange?.[0])}..${f2(r.p95MsRange?.[1])}`);
  }
}
console.log(`\n-> ${path.relative(ROOT, file)}`);
