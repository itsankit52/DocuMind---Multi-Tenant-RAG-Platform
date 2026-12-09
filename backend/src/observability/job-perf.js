/**
 * Per-job worker performance measurement (Performance Phase 2, Step 1). Observational only.
 *
 * Each processed delivery runs inside its own AsyncLocalStorage store holding a JobPerf record.
 * A dedicated store is used (not the logger's context) so measurement state can never appear in
 * log lines or be shared between jobs. Work started outside a job (outbox relay, stale-job
 * recovery, health checks, timers created at startup) sees no store and is never attributed.
 *
 * The record holds numbers and stage names only: no SQL, parameters, tenant/user data, document
 * text, object keys or buffers. `annotate` accepts finite numbers only.
 *
 * Memory: process.memoryUsage() is sampled at job start, at every stage end and at job end.
 * `peakSampled` is the highest value seen in those samples (per field, independently), not the
 * true allocation peak between samples. `processMaxRssBytes` is the process-lifetime RSS peak
 * (getrusage), which is not attributable to a single job.
 */

const { AsyncLocalStorage } = require('async_hooks');

const MEMORY_FIELDS = ['rss', 'heapUsed', 'heapTotal', 'external', 'arrayBuffers'];
const store = new AsyncLocalStorage();

const DEFAULT_DEPS = {
  now: () => process.hrtime.bigint(),
  memoryUsage: () => process.memoryUsage(),
  maxRssBytes: () => process.resourceUsage().maxRSS * 1024, // maxRSS is in kilobytes
};

const nsToMs = (ns) => Math.round(Number(ns) / 1e4) / 100; // 2 decimals

function memorySnapshot(memoryUsage) {
  const raw = memoryUsage();
  const out = {};
  for (const field of MEMORY_FIELDS) out[field] = Number(raw[field]) || 0;
  return out;
}

class JobPerf {
  constructor({ jobId = null } = {}, deps = {}) {
    this.deps = { ...DEFAULT_DEPS, ...deps };
    this.jobId = typeof jobId === 'string' ? jobId : null;
    this.startNs = this.deps.now();
    this.status = null;
    this.closed = false;
    this.statements = 0;
    this.byOperation = {};
    this.statementNs = 0n;
    this.stagesNs = {};
    this.open = new Map();
    this.failedStages = [];
    this.annotations = {};
    this.memStart = memorySnapshot(this.deps.memoryUsage);
    this.memLast = this.memStart;
    this.memPeak = { ...this.memStart };
    this.peakRssStage = 'start';
    this.samples = 1;
    this.durationNs = null;
  }

  sampleMemory(label) {
    const snap = memorySnapshot(this.deps.memoryUsage);
    this.samples += 1;
    this.memLast = snap;
    for (const field of MEMORY_FIELDS) {
      if (snap[field] > this.memPeak[field]) {
        this.memPeak[field] = snap[field];
        if (field === 'rss') this.peakRssStage = label;
      }
    }
  }

  countStatement(operation) {
    if (this.closed) return;
    this.statements += 1;
    this.byOperation[operation] = (this.byOperation[operation] || 0) + 1;
  }

  addStatementTime(ns) {
    if (!this.closed && typeof ns === 'bigint' && ns >= 0n) this.statementNs += ns;
  }

  startStage(name) {
    if (!this.closed) this.open.set(name, this.deps.now());
  }

  /** Close a running stage; repeated stages accumulate. `failed` marks the stage as the failure point. */
  endStage(name, { failed = false } = {}) {
    const start = this.open.get(name);
    if (this.closed || start === undefined) return;
    this.open.delete(name);
    this.stagesNs[name] = (this.stagesNs[name] || 0n) + (this.deps.now() - start);
    if (failed && !this.failedStages.includes(name)) this.failedStages.push(name);
    this.sampleMemory(name);
  }

  /** Stage `name` failed: close it and every stage started inside it (innermost first) as failed. */
  failFrom(name) {
    const names = [...this.open.keys()];
    const at = names.indexOf(name);
    if (at === -1) return;
    for (const n of names.slice(at).reverse()) this.endStage(n, { failed: true });
  }

  /** Close every still-running stage as failed (called where a job's error is caught). */
  failOpenStages() {
    for (const name of [...this.open.keys()]) this.endStage(name, { failed: true });
  }

  setStatus(status) {
    if (!this.closed && typeof status === 'string') this.status = status;
  }

  annotate(key, value) {
    if (!this.closed && typeof value === 'number' && Number.isFinite(value)) this.annotations[key] = value;
  }

  finish() {
    if (this.closed) return;
    this.failOpenStages();
    this.sampleMemory('end');
    this.durationNs = this.deps.now() - this.startNs;
    this.closed = true;
  }

  summary() {
    const stages = {};
    for (const [name, ns] of Object.entries(this.stagesNs)) stages[`${name}Ms`] = nsToMs(ns);
    const delta = {};
    for (const field of MEMORY_FIELDS) delta[field] = this.memLast[field] - this.memStart[field];
    let processMaxRssBytes = null;
    try { processMaxRssBytes = this.deps.maxRssBytes(); } catch (_) { /* unavailable */ }
    return {
      event: 'worker.job.performance',
      jobId: this.jobId,
      status: this.status || 'unknown',
      durationMs: this.durationNs === null ? null : nsToMs(this.durationNs),
      postgresStatements: this.statements,
      postgresByOperation: { ...this.byOperation },
      postgresTimeMs: nsToMs(this.statementNs),
      stages,
      ...(this.failedStages.length ? { failedStages: [...this.failedStages] } : {}),
      counts: { ...this.annotations },
      memory: {
        start: { ...this.memStart },
        end: { ...this.memLast },
        peakSampled: { ...this.memPeak },
        peakRssStage: this.peakRssStage,
        delta,
        samples: this.samples,
        processMaxRssBytes,
      },
    };
  }
}

/** The record of the job running in the current async context, or undefined. */
const current = () => store.getStore();

/** Never throws: measurement must not affect the job. */
function guard(fn) {
  try { fn(current()); } catch (_) { /* observability must never break the caller */ }
}

/**
 * Run `fn` with a fresh measurement record. After `fn` settles (resolve or reject) the record is
 * closed, `onSummary(summary)` is called once, and fn's result or error is returned unchanged.
 */
function runJob(meta, fn, { onSummary, deps } = {}) {
  let record;
  try { record = new JobPerf(meta, deps); } catch (_) { return fn(); }
  return store.run(record, async () => {
    try {
      return await fn();
    } catch (err) {
      if (!record.status) record.setStatus('error');
      throw err;
    } finally {
      try {
        record.finish();
        if (onSummary) onSummary(record.summary());
      } catch (_) { /* never affects the job */ }
    }
  });
}

/** Time `fn()` as stage `name`; its result or error passes through unchanged. */
async function timed(name, fn) {
  guard(r => r && r.startStage(name));
  try {
    const result = await fn();
    guard(r => r && r.endStage(name));
    return result;
  } catch (err) {
    guard(r => r && r.failFrom(name));
    throw err;
  }
}

module.exports = {
  JobPerf,
  MEMORY_FIELDS,
  runJob,
  timed,
  current,
  startStage: name => guard(r => r && r.startStage(name)),
  endStage: name => guard(r => r && r.endStage(name)),
  // Close ONE stage as failed without touching stages started after it (for a stage that runs
  // concurrently with others; timed()'s failFrom would also close those).
  failStage: name => guard(r => r && r.endStage(name, { failed: true })),
  failOpenStages: () => guard(r => r && r.failOpenStages()),
  setStatus: status => guard(r => r && r.setStatus(status)),
  annotate: (key, value) => guard(r => r && r.annotate(key, value)),
};
