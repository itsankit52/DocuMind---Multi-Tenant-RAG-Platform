const { pool } = require('../db');

class UserRepository {
  async findByEmail(email) {
    const { rows } = await pool.query(
      'SELECT * FROM users WHERE lower(email) = lower($1)',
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

  /** The stored password hash, or null (Google-only account / unknown user). Never returned to clients. */
  async findPasswordHash(id) {
    const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [id]);
    return rows[0] ? rows[0].password_hash : null;
  }
  // No create(): password accounts are created only from a verified email link
  // (src/auth/email-verification.js, Phase 5.2).
}

module.exports = new UserRepository();
