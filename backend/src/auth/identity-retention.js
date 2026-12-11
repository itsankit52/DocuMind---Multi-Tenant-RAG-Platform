/**
 * Retention for sign-in data the API owns (audit DB-03). Deletes rows that can no longer be used:
 *   email_verifications — expired or used sign-up links (they hold an email address and name)
 *   password_resets     — expired or used reset links
 *   refresh_tokens      — expired sessions
 * Each kept GRACE_DAYS past expiry or use, so a just-failed link still reads as "expired" rather
 * than vanishing mid-request. Runs in the API (its login role owns these tables' DELETE grant) at
 * startup and every INTERVAL_MS; several instances running it at once is harmless.
 */
const { pool } = require('../db');
const logger = require('../observability/logger');

const GRACE_DAYS = 1;
const INTERVAL_MS = 6 * 60 * 60 * 1000;
const BATCH = 1000;

const PURGES = {
  emailVerifications: `DELETE FROM email_verifications WHERE id IN (
      SELECT id FROM email_verifications
       WHERE expires_at < now() - make_interval(days => $1) OR consumed_at < now() - make_interval(days => $1)
       LIMIT $2)`,
  passwordResets: `DELETE FROM password_resets WHERE id IN (
      SELECT id FROM password_resets
       WHERE expires_at < now() - make_interval(days => $1) OR consumed_at < now() - make_interval(days => $1)
       LIMIT $2)`,
  refreshTokens: `DELETE FROM refresh_tokens WHERE id IN (
      SELECT id FROM refresh_tokens WHERE expires_at < now() - make_interval(days => $1) LIMIT $2)`,
};

/** One pass; each table at most `batch` rows. Returns { emailVerifications, passwordResets, refreshTokens }. */
async function purgeExpiredIdentityRows({ graceDays = GRACE_DAYS, batch = BATCH } = {}) {
  const counts = {};
  for (const [name, sql] of Object.entries(PURGES)) {
    counts[name] = (await pool.query(sql, [graceDays, batch])).rowCount;
  }
  return counts;
}

/** Run now and then every `intervalMs`. Returns stop(). Failures are logged, never thrown. */
function startIdentityRetention({ intervalMs = INTERVAL_MS } = {}) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const counts = await purgeExpiredIdentityRows();
      if (Object.values(counts).some(n => n > 0)) logger.info('identity.retention.purged', counts);
    } catch (err) {
      logger.warn('Identity retention purge failed; it runs again later', { error: { type: err && err.name, code: err && err.code } });
    } finally {
      running = false;
    }
  };
  run();
  const timer = setInterval(run, intervalMs);
  if (timer.unref) timer.unref();
  return () => clearInterval(timer);
}

module.exports = { purgeExpiredIdentityRows, startIdentityRetention, GRACE_DAYS };
