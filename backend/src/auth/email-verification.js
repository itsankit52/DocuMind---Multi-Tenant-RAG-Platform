/**
 * Email verification for password sign-up (Phase 5.2, H1; migration 018).
 *
 * register → a PENDING row in email_verifications + an emailed one-time link. No users row exists
 * until the link is used, so an unverified account can never sign in or be added to an
 * organization by email.
 *
 * The response never reveals whether the address already has an account (finding L1): both cases
 * send one email. A new address gets a verification link; an existing one gets a notice that
 * someone tried to sign up with it.
 *
 * The password is chosen when the link is used, not at sign-up (audit SEC-02): a sign-up request
 * proves nothing about the mailbox, so a password submitted with it could be an attacker's
 * (pre-registration takeover). Every link therefore only lets the mailbox holder choose the
 * password, and links requested by someone else are harmless to the owner. Using a link consumes
 * every other pending link for that address.
 */

const crypto = require('crypto');
const argon2 = require('argon2');
const { pool } = require('../db');
const env = require('../config/env');
const AppError = require('../utils/AppError');
const userRepo = require('../repositories/user.repository');
const mailer = require('../email/mailer');
const logger = require('../observability/logger');
const { getRedisClient, withTimeout } = require('../middleware/rate-limiter');

const MAX_PENDING_PER_EMAIL = 5; // per TTL window: bounds mail sent to one mailbox
// Audit SEC-09: "someone tried to sign up" notices per existing address per day. Without a cap,
// repeated sign-ups with a known address could use up the email provider's quota.
const MAX_NOTICES_PER_EMAIL = 3;
const NOTICE_WINDOW_SECONDS = 24 * 60 * 60;
const REDIS_TIMEOUT_MS = 1000;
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

/**
 * Count one notice for this address; false once the daily cap is reached. If Redis is
 * unreachable the notice is sent (the per-IP sign-up limiter still applies).
 */
async function noticeAllowed(email) {
  try {
    const client = getRedisClient();
    if (!client.isOpen) await withTimeout(client.connect(), REDIS_TIMEOUT_MS, 'connect');
    const key = `signup-notice:${hashOf(email)}`;
    const [, sent] = await withTimeout(
      client.multi().set(key, '0', { EX: NOTICE_WINDOW_SECONDS, NX: true }).incr(key).exec(),
      REDIS_TIMEOUT_MS, 'signup-notice',
    );
    return sent <= MAX_NOTICES_PER_EMAIL;
  } catch (err) {
    logger.warn('Sign-up notice counter unavailable; sending', { event: 'signup_notice_counter_failed', errorType: err && err.name });
    return true;
  }
}

/** Start a password sign-up. Resolves the same way whether or not the address has an account. */
async function startRegistration({ email, fullName }) {
  if (env.EMAIL_PROVIDER === 'disabled') throw unavailable();

  if (await userRepo.findByEmail(email)) {
    if (!(await noticeAllowed(email))) {
      // Same response; no further notice to this mailbox today.
      logger.warn('Sign-up notice limit reached', { event: 'signup_notice_limit' });
      return;
    }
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
    `INSERT INTO email_verifications (email, full_name, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(hours => $4))`,
    [email, fullName || null, hashOf(token), env.EMAIL_VERIFICATION_TTL_HOURS],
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
 * Use a verification link and choose the password. Creates the account → { created: true }, or
 * { created: false } when the address already has an account (another link or Google sign-up
 * was used first; that account's password is not changed).
 */
async function verifyEmail(token, password) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw invalidLink();
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    throw new AppError('Password must be between 8 and 128 characters long.', 400);
  }
  // Hashed before the transaction, so no row lock is held during the deliberately slow hash.
  const passwordHash = await argon2.hash(password);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [pending] } = await client.query(
      `SELECT id, email, full_name FROM email_verifications
        WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at >= now()
        FOR UPDATE`,
      [hashOf(token)],
    );
    if (!pending) {
      await client.query('ROLLBACK').catch(() => {}); // audit BE-10: never mask the original error
      throw invalidLink();
    }
    await client.query(
      'UPDATE email_verifications SET consumed_at = now() WHERE email = $1 AND consumed_at IS NULL',
      [pending.email],
    );
    const { rows: [exists] } = await client.query('SELECT 1 FROM users WHERE lower(btrim(email)) = lower(btrim($1))', [pending.email]);
    let userId = null;
    if (!exists) {
      ({ rows: [{ id: userId }] } = await client.query(
        'INSERT INTO users (email, password_hash, full_name) VALUES ($1, $2, $3) RETURNING id',
        [pending.email, passwordHash, pending.full_name],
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
