/**
 * Bounded wait for a RabbitMQ publisher confirm (Phase 4.4 R-2, shared since Phase 4.6).
 *
 * publish() resolves only when the broker confirms. A broker that stalls without closing the
 * connection (e.g. memory-alarm flow control) would make that wait unbounded: the outbox relay
 * would hold its transaction and block the worker's maintenance run, and an upload/reprocess
 * request would hang. On timeout the caller treats the publish as failed: the outbox event stays
 * 'pending' and the relay publishes it later. A confirm that still arrives afterwards leads to at
 * most a duplicate message, which claimJob absorbs (a job is processed once).
 */
const PUBLISH_TIMEOUT_MS = 15000;

function withPublishTimeout(promise, ms = PUBLISH_TIMEOUT_MS) {
  if (!ms) return promise;
  promise.catch(() => {}); // a rejection arriving after the timeout must not be unhandled
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`broker did not confirm the publish within ${ms} ms`);
      err.code = 'PUBLISH_TIMEOUT';
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

module.exports = { withPublishTimeout, PUBLISH_TIMEOUT_MS };
