/**
 * Per-user authentication events (Phase 5.6, migration 019).
 *
 * record() never blocks or fails the request it describes: a failed write is logged (event name
 * only) and ignored. Shown to the user themself on the account page; never to organization admins.
 */

const { pool } = require('../db');
const logger = require('../observability/logger');
const { sanitizeMetadata } = require('../audit/sanitize');

const EVENTS = Object.freeze({
  LOGIN_SUCCEEDED: 'LOGIN_SUCCEEDED',
  LOGIN_FAILED: 'LOGIN_FAILED', // only for an existing account (wrong password)
  LOGOUT: 'LOGOUT',
  ACCOUNT_CREATED: 'ACCOUNT_CREATED', // email link used
  GOOGLE_SIGN_IN: 'GOOGLE_SIGN_IN',
  GOOGLE_LINKED: 'GOOGLE_LINKED',
  REFRESH_TOKEN_REUSE: 'REFRESH_TOKEN_REUSE', // a consumed refresh token was replayed; sessions revoked
  PASSWORD_RESET: 'PASSWORD_RESET', // emailed reset link used; every session ended (audit SEC-04)
  PASSWORD_CHANGED: 'PASSWORD_CHANGED', // changed while signed in; other sessions ended
});
const RETENTION_DAYS = 90;
const MAX_LIST = 50;

function clientHints(req) {
  if (!req) return { ip: null, userAgent: null };
  const ip = typeof req.ip === 'string' ? req.ip.slice(0, 64) : null;
  const ua = req.get ? req.get('user-agent') : null;
  return { ip, userAgent: typeof ua === 'string' ? ua.slice(0, 300) : null };
}

async function record(userId, event, { req, metadata } = {}) {
  if (!userId || !EVENTS[event]) return;
  const { ip, userAgent } = clientHints(req);
  try {
    await pool.query(
      `WITH cleanup AS (
         DELETE FROM security_events
          WHERE user_id = $1 AND created_at < now() - make_interval(days => $6)
       )
       INSERT INTO security_events (user_id, event, ip, user_agent, metadata) VALUES ($1, $2, $3, $4, $5)`,
      [userId, event, ip, userAgent, sanitizeMetadata(metadata), RETENTION_DAYS],
    );
  } catch (err) {
    logger.warn('Security event not recorded', { event, errorType: err && err.name });
  }
}

/** The user's own most recent events, newest first. */
async function listForUser(userId, limit = 20) {
  const n = Math.min(MAX_LIST, Math.max(1, Number.parseInt(limit, 10) || 20));
  const { rows } = await pool.query(
    `SELECT id, event, ip, user_agent, metadata, created_at FROM security_events
      WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
    [userId, n],
  );
  return rows.map(r => ({
    id: r.id, event: r.event, ip: r.ip, userAgent: r.user_agent,
    metadata: sanitizeMetadata(r.metadata), createdAt: r.created_at,
  }));
}

module.exports = { record, listForUser, EVENTS, RETENTION_DAYS };
