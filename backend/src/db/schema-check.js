/**
 * Migration readiness (audit INF-02): the code must not serve against a database that lacks a
 * migration it ships with. Migrations are applied by hand (`node migrate.js`), so a deploy can
 * otherwise go live ahead of its schema change.
 *
 * Compares the migrations/*.sql files bundled with this build to schema_migrations (migrate.js
 * ledger; the login roles may read its filename column). A database AHEAD of the code (more
 * applied migrations than files) is fine: migrations are written to be backward compatible.
 */
const fs = require('fs');
const path = require('path');

const MIGRATIONS_DIR = path.join(__dirname, '../../migrations');

function bundledMigrations(dir = MIGRATIONS_DIR) {
  return fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
}

/** Bundled migrations not yet applied to the database behind `db` (a pool or client). */
async function missingMigrations(db, files = bundledMigrations()) {
  const { rows } = await db.query('SELECT filename FROM schema_migrations');
  const applied = new Set(rows.map(r => r.filename));
  return files.filter(f => !applied.has(f));
}

/** Throws (code SCHEMA_BEHIND) when a bundled migration has not been applied. */
async function assertSchemaCurrent(db, files) {
  const missing = await missingMigrations(db, files);
  if (missing.length > 0) {
    const err = new Error(`database is missing ${missing.length} migration(s): ${missing.join(', ')}. Run node migrate.js first.`);
    err.code = 'SCHEMA_BEHIND';
    err.missing = missing;
    throw err;
  }
}

/**
 * The same check at startup. The database may still be waking up (Neon sleeps when idle), and
 * exiting on one failed connection makes the platform start the whole process again, so a failure
 * to ask is tried `attempts` times. A missing migration is an answer: it is thrown at once.
 */
async function assertSchemaCurrentWithRetry(db, { attempts = 3, delayMs = 1000, files } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await assertSchemaCurrent(db, files);
    } catch (err) {
      if (err.code === 'SCHEMA_BEHIND' || attempt >= attempts) throw err;
      console.warn(`Schema check attempt ${attempt}/${attempts} failed (${err.code || err.message}); retrying`);
      await new Promise((resolve) => { setTimeout(resolve, delayMs); });
    }
  }
}

module.exports = { bundledMigrations, missingMigrations, assertSchemaCurrent, assertSchemaCurrentWithRetry, MIGRATIONS_DIR };
