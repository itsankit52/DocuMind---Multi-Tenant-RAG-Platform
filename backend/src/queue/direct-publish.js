/**
 * The API's direct publish of a job event recorded in the transactional outbox (upload and
 * reprocess). Success marks the outbox row published.
 *
 * Audit DOC-07: if the publish fails or times out, ONE background retry runs after
 * DOCUMENT_PUBLISH_RETRY_DELAY_MS, instead of leaving the event to the worker's relay, which may
 * not run for up to WORKER_MAINTENANCE_INTERVAL_MS (30 min). The retry runs well before the
 * relay's 30 s minimum event age, so the two do not normally overlap; a duplicate message (e.g.
 * the first publish reached the broker but its confirm timed out) is harmless because only one
 * delivery can claim a job. If the retry fails too, the event stays pending for the relay.
 */
const env = require('../config/env');
const logger = require('../observability/logger');
const rabbitmqService = require('./rabbitmq.service');
const { withPublishTimeout } = require('./publish-timeout');
const outboxRepo = require('../repositories/outbox.repository');

const poolClient = { query: (q, v) => require('../db').pool.query(q, v) };

async function publishOnce(jobPayload, outboxId) {
  await withPublishTimeout(rabbitmqService.publish(jobPayload));
  await outboxRepo.markPublished(poolClient, outboxId);
}

/**
 * Publish now; on failure schedule one retry. Never throws (the change is already committed).
 * @returns {Promise<boolean>} true when the first attempt published the event
 */
async function publishOutboxEvent(jobPayload, outboxId, { operation = 'document_publish' } = {}) {
  try {
    await publishOnce(jobPayload, outboxId);
    return true;
  } catch (err) {
    logger.warn('Direct publish failed; retrying once shortly, then the outbox relay takes over', {
      operation, outboxId, error: { type: err && err.name, message: err && err.message },
    });
  }
  const timer = setTimeout(() => {
    publishOnce(jobPayload, outboxId).then(
      () => logger.info('Outbox event published on retry', { operation, outboxId }),
      (err) => logger.warn('Publish retry failed; the event stays pending for the outbox relay', {
        operation, outboxId, error: { type: err && err.name, message: err && err.message },
      }),
    );
  }, env.DOCUMENT_PUBLISH_RETRY_DELAY_MS);
  if (timer.unref) timer.unref();
  return false;
}

module.exports = { publishOutboxEvent };
