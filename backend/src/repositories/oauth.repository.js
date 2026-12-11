/**
 * oauth_accounts / users access for Google sign-in (migration 009 schema, unchanged).
 *
 * Runs as the API login role (documind_api): identity data is not tenant data, and since
 * migration 022 (audit MT-01) the RLS-bound tenant role documind_app can no longer read
 * password_hash or touch oauth_accounts at all. documind_api holds exactly what is used here:
 * users SELECT/INSERT + UPDATE (full_name, avatar_url, updated_at), oauth_accounts
 * SELECT/INSERT/UPDATE (UPDATE only for the FOR UPDATE row locks).
 */

const { pool } = require('../db');

const PROVIDER_GOOGLE = 'google';

/** Run fn(client) in a READ COMMITTED transaction as the API login role. */
async function withAppRole(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const USER_COLUMNS = 'id, email, full_name, status, avatar_url, (password_hash IS NOT NULL) AS has_password';

const repo = {
  withAppRole,
  PROVIDER_GOOGLE,

  /** The user linked to this provider identity (row locked for the rest of the transaction). */
  async findUserByProviderIdentity(db, provider, providerUserId) {
    const { rows } = await db.query(
      `SELECT u.id, u.email, u.full_name, u.status, u.avatar_url, (u.password_hash IS NOT NULL) AS has_password
       FROM oauth_accounts oa JOIN users u ON u.id = oa.user_id
       WHERE oa.provider = $1 AND oa.provider_user_id = $2
       FOR UPDATE OF oa`,
      [provider, providerUserId],
    );
    return rows[0];
  },

  async findUserByEmail(db, email) {
    const { rows } = await db.query(`SELECT ${USER_COLUMNS} FROM users WHERE lower(btrim(email)) = lower(btrim($1))`, [email]);
    return rows[0];
  },

  /** Lock a user row (linking: serializes concurrent link attempts for the same user). */
  async findUserForUpdate(db, userId) {
    const { rows } = await db.query(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1 FOR UPDATE`, [userId]);
    return rows[0];
  },

  async findProviderLinkForUser(db, userId, provider) {
    const { rows } = await db.query(
      'SELECT id FROM oauth_accounts WHERE user_id = $1 AND provider = $2', [userId, provider]);
    return rows[0];
  },

  /** Google-only account: no password (password_hash NULL, migration 009). */
  async createUser(db, { email, fullName, avatarUrl }) {
    const { rows } = await db.query(
      `INSERT INTO users (email, password_hash, full_name, avatar_url)
       VALUES ($1, NULL, $2, $3)
       RETURNING ${USER_COLUMNS}`,
      [email, fullName, avatarUrl],
    );
    return rows[0];
  },

  async linkProvider(db, { userId, provider, providerUserId }) {
    await db.query(
      'INSERT INTO oauth_accounts (user_id, provider, provider_user_id) VALUES ($1, $2, $3)',
      [userId, provider, providerUserId],
    );
  },

  /** Refresh the avatar, and fill the name only when the user has none (never overwrite it). */
  async updateProfileFromProvider(db, userId, { fullName, avatarUrl }) {
    await db.query(
      `UPDATE users
       SET avatar_url = COALESCE($2, avatar_url),
           full_name = COALESCE(NULLIF(full_name, ''), $3),
           updated_at = now()
       WHERE id = $1`,
      [userId, avatarUrl, fullName],
    );
  },

  /** Sign-in methods for the account page: { password, google }. */
  async getAuthMethods(userId) {
    return withAppRole(async (db) => {
      const { rows: [row] } = await db.query(
        `SELECT (u.password_hash IS NOT NULL) AS password,
                EXISTS (SELECT 1 FROM oauth_accounts oa WHERE oa.user_id = u.id AND oa.provider = $2) AS google
         FROM users u WHERE u.id = $1`,
        [userId, PROVIDER_GOOGLE],
      );
      return row || { password: false, google: false };
    });
  },
};

module.exports = repo;
