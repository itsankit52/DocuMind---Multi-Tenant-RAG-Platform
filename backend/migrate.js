/**
 * DocuMind migration runner.
 *
 *   npm run migrate                 (development: uses DATABASE_URL)
 *   docker compose -f docker-compose.prod.yml run --rm migrate   (production)
 *
 * - Ordered: applies migrations/NNN_*.sql in filename order.
 * - Tracked: each applied file is recorded in schema_migrations with its SHA-256; applied files
 *   are skipped. An applied file whose content changed aborts the run (add a new migration instead).
 * - Transactional: each file runs in its own transaction, so a failure leaves no partial file applied.
 * - Serialized: a PostgreSQL advisory lock prevents two runners (e.g. two deploys) racing. Each
 *   file's transaction also takes a transaction-level lock and re-checks the ledger, which holds
 *   even through a pooled (PgBouncer) endpoint where a session lock does not (audit DB-11).
 * - In order: a pending file that sorts before an already applied one aborts the run (a file
 *   inserted into history would otherwise be applied out of order).
 * - Verified: afterwards every table with organization_id, and every table documind_app can
 *   reach, must have row-level security with policies (forced unless listed as by design).
 * - Never drops or recreates the database.
 *
 * Connects with MIGRATION_DATABASE_URL (schema owner) when set, otherwise DATABASE_URL.
 * Login role passwords are applied when provided: DB_RUNTIME_PASSWORD (documind_runtime),
 * DB_API_PASSWORD (documind_api, migration 012) and DB_WORKER_PASSWORD (documind_worker, 013).
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const MIGRATION_LOCK_KEY = 742014; // arbitrary constant shared by all runners

// Earlier checksums (LF and CRLF) of migrations later edited for managed Postgres, where the
// owner is not a superuser. The edits keep superuser behaviour identical, so databases that
// applied the earlier text remain valid. Never add an entry for a change in behaviour.
const EQUIVALENT_CHECKSUMS = {
  // Audit DB-02: NOLOGIN documind_app when the owner is not a superuser (Neon)
  '002_setup_app_role.sql': [
    '11deb438c0de0a5c8bb1a07488cae002b1ce175e89d1b25b05441d753cc675bf',
    '2c146ef1e9611be7185bdbe4a9f85110569e8ea701c8630a144af433ed8e8283',
  ],
  '007_runtime_service_role.sql': [
    '990bcc198eb3c2fe7311d02490c73c502b00b176ced33dd989e5f4352e03bfb3',
    'b1bd1e5cdd528827c05e4341dd661143e1729229cd704c665aeaa3bcd3ce28fe',
  ],
  '012_api_role_and_token_routing.sql': [
    '12386e71a91adce0cd2fdf224e8fc2e22ce72633dd40baea0703f3ac201ce4b8',
    'f736affedb7271feda1cdf5be6a166e7a6b7a06902c7890fe5fa16ea499c1e3d',
  ],
  '013_worker_role.sql': [
    'ab6ad0a180a5087f2cf5f097d7c4abe5a9e8ddd09248e7933b1f2b595bace9c3',
    '709490ac076ef61d8d950bd795ea341dbaa1bbabf3f207f6ab1b5fdbad8263a9',
  ],
  // Audit DB-04: the backfill now also works for an owner without BYPASSRLS (LF and CRLF forms
  // of the version applied before the fix)
  '020_document_cleanup.sql': [
    'e1985a98b468cd6b3422eb9dadb934923f67401a80c3b8dddc0a6b4c943d8e97',
    '3ffc7219932bb5a40049bd23b7e4013b3ef6629874ab7fae35d0da78bc7f1e63',
  ],
};

/** Tables documind_app may use without row-level security (no tenant data in them). */
const APP_TABLES_WITHOUT_RLS = new Set(['organizations']);
// Migration 022 (audit MT-01): these two tables use RLS without FORCE on purpose. Every runtime
// role is policy-bound (documind_app per tenant, the login roles by named policies); only the
// table owner (migrations, backups) is exempt. They must still have RLS + policies.
const UNFORCED_BY_DESIGN = new Set(['memberships', 'outbox_events']);

/**
 * Audit DB-11: pending files that sort before the newest applied one. Such a file was inserted
 * into history (or a branch merged late) and would be applied out of order.
 */
function outOfOrder(files, appliedNames) {
  const newest = [...appliedNames].filter(f => files.includes(f)).sort().pop();
  if (!newest) return [];
  return files.filter(f => !appliedNames.has(f) && f < newest);
}

/**
 * Audit DB-11: row-level security problems, as table names with a reason. Checks every table that
 * holds tenant data (has organization_id) or that documind_app can reach, not only tables that
 * already have RLS.
 */
async function rlsProblems(client) {
  const { rows } = await client.query(`
    SELECT c.relname AS table, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
           (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname)::int AS policies,
           EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped) AS tenant_data,
           (EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'documind_app')
             AND has_table_privilege('documind_app', c.oid, 'SELECT, INSERT, UPDATE, DELETE')) AS app_access
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
     ORDER BY c.relname`);
  const problems = [];
  for (const r of rows) {
    const mustHaveRls = r.rls || r.tenant_data || (r.app_access && !APP_TABLES_WITHOUT_RLS.has(r.table));
    if (!mustHaveRls) continue;
    if (!r.rls) problems.push(`${r.table} (no row-level security)`);
    else if (r.policies === 0) problems.push(`${r.table} (no policies)`);
    else if (!r.forced && !UNFORCED_BY_DESIGN.has(r.table)) problems.push(`${r.table} (not forced)`);
  }
  for (const t of UNFORCED_BY_DESIGN) {
    if (!rows.some(r => r.table === t && r.rls)) problems.push(`${t} (no row-level security)`);
  }
  return { problems, tables: rows.filter(r => r.rls).map(r => ({ table: r.table, forced: r.forced, policies: r.policies })) };
}

function log(message, extra = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), service: 'documind-migrate', message, ...extra }));
}

async function setRolePassword(client, role, password) {
  // ALTER ROLE cannot take bind parameters; format(%L) quotes the literal server-side.
  const { rows } = await client.query('SELECT format($1, $2::text) AS sql', [`ALTER ROLE ${role} WITH LOGIN PASSWORD %L`, password]);
  await client.query(rows[0].sql);
}

async function runMigrations() {
  const connectionString = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('MIGRATION_DATABASE_URL or DATABASE_URL must be set');
    process.exit(1);
  }
  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  let exitCode = 0;

  try {
    log('Starting database migrations');
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   TEXT PRIMARY KEY,
        checksum   TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);

    const { rows: appliedRows } = await client.query('SELECT filename, checksum FROM schema_migrations');
    const applied = new Map(appliedRows.map(r => [r.filename, r.checksum]));

    const migrationsDir = path.join(__dirname, 'migrations');
    const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();
    let appliedCount = 0;

    const late = outOfOrder(files, new Set(applied.keys()));
    if (late.length > 0) {
      throw new Error(`Pending migrations sort before an applied one: ${late.join(', ')}. Rename them after the newest applied file.`);
    }
    const unknown = [...applied.keys()].filter(f => !files.includes(f));
    if (unknown.length > 0) log('Applied migrations not present in this build (newer code ran before?)', { files: unknown });

    for (const file of files) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
      const checksum = sha(sql);
      // The same file may be checked out with LF (git, Docker) or CRLF (Windows) line endings;
      // either form matches. Any other change is still a mismatch.
      const lf = sql.replace(/\r\n/g, '\n');
      const accepted = [checksum, sha(lf), sha(lf.replace(/\n/g, '\r\n')), ...(EQUIVALENT_CHECKSUMS[file] || [])];

      if (applied.has(file)) {
        if (!accepted.includes(applied.get(file))) {
          throw new Error(`Migration ${file} was modified after it was applied (checksum mismatch). Create a new migration instead.`);
        }
        continue;
      }

      const started = Date.now();
      log('Applying migration', { file });
      await client.query('BEGIN');
      try {
        // Transaction-level lock + re-check: safe even when the session lock above did not hold
        // (pooled endpoint) and another runner applied this file in the meantime.
        await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
        const { rows: done } = await client.query('SELECT 1 FROM schema_migrations WHERE filename = $1', [file]);
        if (done.length > 0) {
          await client.query('COMMIT');
          log('Migration already applied by another runner', { file });
          continue;
        }
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [file, checksum]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed and was rolled back: ${err.message}`);
      }
      appliedCount += 1;
      log('Applied migration', { file, durationMs: Date.now() - started });
    }

    // The migration ledger is not application data.
    await client.query('REVOKE ALL ON schema_migrations FROM PUBLIC');
    await client.query(`DO $$ BEGIN
      IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'documind_app') THEN REVOKE ALL ON schema_migrations FROM documind_app; END IF;
      IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'documind_runtime') THEN REVOKE ALL ON schema_migrations FROM documind_runtime; END IF;
      -- Audit INF-02: the API refuses to start while a bundled migration is missing (filenames only).
      IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'documind_api') THEN GRANT SELECT (filename) ON schema_migrations TO documind_api; END IF;
    END $$`);

    if (process.env.DB_RUNTIME_PASSWORD) {
      await setRolePassword(client, 'documind_runtime', process.env.DB_RUNTIME_PASSWORD);
      log('Runtime role password applied', { role: 'documind_runtime' });
    }
    // Least-privilege logins (NOBYPASSRLS). Created by 012/013 with no password (unusable)
    // until one is applied here.
    for (const [role, variable] of [['documind_api', 'DB_API_PASSWORD'], ['documind_worker', 'DB_WORKER_PASSWORD']]) {
      if (process.env[variable]) {
        await setRolePassword(client, role, process.env[variable]);
        log('Login role password applied', { role });
      }
    }
    if (process.env.NODE_ENV === 'production') {
      // documind_app is only a SET ROLE target; its development password must not grant logins.
      await client.query('ALTER ROLE documind_app NOLOGIN');
      log('documind_app login disabled (production)');
    }

    log('Migrations complete', { applied: appliedCount, total: files.length });

    // Verify row-level security on every tenant table and every table documind_app can reach.
    const { problems, tables } = await rlsProblems(client);
    log('RLS verification', { tables });
    if (problems.length > 0) {
      throw new Error(`RLS verification failed for: ${problems.join(', ')}`);
    }
  } catch (err) {
    console.error(JSON.stringify({ time: new Date().toISOString(), service: 'documind-migrate', level: 'error', message: 'Migration failed', error: err.message }));
    exitCode = 1;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => {});
    client.release();
    await pool.end();
  }
  if (exitCode) process.exit(exitCode);
}

if (require.main === module) {
  runMigrations();
}

module.exports = runMigrations;
module.exports.EQUIVALENT_CHECKSUMS = EQUIVALENT_CHECKSUMS;
module.exports.outOfOrder = outOfOrder;
module.exports.rlsProblems = rlsProblems;
