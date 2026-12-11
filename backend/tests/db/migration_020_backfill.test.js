/**
 * Audit DB-04: the migration 020 backfill must also mark soft-deleted documents when the
 * migration owner has no BYPASSRLS (documents has FORCE ROW LEVEL SECURITY and no tenant is set).
 * Everything runs in one transaction that is rolled back: the owner change, the role and the rows
 * never persist. Real PostgreSQL (documind_test).
 */
const fs = require('fs');
const path = require('path');
const { pool } = require('../../src/db');
const h = require('../streaming/stream.helpers');

const SQL = fs.readFileSync(path.join(__dirname, '../../migrations/020_document_cleanup.sql'), 'utf8');
const BACKFILL = SQL.slice(SQL.indexOf('-- backfill:start'), SQL.indexOf('-- backfill:end'));

let org;
beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('db04', ['admin']);
});
afterAll(async () => {
  await h.truncateAll();
  await pool.end();
});

async function runAsPlainOwner(block) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [doc] } = await client.query(
      `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status, deleted_at)
       VALUES ($1, $2, 'old.pdf', 'old.pdf', 'application/pdf', 1, 'k/old.pdf', 'ready', now() - interval '1 day') RETURNING id`,
      [org.orgId, org.users.admin.id]);
    const owner = (await client.query('SELECT tableowner FROM pg_tables WHERE tablename = $1', ['documents'])).rows[0].tableowner;
    await client.query('CREATE ROLE db04_plain_owner NOLOGIN NOBYPASSRLS NOSUPERUSER');
    await client.query('GRANT USAGE ON SCHEMA public TO db04_plain_owner');
    await client.query('ALTER TABLE documents OWNER TO db04_plain_owner');
    await client.query('SET LOCAL ROLE db04_plain_owner');
    const { rows: [flags] } = await client.query(
      "SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user");
    let error = null;
    await client.query('SAVEPOINT b');
    try { await client.query(block); } catch (e) { error = e; await client.query('ROLLBACK TO SAVEPOINT b'); }
    await client.query('RESET ROLE');
    const { rows: [after] } = await client.query('SELECT cleanup_completed_at FROM documents WHERE id = $1', [doc.id]);
    const { rows: [rls] } = await client.query("SELECT relforcerowsecurity FROM pg_class WHERE oid = 'documents'::regclass");
    return { owner, flags, error, after, forced: rls.relforcerowsecurity };
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

test('the backfill marks earlier deletions for an owner without BYPASSRLS, and FORCE stays on', async () => {
  const r = await runAsPlainOwner(BACKFILL);
  expect(r.flags).toEqual({ rolbypassrls: false, rolsuper: false });
  expect(r.error).toBeNull();
  expect(r.after.cleanup_completed_at).not.toBeNull();
  expect(r.forced).toBe(true);
});

test('the old statement alone silently updated nothing (the defect)', async () => {
  const r = await runAsPlainOwner(
    'UPDATE documents SET cleanup_completed_at = deleted_at WHERE deleted_at IS NOT NULL AND cleanup_completed_at IS NULL');
  expect(r.error).toBeNull();
  expect(r.after.cleanup_completed_at).toBeNull();
});

test('nothing persisted: owner and role unchanged', async () => {
  const { rows } = await pool.query("SELECT 1 FROM pg_roles WHERE rolname = 'db04_plain_owner'");
  expect(rows).toEqual([]);
  const { rows: [t] } = await pool.query("SELECT tableowner FROM pg_tables WHERE tablename = 'documents'");
  expect(t.tableowner).not.toBe('db04_plain_owner');
});
