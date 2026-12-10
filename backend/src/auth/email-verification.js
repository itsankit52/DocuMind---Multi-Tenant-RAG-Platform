/**
 * Email verification for password sign-up (Phase 5.2, H1; migration 018).
 *
 * register → a PENDING row in email_verifications + an emailed one-time link. No users row exists
 * until the link is used, so an unverified account can never sign in or be added to an
 * organization by email.
 *
 * The response never reveals whether the address already has an account (finding L1): both cases
 * hash the password and send one email. A new address gets a verification link; an existing one
 * gets a notice that someone tried to sign up with it.
 *
 * Each pending row carries the password hash of its own attempt. The link that is used decides
 * the password, and using it consumes every other pending attempt for that address.
 */

const crypto = require('crypto');
const argon2 = require('argon2');
const { pool } = require('../db');
const env = require('../config/env');
const AppError = require('../utils/AppError');
const userRepo = require('../repositories/user.repository');
const mailer = require('../email/mailer');
const logger = require('../observability/logger');

const MAX_PENDING_PER_EMAIL = 5; // per TTL window: bounds mail sent to one mailbox
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url
const UNIQUE_VIOLATION = '23505';

const hashOf = (token) => crypto.createHash('sha256').update(token).digest('hex');

function verifyUrl(token) {
  // Fragment, like invitation links: the token never reaches a server log or Referer header.
  return `${(env.APP_BASE_URL || '').replace(/\/$/, '')}/verify-email#token=${token}`;
}

function verificationMessage(to, token) {
  const url = verifyUrl(token);
  const hours = env.EMAIL_VERIFICATION_TTL_HOURS;
  return {
    to,
    subject: 'Confirm your email for DocuMind',
    text: `Confirm your email address to finish creating your DocuMind account:\n\n${url}\n\n`
      + `This link expires in ${hours} hours and can be used once. If you did not sign up, ignore this email.`,
    html: `<p>Confirm your email address to finish creating your DocuMind account:</p>`
      + `<p><a href="${url}">Confirm email address</a></p>`
      + `<p>This link expires in ${hours} hours and can be used once. If you did not sign up, ignore this email.</p>`,
  };
}

function existingAccountMessage(to) {
  const signIn = `${(env.APP_BASE_URL || '').replace(/\/$/, '')}/login`;
  return {
    to,
    subject: 'Someone tried to create a DocuMind account with your email',
    text: `A DocuMind account already exists for this email address, so no new account was created.\n\n`
      + `If this was you, sign in instead: ${signIn}\nIf it was not you, no action is needed.`,
    html: `<p>A DocuMind account already exists for this email address, so no new account was created.</p>`
      + `<p>If this was you, <a href="${signIn}">sign in instead</a>. If it was not you, no action is needed.</p>`,
  };
}

const unavailable = () => new AppError(
  'Email sign-up is temporarily unavailable. Please try again later or continue with Google.', 503,
);

async function deliver(message) {
  try {
    await mailer.send(message);
  } catch (err) {
    if (err instanceof mailer.EmailUnavailableError) throw unavailable();
    throw err;
  }
}

/** Start a password sign-up. Resolves the same way whether or not the address has an account. */
async function startRegistration({ email, password, fullName }) {
  if (env.EMAIL_PROVIDER === 'disabled') throw unavailable();
  const passwordHash = await argon2.hash(password); // always: equal work for both outcomes

  if (await userRepo.findByEmail(email)) {
    await deliver(existingAccountMessage(email));
    return;
  }

  const token = crypto.randomBytes(32).toString('base64url');
  const { rows: [{ recent }] } = await pool.query(
    `WITH cleanup AS (
       DELETE FROM email_verifications
        WHERE email = $1 AND (expires_at < now() OR consumed_at IS NOT NULL)
     )
     SELECT count(*)::int AS recent FROM email_verifications
      WHERE email = $1 AND consumed_at IS NULL AND expires_at >= now()`,
    [email],
  );
  if (recent >= MAX_PENDING_PER_EMAIL) {
    // Same response; no further mail to this mailbox until older links expire.
    logger.warn('Sign-up verification limit reached', { event: 'email_verification_limit' });
    return;
  }
  await pool.query(
    `INSERT INTO email_verifications (email, password_hash, full_name, token_hash, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(hours => $5))`,
    [email, passwordHash, fullName || null, hashOf(token), env.EMAIL_VERIFICATION_TTL_HOURS],
  );
  try {
    await deliver(verificationMessage(email, token));
  } catch (err) {
    // The link never reached the mailbox: drop its row so failed sends do not use up the
    // per-address limit (otherwise a later attempt would answer 202 without sending anything).
    await pool.query('DELETE FROM email_verifications WHERE token_hash = $1', [hashOf(token)])
      .catch(() => logger.warn('Could not remove an undelivered sign-up link', { event: 'email_verification_cleanup_failed' }));
    throw err;
  }
}

const invalidLink = () => new AppError('This verification link is invalid or has expired.', 400);

/**
 * Use a verification link. Creates the account from that attempt → { created: true }, or
 * { created: false } when the address already has an account (another link was used first).
 */
async function verifyEmail(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw invalidLink();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [pending] } = await client.query(
      `SELECT id, email, password_hash, full_name FROM email_verifications
        WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at >= now()
        FOR UPDATE`,
      [hashOf(token)],
    );
    if (!pending) {
      await client.query('ROLLBACK');
      throw invalidLink();
    }
    await client.query(
      'UPDATE email_verifications SET consumed_at = now() WHERE email = $1 AND consumed_at IS NULL',
      [pending.email],
    );
    const { rows: [exists] } = await client.query('SELECT 1 FROM users WHERE lower(email) = $1', [pending.email]);
    let userId = null;
    if (!exists) {
      ({ rows: [{ id: userId }] } = await client.query(
        'INSERT INTO users (email, password_hash, full_name) VALUES ($1, $2, $3) RETURNING id',
        [pending.email, pending.password_hash, pending.full_name],
      ));
    }
    await client.query('COMMIT');
    return { created: !exists, userId };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    // A concurrent sign-up (e.g. Google) created the account first: the address is verified.
    if (err && err.code === UNIQUE_VIOLATION) return { created: false };
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { startRegistration, verifyEmail, MAX_PENDING_PER_EMAIL };
