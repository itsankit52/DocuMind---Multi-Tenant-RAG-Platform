/**
 * Password reset by email and password change (audit SEC-04; migration 024).
 *
 * Reset: requestReset(email) emails a one-time link (`/reset-password#token=…`, fragment so the
 * token never reaches a server log or Referer header) when the address belongs to an active
 * account. The answer is the same whether or not it does (no account enumeration).
 * resetPassword(token, password) sets the new password, consumes every open link of the account,
 * revokes every refresh token and records password_changed_at, so every existing session ends
 * (the auth middleware rejects access tokens issued earlier).
 *
 * Change: changePassword(userId, current, next) re-checks the current password, then does the
 * same session revocation; the caller starts a fresh session for the current browser.
 *
 * password_changed_at comes from the API's clock (the one that signs access tokens), so a token
 * signed right after the change is never mistaken for an older one because of DB clock skew.
 */

const crypto = require('crypto');
const argon2 = require('argon2');
const { pool } = require('../db');
const env = require('../config/env');
const AppError = require('../utils/AppError');
const userRepo = require('../repositories/user.repository');
const mailer = require('../email/mailer');
const logger = require('../observability/logger');

const RESET_TTL_MINUTES = 60;
const MAX_OPEN_LINKS_PER_ACCOUNT = 3; // per TTL window: bounds mail sent to one mailbox
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url

const hashOf = (token) => crypto.createHash('sha256').update(token).digest('hex');
const baseUrl = () => (env.APP_BASE_URL || '').replace(/\/$/, '');

function resetMessage(to, token) {
  const url = `${baseUrl()}/reset-password#token=${token}`;
  return {
    to,
    subject: 'Reset your DocuMind password',
    text: `Someone asked to reset the password of the DocuMind account for this email address.\n\n`
      + `To choose a new password, open this link:\n\n${url}\n\n`
      + `This link expires in ${RESET_TTL_MINUTES} minutes and can be used once. Using it signs out every `
      + `session of this account. If you did not ask for this, ignore this email; your password stays the same.`,
    html: `<p>Someone asked to reset the password of the DocuMind account for this email address.</p>`
      + `<p><a href="${url}">Choose a new password</a></p>`
      + `<p>This link expires in ${RESET_TTL_MINUTES} minutes and can be used once. Using it signs out every `
      + `session of this account. If you did not ask for this, ignore this email; your password stays the same.</p>`,
  };
}

const unavailable = () => new AppError('Password reset by email is temporarily unavailable. Please try again later.', 503);
const invalidLink = () => new AppError('This password reset link is invalid or has expired.', 400);

function checkPassword(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    throw new AppError('Password must be between 8 and 128 characters long.', 400);
  }
}

/** Email a reset link if `email` belongs to an active account. Same outcome either way. */
async function requestReset(email) {
  if (env.EMAIL_PROVIDER === 'disabled') throw unavailable();
  const user = await userRepo.findByEmail(email);
  if (!user || user.status !== 'active') return;

  const { rows: [{ open }] } = await pool.query(
    `WITH cleanup AS (
       DELETE FROM password_resets
        WHERE user_id = $1 AND (expires_at < now() OR consumed_at IS NOT NULL)
     )
     SELECT count(*)::int AS open FROM password_resets
      WHERE user_id = $1 AND consumed_at IS NULL AND expires_at >= now()`,
    [user.id],
  );
  if (open >= MAX_OPEN_LINKS_PER_ACCOUNT) {
    logger.warn('Password reset link limit reached', { event: 'password_reset_limit' });
    return;
  }

  const token = crypto.randomBytes(32).toString('base64url');
  await pool.query(
    `INSERT INTO password_resets (user_id, token_hash, expires_at)
     VALUES ($1, $2, now() + make_interval(mins => $3))`,
    [user.id, hashOf(token), RESET_TTL_MINUTES],
  );
  try {
    await mailer.send(resetMessage(user.email, token));
  } catch (err) {
    // Never delivered: drop the row so failed sends do not use up the per-account limit.
    await pool.query('DELETE FROM password_resets WHERE token_hash = $1', [hashOf(token)])
      .catch(() => logger.warn('Could not remove an undelivered reset link', { event: 'password_reset_cleanup_failed' }));
    if (err instanceof mailer.EmailUnavailableError) throw unavailable();
    throw err;
  }
}

/** Set the password and end every session of the account, in one transaction. */
async function setPasswordAndRevokeSessions(client, userId, passwordHash) {
  await client.query(
    'UPDATE users SET password_hash = $2, password_changed_at = $3, updated_at = now() WHERE id = $1',
    [userId, passwordHash, new Date()],
  );
  await client.query('UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
}

/** Use a reset link → { userId }. */
async function resetPassword(token, password) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw invalidLink();
  checkPassword(password);
  const passwordHash = await argon2.hash(password); // before the transaction: no lock held while hashing
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [link] } = await client.query(
      `SELECT pr.user_id FROM password_resets pr JOIN users u ON u.id = pr.user_id
        WHERE pr.token_hash = $1 AND pr.consumed_at IS NULL AND pr.expires_at >= now() AND u.status = 'active'
        FOR UPDATE OF pr`,
      [hashOf(token)],
    );
    if (!link) {
      await client.query('ROLLBACK').catch(() => {}); // audit BE-10: never mask the original error
      throw invalidLink();
    }
    await client.query('UPDATE password_resets SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL', [link.user_id]);
    await setPasswordAndRevokeSessions(client, link.user_id, passwordHash);
    await client.query('COMMIT');
    return { userId: link.user_id };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Change the password of a signed-in user (current password required). */
async function changePassword(userId, currentPassword, newPassword, { verifyCurrentPassword }) {
  checkPassword(newPassword);
  await verifyCurrentPassword(userId, currentPassword); // 401 'Incorrect password.' otherwise
  const passwordHash = await argon2.hash(newPassword);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await setPasswordAndRevokeSessions(client, userId, passwordHash);
    // Any open reset link would otherwise still work after the change.
    await client.query('UPDATE password_resets SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL', [userId]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { requestReset, resetPassword, changePassword, RESET_TTL_MINUTES, MAX_OPEN_LINKS_PER_ACCOUNT };
