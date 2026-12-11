/**
 * Transactional outbox relay.
 *
 * Upload/reprocess write the job + an outbox_events row in one transaction and then try a
 * direct publish. If that publish fails (broker down, process crash between commit and
 * publish) the event stays 'pending'. This relay republishes such events so no document is
 * left in 'uploaded' forever.
 *
 * Only events older than `minAgeSeconds` are picked up, so the relay does not race the
 * direct publish of a request that is still in flight. A duplicate delivery is harmless:
 * the worker's claimJob() lets exactly one delivery process a job.
 */

const { pool } = require('../db');
const outboxRepo = require('../repositories/outbox.repository');
const rabbitmqService = require('./rabbitmq.service');
const { withPublishTimeout, PUBLISH_TIMEOUT_MS } = require('./publish-timeout');

// Phase 4.4 (R-2): bounded wait for each broker confirm; see publish-timeout.js

async function relayPendingOutbox({ limit = 50, minAgeSeconds = 30, publishTimeoutMs = PUBLISH_TIMEOUT_MS } = {}) {
  const client = await pool.connect();
  let published = 0;
  try {
    await client.query('BEGIN');
    const events = await outboxRepo.fetchPendingEvents(client, limit, minAgeSeconds);
    for (const event of events) {
      try {
        await withPublishTimeout(rabbitmqService.publish(event.payload), publishTimeoutMs);
      } catch (err) {
        // Broker unavailable: keep the remaining events pending for the next run
        console.warn(`Outbox relay: publish failed for event ${event.id}: ${err.message}`);
        break;
      }
      await outboxRepo.markPublished(client, event.id);
      published++;
    }
    await client.query('COMMIT');
    return published;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Published events are kept this long (debugging a delivery), then deleted (audit DB-03). */
const PUBLISHED_RETENTION_DAYS = 7;

/**
 * Delete up to `limit` published events older than `olderThanDays`. Pending and failed events are
 * never deleted. Returns the number deleted.
 */
async function purgePublishedOutbox({ olderThanDays = PUBLISHED_RETENTION_DAYS, limit = 500 } = {}) {
  const { rowCount } = await pool.query(
    `DELETE FROM outbox_events
      WHERE id IN (SELECT id FROM outbox_events
                    WHERE status = 'published' AND published_at < now() - make_interval(days => $1)
                    ORDER BY published_at
                    LIMIT $2)`,
    [olderThanDays, limit],
  );
  return rowCount;
}

// The relay runs from the worker's maintenance scheduler (src/workers/maintenance-scheduler.js).
module.exports = { relayPendingOutbox, purgePublishedOutbox, PUBLISH_TIMEOUT_MS, PUBLISHED_RETENTION_DAYS };
