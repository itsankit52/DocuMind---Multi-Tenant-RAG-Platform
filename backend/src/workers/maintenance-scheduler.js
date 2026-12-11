/**
 * Worker maintenance scheduler (Phase 4.4: R1 + R2).
 *
 * The worker's two database maintenance loops — the transactional-outbox relay and the stale-job
 * recovery sweep — used to run on separate timers (15 s and 60 s). Every tick is a database
 * query, so together with the Docker health check they kept a scale-to-zero database (Neon)
 * permanently awake. They now share ONE scheduler:
 *
 *  - R2: a single interval (WORKER_MAINTENANCE_INTERVAL_MS, default 30 min) runs the tasks
 *    sequentially in one tick — one database wake-up per interval, never two drifting timers.
 *  - R1: event triggers run the tasks immediately: at worker startup and after every RabbitMQ
 *    reconnect (the moments a failed publish or an abandoned job most likely needs attention),
 *    plus one follow-up run shortly afterwards (after a startup/reconnect run, or when a sweep
 *    requeued jobs), so events too young for the relay at that moment — a publish that failed
 *    just before the reconnect, or the requeued jobs' new outbox events — are relayed once they
 *    pass the relay's minimum age instead of waiting a whole interval.
 *
 * Overlap rules (one process): runs never overlap and a task never runs concurrently with itself.
 *  - An interval tick while a run is in progress is skipped (as before).
 *  - An event trigger while a run is in progress is coalesced into ONE rerun after it, because the
 *    state may have changed (e.g. the broker just came back, so the relay should try again).
 * Across processes the tasks were already safe to run concurrently: both lock rows with
 * FOR UPDATE SKIP LOCKED, and claimJob lets exactly one delivery process a job.
 *
 * Backlogs (R-1): a run keeps relaying / sweeping in further batches while a batch came back full,
 * up to MAX_BATCHES_PER_RUN per task; if work is still left, one follow-up run continues it. A
 * stalled broker (R-2) cannot hold the run: each relay publish has a confirm timeout.
 *
 * A failing task is logged and does not stop the other task or later runs. Job processing,
 * retries, recovery rules, RLS and tenant transactions are unchanged: the tasks themselves are
 * the existing relayPendingOutbox() and recoverStaleJobs().
 */
const logger = require('../observability/logger');

/** Relay events only after this age, so the relay never races the API's direct publish. */
const RELAY_MIN_AGE_SECONDS = 30;
/** Follow-up run after a sweep requeued jobs: once their new outbox events are old enough. */
const FOLLOW_UP_DELAY_MS = (RELAY_MIN_AGE_SECONDS + 5) * 1000;
/** Outbox events per relay batch (one transaction each). */
const RELAY_BATCH_SIZE = 50;
/** Per task and run: at most this many full batches before the rest waits for a follow-up run. */
const MAX_BATCHES_PER_RUN = 10;

// Resolved at call time (not captured at load), so test fake timers apply.
const TIMERS = {
  setInterval: (...a) => setInterval(...a),
  clearInterval: (t) => clearInterval(t),
  setTimeout: (...a) => setTimeout(...a),
  clearTimeout: (t) => clearTimeout(t),
};

function unref(timer) {
  if (timer && typeof timer.unref === 'function') timer.unref();
  return timer;
}

/**
 * @param {object} opts
 * @param {Array<{ name: string, run: (ctx: { reason: string, isStopped: () => boolean }) => Promise<any>, followUpIf?: (result: any) => boolean,
 *   onError?: (err: Error) => void }>} opts.tasks  run sequentially, in this order
 * @param {number} opts.intervalMs
 * @param {number} [opts.followUpDelayMs]
 * @param {string[]} [opts.followUpAfter]  run reasons that always schedule one follow-up run
 * @param {(summary: object) => void} [opts.onRun]  called after each run (logging)
 * @param {object} [opts.timers]  injectable timer functions (tests)
 */
function createMaintenanceScheduler({
  tasks, intervalMs, followUpDelayMs = FOLLOW_UP_DELAY_MS, followUpAfter = [], onRun = null, timers = TIMERS,
}) {
  if (!Array.isArray(tasks) || tasks.length === 0) throw new Error('createMaintenanceScheduler: tasks are required');
  for (const t of tasks) {
    if (!t || typeof t.name !== 'string' || typeof t.run !== 'function') throw new Error('createMaintenanceScheduler: each task needs a name and run()');
  }
  if (!Number.isInteger(intervalMs) || intervalMs <= 0) throw new Error('createMaintenanceScheduler: intervalMs must be a positive integer');

  let inflight = null;
  let rerunReason = null;
  let stopped = false;
  let intervalTimer = null;
  let followUpTimer = null;

  function scheduleFollowUp() {
    if (stopped || followUpTimer) return;
    followUpTimer = unref(timers.setTimeout(() => {
      followUpTimer = null;
      runNow('follow-up').catch(() => {});
    }, followUpDelayMs));
  }

  async function runTasks(reason) {
    const started = Date.now();
    const results = {};
    let followUp = false;
    for (const task of tasks) {
      if (stopped) break; // shutting down: never start another task
      try {
        const result = await task.run({ reason, isStopped: () => stopped });
        results[task.name] = { ok: true, result };
        if (task.followUpIf && task.followUpIf(result)) followUp = true;
      } catch (err) {
        results[task.name] = { ok: false };
        try {
          if (task.onError) task.onError(err);
          else logger.error('Worker maintenance task failed', { task: task.name, reason, error: err });
        } catch (_) { /* logging must not break the run */ }
      }
    }
    if (followUp || followUpAfter.includes(reason)) scheduleFollowUp();
    if (onRun) {
      try { onRun({ reason, durationMs: Date.now() - started, results }); } catch (_) { /* ignore */ }
    }
  }

  /**
   * Run the tasks now. Returns a promise that settles when this run (and a coalesced rerun) ends.
   * @param {string} reason  'startup' | 'reconnect' | 'interval' | 'follow-up' | ...
   */
  function runNow(reason = 'manual') {
    if (stopped) return Promise.resolve(false);
    if (inflight) {
      if (reason !== 'interval') rerunReason = rerunReason || reason; // coalesce events; skip ticks
      return inflight;
    }
    inflight = (async () => {
      try {
        let next = reason;
        while (next && !stopped) {
          rerunReason = null;
          await runTasks(next);
          next = rerunReason;
        }
        return true;
      } finally {
        rerunReason = null;
        inflight = null;
      }
    })();
    return inflight;
  }

  /** Start the shared interval (idempotent). Does not run immediately: use runNow('startup'). */
  function start() {
    if (stopped || intervalTimer) return;
    intervalTimer = unref(timers.setInterval(() => { runNow('interval').catch(() => {}); }, intervalMs));
  }

  /** Stop all timers and triggers. Resolves when an in-flight run has finished. */
  function stop() {
    stopped = true;
    if (intervalTimer) timers.clearInterval(intervalTimer);
    if (followUpTimer) timers.clearTimeout(followUpTimer);
    intervalTimer = null;
    followUpTimer = null;
    return inflight ? inflight.then(() => undefined, () => undefined) : Promise.resolve();
  }

  return {
    runNow,
    start,
    stop,
    isRunning: () => Boolean(inflight),
    isStopped: () => stopped,
  };
}

/**
 * The worker's maintenance: outbox relay, then stale-job sweep, on one shared schedule.
 * Modules that need the database are loaded lazily, so requiring this file opens nothing.
 */
/**
 * Run `batch` repeatedly while it reports a full batch, at most maxBatches times, never after stop.
 * @returns {Promise<{ batches: number, backlogRemaining: boolean }>}
 */
async function drain(batch, { maxBatches, isStopped }) {
  let batches = 0;
  let full = false;
  do {
    full = await batch();
    batches += 1;
  } while (full && batches < maxBatches && !isStopped());
  return { batches, backlogRemaining: full };
}

function createWorkerMaintenance({
  intervalMs = require('../config/env').WORKER_MAINTENANCE_INTERVAL_MS,
  relayMinAgeSeconds = RELAY_MIN_AGE_SECONDS,
  followUpDelayMs = FOLLOW_UP_DELAY_MS,
  relayBatchSize = RELAY_BATCH_SIZE,
  sweepBatchSize = require('../config/env').JOB_RECOVERY_BATCH_SIZE,
  maxBatchesPerRun = MAX_BATCHES_PER_RUN,
  publishTimeoutMs,
  timers,
} = {}) {
  const { relayPendingOutbox, purgePublishedOutbox } = require('../queue/outbox.relay');
  const { recoverStaleJobs } = require('./job-recovery');
  const { sweepDeletedDocuments } = require('../documents/document-cleanup');
  return createMaintenanceScheduler({
    intervalMs,
    followUpDelayMs,
    // Events whose publish failed just before a startup/reconnect are younger than the relay's
    // minimum age during that run: one follow-up relays them instead of a whole interval later.
    followUpAfter: ['startup', 'reconnect'],
    timers,
    tasks: [
      {
        name: 'outboxRelay',
        run: async ({ isStopped }) => {
          let relayed = 0;
          const { batches, backlogRemaining } = await drain(async () => {
            const count = await relayPendingOutbox({ limit: relayBatchSize, minAgeSeconds: relayMinAgeSeconds, publishTimeoutMs });
            relayed += count;
            return count >= relayBatchSize; // full batch: more may be waiting
          }, { maxBatches: maxBatchesPerRun, isStopped });
          if (relayed > 0) console.log(`Outbox relay: republished ${relayed} pending event(s)`);
          return { relayed, batches, backlogRemaining };
        },
        // Batch cap reached with events left: continue shortly instead of a whole interval later.
        followUpIf: (r) => Boolean(r && r.backlogRemaining),
        onError: (err) => console.error('Outbox relay run failed:', err.message),
      },
      {
        name: 'jobRecovery',
        run: async ({ isStopped }) => {
          const total = { requeued: 0, failed: 0, superseded: 0 };
          const { batches, backlogRemaining } = await drain(async () => {
            const summary = await recoverStaleJobs({ limit: sweepBatchSize });
            for (const k of Object.keys(total)) total[k] += summary[k] || 0;
            // Handled jobs are no longer stale, so a full batch means more candidates may exist.
            return summary.jobs.length >= sweepBatchSize;
          }, { maxBatches: maxBatchesPerRun, isStopped });
          return { ...total, batches, backlogRemaining };
        },
        // Requeued jobs got new outbox events: relay them once they pass the minimum age.
        followUpIf: (r) => Boolean(r && (r.requeued > 0 || r.backlogRemaining)),
        onError: (err) => logger.error('Stale-job recovery sweep failed', { error: err }),
      },
      {
        // Phase 5.3: retry storage/vector cleanup of deleted documents (document-cleanup.js).
        name: 'documentCleanup',
        run: async () => sweepDeletedDocuments(),
        onError: (err) => logger.error('Deleted-document cleanup sweep failed', { error: err }),
      },
      {
        // Audit DB-03: delete published outbox events after their retention period.
        name: 'outboxRetention',
        run: async () => ({ purged: await purgePublishedOutbox() }),
        onError: (err) => logger.error('Outbox retention purge failed', { error: err }),
      },
      {
        // Audit WRK-02: nothing consumes the dead-letter queue, so say so when it is not empty
        // (log-based alerting can match this message; the depth is also the queue_depth metric).
        name: 'deadLetterCheck',
        run: async () => {
          const depths = await require('../queue/rabbitmq.service').getQueueDepths();
          const dlq = depths ? depths.dlq : null;
          if (dlq > 0) {
            logger.warn('Dead-letter queue has messages', { event: 'dlq_not_empty', dlq });
          }
          return { dlq };
        },
        onError: (err) => logger.error('Dead-letter queue check failed', { error: err }),
      },
    ],
    onRun: ({ reason, durationMs, results }) => {
      const relay = results.outboxRelay;
      const sweep = results.jobRecovery;
      logger.info('worker.maintenance.run', {
        reason,
        durationMs,
        relayed: relay && relay.ok ? relay.result.relayed : null,
        recovered: sweep && sweep.ok && sweep.result
          ? { requeued: sweep.result.requeued, failed: sweep.result.failed, superseded: sweep.result.superseded }
          : null,
        documentCleanup: results.documentCleanup && results.documentCleanup.ok && results.documentCleanup.result
          ? { cleaned: results.documentCleanup.result.cleaned, failed: results.documentCleanup.result.failed }
          : null,
        outboxPurged: results.outboxRetention && results.outboxRetention.ok && results.outboxRetention.result
          ? results.outboxRetention.result.purged
          : null,
        deadLetters: results.deadLetterCheck && results.deadLetterCheck.ok && results.deadLetterCheck.result
          ? results.deadLetterCheck.result.dlq
          : null,
        backlogRemaining: Boolean((relay && relay.ok && relay.result.backlogRemaining)
          || (sweep && sweep.ok && sweep.result.backlogRemaining)),
      });
    },
  });
}

module.exports = {
  createMaintenanceScheduler,
  createWorkerMaintenance,
  RELAY_MIN_AGE_SECONDS,
  FOLLOW_UP_DELAY_MS,
  RELAY_BATCH_SIZE,
  MAX_BATCHES_PER_RUN,
};
