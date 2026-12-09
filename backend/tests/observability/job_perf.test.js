/**
 * Per-job worker performance instrumentation (src/observability/job-perf.js).
 * Statement counting runs real statements against documind_test through the instrumented pool.
 */
const crypto = require('crypto');
const { pool } = require('../../src/db');
const { withTenantTransaction } = require('../../src/db/transaction');
const jobPerf = require('../../src/observability/job-perf');
const logger = require('../../src/observability/logger');

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Run fn inside a measured job and resolve with { result, summary }. */
async function measure(fn, options = {}) {
  let summary;
  const result = await jobPerf.runJob({ jobId: crypto.randomUUID() }, fn, { ...options, onSummary: s => { summary = s; } });
  return { result, summary };
}

/** Fake monotonic clock: each call advances by the next step (ms), returned as bigint ns. */
function fakeClock(stepsMs) {
  let t = 0n;
  let i = 0;
  return () => { t += BigInt(Math.round((stepsMs[i++] ?? 0) * 1e6)); return t; };
}

/** Fake memoryUsage returning the given rss/heapUsed sequence (other fields derived). */
function fakeMemory(seq) {
  let i = 0;
  return () => {
    const [rss, heapUsed] = seq[Math.min(i++, seq.length - 1)];
    return { rss, heapUsed, heapTotal: heapUsed * 2, external: 100, arrayBuffers: 10, notAField: 'x' };
  };
}

afterAll(async () => {
  await pool.end();
});

describe('PostgreSQL statement counting', () => {
  test('pool.query counts exactly once (the internal callback-style client.query is not counted)', async () => {
    const { summary } = await measure(() => pool.query('SELECT 1'));
    expect(summary.postgresStatements).toBe(1);
    expect(summary.postgresByOperation).toEqual({ select: 1 });
    expect(summary.postgresTimeMs).toBeGreaterThan(0);
  });

  test('a tenant transaction counts its one-round-trip preamble (BEGIN; SET LOCAL ROLE; set_config — P1-1), the query and COMMIT', async () => {
    const { result, summary } = await measure(() =>
      withTenantTransaction(crypto.randomUUID(), c => c.query('SELECT 41 + 1 AS n')));
    expect(result.rows[0].n).toBe(42); // results pass through unchanged
    expect(summary.postgresStatements).toBe(3);
    expect(summary.postgresByOperation).toEqual({ begin: 1, select: 1, commit: 1 });
  });

  test('a failed transaction counts its ROLLBACK and the original error passes through', async () => {
    const boom = new Error('callback failed');
    let summary;
    await expect(jobPerf.runJob({ jobId: null }, () => withTenantTransaction(crypto.randomUUID(), async () => { throw boom; }),
      { onSummary: s => { summary = s; } })).rejects.toBe(boom);
    expect(summary.postgresByOperation).toEqual({ begin: 1, rollback: 1 });
    expect(summary.status).toBe('error');
  });

  test('a SQL error is counted, timed, and rethrown unchanged', async () => {
    let caught;
    const { summary } = await measure(async () => {
      try { await pool.query('SELECT * FROM no_such_table_for_perf'); } catch (err) { caught = err; }
    });
    expect(caught.code).toBe('42P01');
    expect(summary.postgresStatements).toBe(1);
  });

  test('callback-style queries are not counted (same rule as db_query_duration)', async () => {
    const { summary } = await measure(() => new Promise((resolve, reject) =>
      pool.query('SELECT 1', err => (err ? reject(err) : resolve()))));
    expect(summary.postgresStatements).toBe(0);
  });

  test('concurrent jobs keep independent counts; work outside any job is never attributed', async () => {
    const background = (async () => { for (let i = 0; i < 4; i++) { await pool.query('SELECT 1'); await sleep(3); } })();
    const run = (n, delay) => measure(async () => {
      for (let i = 0; i < n; i++) { await pool.query('SELECT 1'); await sleep(delay); }
      await withTenantTransaction(crypto.randomUUID(), c => c.query('SELECT 1'));
    });
    const [a, b, c] = await Promise.all([run(3, 5), run(7, 2), run(0, 0)]);
    await background;
    expect(a.summary.postgresStatements).toBe(3 + 3);
    expect(b.summary.postgresStatements).toBe(7 + 3);
    expect(c.summary.postgresStatements).toBe(3);
  });

  test('no context leaks after a job: the store is gone and late statements are not added', async () => {
    let record;
    const { summary } = await measure(async () => { record = jobPerf.current(); await pool.query('SELECT 1'); });
    expect(jobPerf.current()).toBeUndefined();
    await pool.query('SELECT 1');
    record.countStatement('select'); // even a stray late call cannot change a closed record
    expect(record.summary().postgresStatements).toBe(summary.postgresStatements);
    expect(summary.postgresStatements).toBe(1);
  });

  test('cleanup also happens when the job fails', async () => {
    await expect(jobPerf.runJob({}, async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(jobPerf.current()).toBeUndefined();
  });
});

describe('Memory measurement', () => {
  test('snapshot holds exactly the five numeric fields', () => {
    const r = new jobPerf.JobPerf({}, { memoryUsage: fakeMemory([[1000, 500]]) });
    expect(Object.keys(r.summary().memory.start).sort()).toEqual([...jobPerf.MEMORY_FIELDS].sort());
    for (const v of Object.values(r.summary().memory.start)) expect(typeof v).toBe('number');
  });

  test('start, end, per-field sampled peak, peak stage and delta', () => {
    const r = new jobPerf.JobPerf({}, {
      now: fakeClock([0, 0, 1, 0, 1, 1]),
      memoryUsage: fakeMemory([[1000, 500], [3000, 400], [2000, 900], [1500, 600]]),
    });
    r.startStage('download'); r.endStage('download');   // sample 2: rss 3000
    r.startStage('extraction'); r.endStage('extraction'); // sample 3: heapUsed 900
    r.finish();                                           // sample 4 (end)
    const m = r.summary().memory;
    expect(m.start).toMatchObject({ rss: 1000, heapUsed: 500 });
    expect(m.end).toMatchObject({ rss: 1500, heapUsed: 600 });
    expect(m.peakSampled).toMatchObject({ rss: 3000, heapUsed: 900 });
    expect(m.peakRssStage).toBe('download');
    expect(m.delta).toMatchObject({ rss: 500, heapUsed: 100, external: 0 });
    expect(m.samples).toBe(4);
    expect(typeof m.processMaxRssBytes).toBe('number');
  });

  test('the real process.memoryUsage path produces sane values', async () => {
    const { summary } = await measure(async () => { jobPerf.startStage('s'); await sleep(1); jobPerf.endStage('s'); });
    expect(summary.memory.start.rss).toBeGreaterThan(0);
    expect(summary.memory.peakSampled.rss).toBeGreaterThanOrEqual(summary.memory.end.rss);
    expect(summary.memory.processMaxRssBytes).toBeGreaterThanOrEqual(summary.memory.peakSampled.rss * 0.5);
  });
});

describe('Stage timing', () => {
  test('durations come from the monotonic clock and repeated stages accumulate', () => {
    // clock calls: ctor, start a, end a, start b, end b, start a, end a, finish
    const r = new jobPerf.JobPerf({}, { now: fakeClock([0, 10, 25, 1, 100, 0, 5, 2]), memoryUsage: fakeMemory([[1, 1]]) });
    r.startStage('a'); r.endStage('a');
    r.startStage('b'); r.endStage('b');
    r.startStage('a'); r.endStage('a');
    r.finish();
    const s = r.summary();
    expect(s.stages).toEqual({ aMs: 30, bMs: 100 });
    expect(s.durationMs).toBe(143);
    expect(s.failedStages).toBeUndefined();
  });

  test('timed() measures a real async operation and returns its value unchanged', async () => {
    const { result, summary } = await measure(() => jobPerf.timed('op', async () => { await sleep(60); return 'v'; }));
    expect(result).toBe('v');
    expect(summary.stages.opMs).toBeGreaterThanOrEqual(55);
    expect(summary.stages.opMs).toBeLessThan(1000);
    expect(summary.durationMs).toBeGreaterThanOrEqual(summary.stages.opMs);
  });

  test('a failing stage keeps its duration, is marked failed, and the error passes through', async () => {
    const boom = new Error('download failed');
    let summary;
    await expect(jobPerf.runJob({}, async () => {
      jobPerf.startStage('outer');
      await jobPerf.timed('inner', async () => { await sleep(20); throw boom; });
    }, { onSummary: s => { summary = s; } })).rejects.toBe(boom);
    expect(summary.failedStages).toEqual(['inner', 'outer']);
    expect(summary.stages.innerMs).toBeGreaterThanOrEqual(15);
    expect(summary.stages.outerMs).toBeGreaterThanOrEqual(summary.stages.innerMs);
  });

  test('failOpenStages closes only running stages; stages never reached are omitted', () => {
    const r = new jobPerf.JobPerf({}, { now: fakeClock([0, 1, 2, 3, 4]), memoryUsage: fakeMemory([[1, 1]]) });
    r.startStage('download'); r.endStage('download');
    r.startStage('extraction');
    r.failOpenStages();
    r.setStatus('retried');
    r.finish();
    const s = r.summary();
    expect(Object.keys(s.stages).sort()).toEqual(['downloadMs', 'extractionMs']);
    expect(s.failedStages).toEqual(['extraction']);
    expect(s.status).toBe('retried');
  });

  test('helpers are no-ops outside a job and never throw', async () => {
    expect(() => { jobPerf.startStage('x'); jobPerf.endStage('x'); jobPerf.failOpenStages(); jobPerf.setStatus('s'); jobPerf.annotate('k', 1); }).not.toThrow();
    await expect(jobPerf.timed('x', async () => 7)).resolves.toBe(7);
  });

  test('ending a stage that was never started is ignored', () => {
    const r = new jobPerf.JobPerf({}, { memoryUsage: fakeMemory([[1, 1]]) });
    r.endStage('never');
    expect(r.summary().stages).toEqual({});
  });
});

describe('Summary safety', () => {
  test('annotations accept finite numbers only; strings and objects are dropped', () => {
    const r = new jobPerf.JobPerf({ jobId: 123 }, { memoryUsage: fakeMemory([[1, 1]]) });
    r.annotate('chunks', 4);
    r.annotate('storageKey', 'org/abc/file.pdf');
    r.annotate('doc', { text: 'secret' });
    r.annotate('nan', NaN);
    const s = r.summary();
    expect(s.counts).toEqual({ chunks: 4 });
    expect(s.jobId).toBeNull(); // only string ids are kept
  });

  test('field names survive the logger sanitizer unchanged (nothing redacted)', async () => {
    const { summary } = await measure(async () => {
      await jobPerf.timed('embed', async () => {});
      jobPerf.annotate('points', 3);
      await pool.query('SELECT 1');
    });
    expect(logger.sanitize(summary)).toEqual(summary);
  });

  test('a throwing onSummary never affects the job result', async () => {
    await expect(jobPerf.runJob({}, async () => 'ok', { onSummary: () => { throw new Error('log failed'); } })).resolves.toBe('ok');
  });
});
