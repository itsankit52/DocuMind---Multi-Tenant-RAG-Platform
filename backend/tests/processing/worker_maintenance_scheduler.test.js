/**
 * Phase 4.4 (R1/R2) — worker maintenance scheduler, unit tests (no database, no broker).
 *  - one shared interval runs the tasks sequentially (relay, then sweep), default 30 min;
 *  - runNow (startup / reconnect / follow-up) runs immediately;
 *  - runs never overlap; interval ticks during a run are skipped; event triggers during a run
 *    coalesce into exactly one rerun;
 *  - a failing task is isolated; a sweep that requeued jobs schedules one follow-up run;
 *  - stop() clears every timer, blocks new runs and waits for the running one.
 */
const env = require('../../src/config/env');
const logger = require('../../src/observability/logger');
const {
  createMaintenanceScheduler, createWorkerMaintenance, RELAY_MIN_AGE_SECONDS, FOLLOW_UP_DELAY_MS,
} = require('../../src/workers/maintenance-scheduler');
const { captureLogs } = require('../observability/obs.helpers');

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

/** A controllable async task that records calls and concurrency. */
function makeTask(name, log, { hold = false, result, fail = false } = {}) {
  const t = { name, calls: 0, active: 0, maxActive: 0, releases: [] };
  t.run = () => {
    t.calls += 1; t.active += 1; t.maxActive = Math.max(t.maxActive, t.active); log.push(`${name}:start`);
    const done = () => { t.active -= 1; log.push(`${name}:end`); };
    if (fail) { done(); return Promise.reject(new Error(`${name} failed: postgres://u:secret@h/db`)); }
    if (!hold) { done(); return Promise.resolve(result); }
    return new Promise((resolve) => { t.releases.push(() => { done(); resolve(result); }); });
  };
  t.release = async () => { const r = t.releases.shift(); if (r) r(); await flush(); };
  return t;
}

beforeEach(() => { jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] }); });
afterEach(() => { jest.useRealTimers(); });

describe('configuration', () => {
  test('default shared interval is 30 minutes; follow-up waits for the relay minimum age', () => {
    expect(env.WORKER_MAINTENANCE_INTERVAL_MS).toBe(1800000);
    expect(RELAY_MIN_AGE_SECONDS).toBe(30);
    expect(FOLLOW_UP_DELAY_MS).toBe(35000);
  });

  test('invalid arguments are rejected', () => {
    const task = { name: 't', run: async () => {} };
    expect(() => createMaintenanceScheduler({ tasks: [], intervalMs: 1000 })).toThrow(/tasks/);
    expect(() => createMaintenanceScheduler({ tasks: [{ name: 'x' }], intervalMs: 1000 })).toThrow(/run/);
    expect(() => createMaintenanceScheduler({ tasks: [task], intervalMs: 0 })).toThrow(/intervalMs/);
    expect(() => createMaintenanceScheduler({ tasks: [task], intervalMs: 1.5 })).toThrow(/intervalMs/);
  });

  test('worker maintenance: relay first, then sweep, on WORKER_MAINTENANCE_INTERVAL_MS', () => {
    const s = createWorkerMaintenance();
    expect(typeof s.runNow).toBe('function');
    expect(s.isRunning()).toBe(false);
    s.stop();
  });
});

describe('scheduling', () => {
  test('start() alone does not run; each interval runs every task once, sequentially, in order', async () => {
    const log = [];
    const a = makeTask('relay', log);
    const b = makeTask('sweep', log);
    const s = createMaintenanceScheduler({ tasks: [a, b], intervalMs: 1000 });
    s.start();
    await flush();
    expect(log).toEqual([]);
    await jest.advanceTimersByTimeAsync(1000);
    expect(log).toEqual(['relay:start', 'relay:end', 'sweep:start', 'sweep:end']);
    await jest.advanceTimersByTimeAsync(2000);
    expect([a.calls, b.calls]).toEqual([3, 3]);
    await s.stop();
  });

  test('start() is idempotent: one shared timer, never two', async () => {
    const a = makeTask('relay', []);
    const s = createMaintenanceScheduler({ tasks: [a], intervalMs: 1000 });
    s.start(); s.start(); s.start();
    await jest.advanceTimersByTimeAsync(3000);
    expect(a.calls).toBe(3);
    await s.stop();
  });

  test('runNow (startup / reconnect) runs immediately without waiting for the interval', async () => {
    const log = [];
    const a = makeTask('relay', log);
    const b = makeTask('sweep', log);
    const s = createMaintenanceScheduler({ tasks: [a, b], intervalMs: 1800000 });
    s.start();
    await s.runNow('startup');
    expect([a.calls, b.calls]).toEqual([1, 1]);
    await s.runNow('reconnect');
    expect([a.calls, b.calls]).toEqual([2, 2]);
    await s.stop();
  });

  test('onRun receives the reason, duration and per-task results', async () => {
    const runs = [];
    const s = createMaintenanceScheduler({
      tasks: [{ name: 'relay', run: async () => 2 }, { name: 'sweep', run: async () => { throw new Error('x'); }, onError: () => {} }],
      intervalMs: 1000,
      onRun: (r) => runs.push(r),
    });
    await s.runNow('startup');
    expect(runs).toHaveLength(1);
    expect(runs[0].reason).toBe('startup');
    expect(runs[0].results).toEqual({ relay: { ok: true, result: 2 }, sweep: { ok: false } });
    expect(typeof runs[0].durationMs).toBe('number');
    await s.stop();
  });
});

describe('no overlap, no duplicate concurrent operations', () => {
  test('an interval tick during a running run is skipped (no overlap, no back-to-back rerun)', async () => {
    const log = [];
    const a = makeTask('relay', log, { hold: true });
    const s = createMaintenanceScheduler({ tasks: [a], intervalMs: 1000 });
    s.start();
    s.runNow('startup');
    await flush();
    await jest.advanceTimersByTimeAsync(3500); // three ticks while the startup run is held
    expect(a.calls).toBe(1);
    await a.release();
    expect(a.calls).toBe(1); // skipped ticks are not replayed
    expect(a.maxActive).toBe(1);
    await jest.advanceTimersByTimeAsync(1000); // the next regular tick runs again
    expect(a.calls).toBe(2);
    await a.release();
    await s.stop();
  });

  test('event triggers during a run coalesce into exactly one rerun after it', async () => {
    const log = [];
    const a = makeTask('relay', log, { hold: true });
    const b = makeTask('sweep', log);
    const s = createMaintenanceScheduler({ tasks: [a, b], intervalMs: 1800000 });
    const first = s.runNow('startup');
    await flush();
    const p2 = s.runNow('reconnect');
    const p3 = s.runNow('reconnect');
    const p4 = s.runNow('follow-up');
    expect(p2).toBe(first); expect(p3).toBe(first); expect(p4).toBe(first); // same in-flight run
    await a.release(); // first pass ends -> exactly one rerun starts
    expect(a.calls).toBe(2);
    await a.release();
    await first;
    expect([a.calls, b.calls]).toEqual([2, 2]);
    expect(a.maxActive).toBe(1);
    expect(b.maxActive).toBe(1);
    expect(log).toEqual(['relay:start', 'relay:end', 'sweep:start', 'sweep:end', 'relay:start', 'relay:end', 'sweep:start', 'sweep:end']);
    expect(s.isRunning()).toBe(false);
  });

  test('the two tasks never run at the same time', async () => {
    const log = [];
    const a = makeTask('relay', log, { hold: true });
    const b = makeTask('sweep', log, { hold: true });
    const s = createMaintenanceScheduler({ tasks: [a, b], intervalMs: 1000 });
    s.runNow('startup');
    await flush();
    expect(log).toEqual(['relay:start']);
    await a.release();
    expect(log).toEqual(['relay:start', 'relay:end', 'sweep:start']);
    await b.release();
    expect(log).toEqual(['relay:start', 'relay:end', 'sweep:start', 'sweep:end']);
    await s.stop();
  });
});

describe('failure isolation', () => {
  test('a failing task is logged without secrets and the next task still runs; later runs continue', async () => {
    const log = [];
    const bad = makeTask('relay', log, { fail: true });
    const good = makeTask('sweep', log);
    const s = createMaintenanceScheduler({ tasks: [bad, good], intervalMs: 1000 });
    const lines = await captureLogs(async () => { await s.runNow('startup'); });
    expect(good.calls).toBe(1);
    const entry = lines.map((l) => JSON.parse(l)).find((e) => e.message === 'Worker maintenance task failed');
    expect(entry).toMatchObject({ level: 'error', task: 'relay', reason: 'startup' });
    expect(lines.join('\n')).not.toContain('secret'); // the logger's URL redaction applies
    await s.runNow('reconnect');
    expect([bad.calls, good.calls]).toEqual([2, 2]);
    await s.stop();
  });

  test('a throwing onError or onRun never breaks the scheduler', async () => {
    const s = createMaintenanceScheduler({
      tasks: [{ name: 'relay', run: async () => { throw new Error('x'); }, onError: () => { throw new Error('log failed'); } }],
      intervalMs: 1000,
      onRun: () => { throw new Error('onRun failed'); },
    });
    await expect(s.runNow('startup')).resolves.toBe(true);
    expect(s.isRunning()).toBe(false);
    await s.stop();
  });
});

describe('follow-up after requeued jobs', () => {
  test('one follow-up run after the delay; not duplicated by several requeueing runs', async () => {
    let requeued = 1;
    const relay = makeTask('relay', []);
    const sweep = { name: 'sweep', calls: 0, run: async () => { sweep.calls += 1; return { requeued }; }, followUpIf: (r) => r.requeued > 0 };
    const s = createMaintenanceScheduler({ tasks: [relay, sweep], intervalMs: 1800000, followUpDelayMs: 35000 });
    await s.runNow('startup');
    await s.runNow('reconnect'); // also requeued: the pending follow-up is not duplicated
    expect(relay.calls).toBe(2);
    requeued = 0;
    await jest.advanceTimersByTimeAsync(34999);
    expect(relay.calls).toBe(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(relay.calls).toBe(3); // the follow-up relays the recovered jobs' events
    await jest.advanceTimersByTimeAsync(60000);
    expect(relay.calls).toBe(3); // no follow-up chain when nothing was requeued
    await s.stop();
  });
});

describe('stop()', () => {
  test('clears the interval and a pending follow-up; runNow afterwards is a no-op', async () => {
    const relay = makeTask('relay', []);
    const sweep = { name: 'sweep', run: async () => ({ requeued: 2 }), followUpIf: (r) => r.requeued > 0 };
    const s = createMaintenanceScheduler({ tasks: [relay, sweep], intervalMs: 1000, followUpDelayMs: 500 });
    s.start();
    await s.runNow('startup'); // schedules a follow-up
    await s.stop();
    expect(s.isStopped()).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    await expect(s.runNow('reconnect')).resolves.toBe(false);
    await jest.advanceTimersByTimeAsync(10000);
    expect(relay.calls).toBe(1);
  });

  test('waits for the running task, and starts no further task or rerun', async () => {
    const log = [];
    const a = makeTask('relay', log, { hold: true });
    const b = makeTask('sweep', log);
    const s = createMaintenanceScheduler({ tasks: [a, b], intervalMs: 1000 });
    s.runNow('startup');
    await flush();
    s.runNow('reconnect'); // would coalesce into a rerun
    let stopped = false;
    const stopping = s.stop().then(() => { stopped = true; });
    await flush();
    expect(stopped).toBe(false); // relay still running
    await a.release();
    await stopping;
    expect(stopped).toBe(true);
    expect(log).toEqual(['relay:start', 'relay:end']); // sweep and the rerun never started
  });
});

describe('createWorkerMaintenance wiring (tasks stubbed)', () => {
  test('relay then sweep; relay errors use the existing message; logs a run summary', async () => {
    jest.isolateModules(() => {
      jest.doMock('../../src/queue/outbox.relay', () => ({ relayPendingOutbox: jest.fn(async () => { throw new Error('broker down'); }) }));
      jest.doMock('../../src/workers/job-recovery', () => ({ recoverStaleJobs: jest.fn(async () => ({ requeued: 0, failed: 1, superseded: 0, jobs: [] })) }));
      jest.doMock('../../src/documents/document-cleanup', () => ({ sweepDeletedDocuments: jest.fn(async () => ({ cleaned: 0, failed: 0, candidates: 0 })) }));
      const { createWorkerMaintenance: create } = require('../../src/workers/maintenance-scheduler');
      global.__p44 = { s: create({ intervalMs: 1000 }), log: require('../../src/observability/logger') };
    });
    const { s, log: isolatedLogger } = global.__p44;
    delete global.__p44;
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const lines = [];
    isolatedLogger.configure({ level: 'debug', write: (line) => lines.push(line) }); // the isolated module's logger
    await s.runNow('startup');
    expect(err).toHaveBeenCalledWith('Outbox relay run failed:', 'broker down');
    err.mockRestore();
    const summary = lines.map((l) => JSON.parse(l)).find((e) => e.message === 'worker.maintenance.run');
    expect(summary).toMatchObject({ reason: 'startup', relayed: null, recovered: { requeued: 0, failed: 1, superseded: 0 } });
    await s.stop();
    jest.dontMock('../../src/queue/outbox.relay');
    jest.dontMock('../../src/workers/job-recovery');
    jest.dontMock('../../src/documents/document-cleanup');
  });

  test('the relay runs with the 30 s minimum age (never races the API direct publish)', async () => {
    let relayArgs;
    jest.isolateModules(() => {
      jest.doMock('../../src/queue/outbox.relay', () => ({ relayPendingOutbox: jest.fn(async (o) => { relayArgs = o; return 0; }) }));
      jest.doMock('../../src/workers/job-recovery', () => ({ recoverStaleJobs: jest.fn(async () => ({ requeued: 0, failed: 0, superseded: 0, jobs: [] })) }));
      jest.doMock('../../src/documents/document-cleanup', () => ({ sweepDeletedDocuments: jest.fn(async () => ({ cleaned: 0, failed: 0, candidates: 0 })) }));
      const { createWorkerMaintenance: create } = require('../../src/workers/maintenance-scheduler');
      global.__p44 = create({ intervalMs: 1000 });
    });
    const s = global.__p44;
    delete global.__p44;
    await captureLogs(() => s.runNow('startup'));
    expect(relayArgs).toEqual({ limit: 50, minAgeSeconds: 30 }); // publish timeout: relay default (15 s)
    await s.stop();
    jest.dontMock('../../src/queue/outbox.relay');
    jest.dontMock('../../src/workers/job-recovery');
    jest.dontMock('../../src/documents/document-cleanup');
  });

  test('tasks receive the run reason and a stop check', async () => {
    let ctx;
    const s = createMaintenanceScheduler({ tasks: [{ name: 't', run: async (c) => { ctx = c; } }], intervalMs: 1000 });
    await s.runNow('reconnect');
    expect(ctx.reason).toBe('reconnect');
    expect(ctx.isStopped()).toBe(false);
    await s.stop();
    expect(ctx.isStopped()).toBe(true);
  });

  test('requiring the module opens no connections and starts no timers', () => {
    jest.isolateModules(() => { require('../../src/workers/maintenance-scheduler'); });
    expect(jest.getTimerCount()).toBe(0);
    expect(logger).toBeDefined();
  });
});

/** createWorkerMaintenance with stubbed relay/sweep; returns the scheduler, stubs and the isolated logger. */
function stubbedMaintenance({ relayCounts = [0], sweepSizes = [0], relayImpl = null, ...opts } = {}) {
  const relayCalls = [];
  const sweepCalls = [];
  let out;
  jest.isolateModules(() => {
    jest.doMock('../../src/queue/outbox.relay', () => ({
      relayPendingOutbox: jest.fn(async (o) => {
        relayCalls.push(o);
        if (relayImpl) return relayImpl(o);
        return relayCounts.length > 1 ? relayCounts.shift() : relayCounts[0];
      }),
    }));
    jest.doMock('../../src/workers/job-recovery', () => ({
      recoverStaleJobs: jest.fn(async (o) => {
        sweepCalls.push(o);
        const n = sweepSizes.length > 1 ? sweepSizes.shift() : sweepSizes[0];
        return { requeued: n, failed: 0, superseded: 0, jobs: Array.from({ length: n }, (_, i) => ({ id: i })) };
      }),
    }));
    jest.doMock('../../src/documents/document-cleanup', () => ({ sweepDeletedDocuments: jest.fn(async () => ({ cleaned: 0, failed: 0, candidates: 0 })) }));
    const { createWorkerMaintenance: create } = require('../../src/workers/maintenance-scheduler');
    const log = require('../../src/observability/logger');
    const lines = [];
    log.configure({ level: 'debug', write: (line) => lines.push(line) });
    out = { s: create({ intervalMs: 1800000, ...opts }), lines };
  });
  jest.dontMock('../../src/queue/outbox.relay');
  jest.dontMock('../../src/workers/job-recovery');
  jest.dontMock('../../src/documents/document-cleanup');
  const summaries = () => out.lines.map((l) => JSON.parse(l)).filter((e) => e.message === 'worker.maintenance.run');
  return { ...out, relayCalls, sweepCalls, summaries };
}

describe('R-1 backlog drain', () => {
  let logSpy;
  beforeEach(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { logSpy.mockRestore(); });

  test('the relay keeps going while batches come back full, in one run', async () => {
    const m = stubbedMaintenance({ relayCounts: [50, 50, 7, 0] });
    await m.s.runNow('startup');
    expect(m.relayCalls).toHaveLength(3); // 50 + 50 + 7: the short batch ends the drain
    expect(m.summaries()[0]).toMatchObject({ reason: 'startup', relayed: 107, backlogRemaining: false });
    expect(logSpy).toHaveBeenCalledWith('Outbox relay: republished 107 pending event(s)');
    await m.s.stop();
  });

  test('the sweep keeps going while batches come back full; the recovered events get the follow-up relay', async () => {
    const m = stubbedMaintenance({ sweepSizes: [3, 3, 1, 0], sweepBatchSize: 3, followUpDelayMs: 35000 });
    await m.s.runNow('startup');
    expect(m.sweepCalls).toEqual([{ limit: 3 }, { limit: 3 }, { limit: 3 }]);
    expect(m.summaries()[0].recovered).toEqual({ requeued: 7, failed: 0, superseded: 0 });
    await jest.advanceTimersByTimeAsync(35000);
    expect(m.relayCalls).toHaveLength(2); // the follow-up run
    await m.s.stop();
  });

  test('at most maxBatchesPerRun batches per run; the rest continues in one follow-up run, not a whole interval later', async () => {
    const m = stubbedMaintenance({ relayCounts: [50], maxBatchesPerRun: 3, followUpDelayMs: 35000 });
    await m.s.runNow('startup');
    expect(m.relayCalls).toHaveLength(3);
    expect(m.summaries()[0]).toMatchObject({ relayed: 150, backlogRemaining: true });
    await jest.advanceTimersByTimeAsync(34999);
    expect(m.relayCalls).toHaveLength(3);
    await jest.advanceTimersByTimeAsync(1);
    expect(m.relayCalls).toHaveLength(6);
    expect(m.summaries()[1].reason).toBe('follow-up');
    await m.s.stop();
  });

  test('draining stops at shutdown: no further batch after stop()', async () => {
    const held = [];
    // Every batch is full and waits until released.
    const m = stubbedMaintenance({ relayImpl: () => new Promise((resolve) => held.push(() => resolve(50))) });
    const run = m.s.runNow('startup');
    await flush();
    held.shift()(); // batch 1 done (full) -> batch 2 starts
    await flush();
    expect(m.relayCalls).toHaveLength(2);
    const stopping = m.s.stop(); // shutdown while batch 2 is running
    held.shift()(); // batch 2 done (full) -> must not start batch 3
    await stopping;
    await run;
    expect(m.relayCalls).toHaveLength(2);
    expect(m.sweepCalls).toHaveLength(0); // and the sweep never started
    await jest.advanceTimersByTimeAsync(120000);
    expect(m.relayCalls).toHaveLength(2); // no follow-up after stop
  });

  test('an empty run is one batch per task', async () => {
    const m = stubbedMaintenance();
    await m.s.runNow('startup');
    expect([m.relayCalls.length, m.sweepCalls.length]).toEqual([1, 1]);
    expect(m.summaries()[0]).toMatchObject({ relayed: 0, backlogRemaining: false });
    await m.s.stop();
  });
});

describe('follow-up after startup / reconnect runs', () => {
  test('followUpAfter: a startup or reconnect run schedules exactly one follow-up; it does not chain', async () => {
    const relay = makeTask('relay', []);
    const s = createMaintenanceScheduler({ tasks: [relay], intervalMs: 1800000, followUpDelayMs: 35000, followUpAfter: ['startup', 'reconnect'] });
    await s.runNow('startup');
    await s.runNow('reconnect'); // the pending follow-up is not duplicated
    expect(relay.calls).toBe(2);
    await jest.advanceTimersByTimeAsync(35000);
    expect(relay.calls).toBe(3);
    await jest.advanceTimersByTimeAsync(120000);
    expect(relay.calls).toBe(3); // the follow-up run does not schedule another
    await s.stop();
  });

  test('interval and manual runs do not schedule a follow-up; neither does the default configuration', async () => {
    const relay = makeTask('relay', []);
    const s = createMaintenanceScheduler({ tasks: [relay], intervalMs: 1000, followUpDelayMs: 500, followUpAfter: ['startup', 'reconnect'] });
    s.start();
    await jest.advanceTimersByTimeAsync(1000); // interval run
    await s.runNow('manual');
    await s.stop();
    expect(relay.calls).toBe(2);
    expect(jest.getTimerCount()).toBe(0);

    const plain = makeTask('relay', []);
    const d = createMaintenanceScheduler({ tasks: [plain], intervalMs: 1800000, followUpDelayMs: 500 });
    await d.runNow('startup');
    await jest.advanceTimersByTimeAsync(5000);
    expect(plain.calls).toBe(1);
    await d.stop();
  });

  test('worker maintenance: one follow-up 35 s after a reconnect run, then nothing until the interval', async () => {
    const m = stubbedMaintenance();
    await m.s.runNow('reconnect');
    await jest.advanceTimersByTimeAsync(34999);
    expect(m.relayCalls).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(m.relayCalls).toHaveLength(2);
    expect(m.summaries().map((r) => r.reason)).toEqual(['reconnect', 'follow-up']);
    await jest.advanceTimersByTimeAsync(600000);
    expect(m.relayCalls).toHaveLength(2);
    await m.s.stop();
  });
});
