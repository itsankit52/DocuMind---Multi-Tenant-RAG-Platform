/**
 * Server-side refresh tokens (migration 017): rotation, reuse detection and revocation.
 *
 * A refresh token is still a signed JWT (typ 'refresh', HS256), but it is only accepted while its
 * record exists and is unrevoked. The record stores the SHA-256 of the token's random id (jti),
 * never the token itself.
 *
 *   - Every refresh consumes the presented token and issues a successor in the same family.
 *   - A consumed token presented again within REUSE_GRACE_MS (two tabs refreshing at once) gets a
 *     new successor; later, it is treated as theft: the whole family is revoked.
 *   - Logout revokes the family.
 *   - Tokens issued before this module (no record) are rejected: the user signs in once.
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { pool } = require('../db');
const env = require('../config/env');

const REUSE_GRACE_MS = 30 * 1000;
const ALGORITHM = 'HS256';

class RefreshTokenError extends Error {
  constructor(reason) {
    super('Invalid or expired refresh token.');
    this.name = 'RefreshTokenError';
    this.reason = reason; // 'invalid' | 'reused' (logged; never sent to the client)
  }
}

const hashOf = (jti) => crypto.createHash('sha256').update(String(jti)).digest('hex');

function verify(token, { ignoreExpiration = false } = {}) {
  let decoded;
  try {
    decoded = jwt.verify(token, env.JWT_REFRESH_SECRET, { algorithms: [ALGORITHM], ignoreExpiration });
  } catch (_) {
    throw new RefreshTokenError('invalid');
  }
  if (!decoded || decoded.typ !== 'refresh' || typeof decoded.jti !== 'string' || typeof decoded.userId !== 'string') {
    throw new RefreshTokenError('invalid');
  }
  return decoded;
}

/** Create and record a refresh token. `db` is the pool or a transaction client. */
async function issue(userId, { familyId = crypto.randomUUID(), db = pool } = {}) {
  const jti = crypto.randomBytes(32).toString('base64url');
  const token = jwt.sign({ userId, typ: 'refresh', fam: familyId }, env.JWT_REFRESH_SECRET, {
    algorithm: ALGORITHM,
    expiresIn: env.JWT_REFRESH_EXPIRATION,
    jwtid: jti,
  });
  const { exp } = jwt.decode(token);
  const { rows: [row] } = await db.query(
    `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at)
     VALUES ($1, $2, $3, to_timestamp($4)) RETURNING id`,
    [userId, familyId, hashOf(jti), exp],
  );
  // Housekeeping: this user's long-expired records are no longer useful for reuse detection.
  await db.query("DELETE FROM refresh_tokens WHERE user_id = $1 AND expires_at < now() - interval '1 day'", [userId]);
  return { token, id: row.id };
}

/**
 * Consume `token` and return { userId, token: successor }. Throws RefreshTokenError.
 */
async function rotate(token) {
  const decoded = verify(token);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [row] } = await client.query(
      `SELECT id, user_id, family_id, revoked_at, replaced_by, expires_at <= now() AS expired,
              revoked_at > now() - make_interval(secs => $2) AS within_grace
         FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE`,
      [hashOf(decoded.jti), REUSE_GRACE_MS / 1000],
    );
    if (!row || row.user_id !== decoded.userId || row.expired) {
      await client.query('ROLLBACK').catch(() => {}); // audit BE-10: never mask the original error
      throw new RefreshTokenError('invalid');
    }
    if (row.revoked_at) {
      // Rotated moments ago by a concurrent request: hand out another successor, but only while
      // the family is still live (audit SEC-03): logout and reuse detection revoke every live
      // token of the family, and a rotated token must not revive it inside the grace window.
      // Revoked by logout / reuse detection (no successor), or replayed later: revoke the family.
      const familyLive = row.replaced_by && row.within_grace && (await client.query(
        'SELECT 1 FROM refresh_tokens WHERE family_id = $1 AND revoked_at IS NULL AND expires_at > now() LIMIT 1',
        [row.family_id],
      )).rowCount > 0;
      if (!familyLive) {
        await client.query('UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL', [row.family_id]);
        await client.query('COMMIT');
        const reused = new RefreshTokenError('reused');
        reused.userId = row.user_id; // for the user's security events (Phase 5.6); never sent to clients
        throw reused;
      }
      const next = await issue(row.user_id, { familyId: row.family_id, db: client });
      await client.query('COMMIT');
      return { userId: row.user_id, token: next.token };
    }
    const next = await issue(row.user_id, { familyId: row.family_id, db: client });
    await client.query('UPDATE refresh_tokens SET revoked_at = now(), replaced_by = $2 WHERE id = $1', [row.id, next.id]);
    await client.query('COMMIT');
    return { userId: row.user_id, token: next.token };
  } catch (err) {
    if (!(err instanceof RefreshTokenError)) await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Revoke the family of `token` (logout). Unknown or malformed tokens are ignored. */
async function revokeFamily(token) {
  let decoded;
  try { decoded = verify(token, { ignoreExpiration: true }); } catch (_) { return false; }
  const { rowCount } = await pool.query(
    `UPDATE refresh_tokens SET revoked_at = now()
      WHERE family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = $1 AND user_id = $2)
        AND revoked_at IS NULL`,
    [hashOf(decoded.jti), decoded.userId],
  );
  return rowCount > 0;
}

/** The user id inside a validly signed refresh token (expired allowed), or null. */
function userIdOf(token) {
  try { return verify(token, { ignoreExpiration: true }).userId; } catch (_) { return null; }
}

/** Revoke every refresh token of a user (e.g. account deactivated). */
async function revokeAllForUser(userId) {
  await pool.query('UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
}

module.exports = { issue, rotate, revokeFamily, revokeAllForUser, userIdOf, RefreshTokenError, REUSE_GRACE_MS, hashOf };
