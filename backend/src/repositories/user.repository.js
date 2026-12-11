const { pool } = require('../db');

class UserRepository {
  async findByEmail(email) {
    const { rows } = await pool.query(
      // Audit DB-06: the same expression as the unique index uidx_users_email_normalized (011)
      'SELECT * FROM users WHERE lower(btrim(email)) = lower(btrim($1))',
      [email]
    );
    return rows[0];
  }

  /** `db` defaults to the pool; invitation acceptance passes its transaction client. */
  async findById(id, db = pool) {
    const { rows } = await db.query(
      'SELECT id, email, full_name, status FROM users WHERE id = $1',
      [id]
    );
    return rows[0];
  }

  /**
   * For the auth middleware only (API login role): the account plus password_changed_at, which
   * the tenant role cannot read (migration 024). Access tokens issued before it are refused.
   */
  async findForAuth(id) {
    const { rows } = await pool.query(
      'SELECT id, email, full_name, status, password_changed_at FROM users WHERE id = $1',
      [id]
    );
    return rows[0];
  }

  /** The stored password hash, or null (Google-only account / unknown user). Never returned to clients. */
  async findPasswordHash(id) {
    const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [id]);
    return rows[0] ? rows[0].password_hash : null;
  }
  // No create(): password accounts are created only from a verified email link
  // (src/auth/email-verification.js, Phase 5.2).
}

module.exports = new UserRepository();
