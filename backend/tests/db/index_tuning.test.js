/**
 * Audit DB-06 / DB-09 (migration 027): duplicate indexes are gone, the stale-job and analytics
 * indexes exist, and the email lookup uses the normalized unique index. Plans are checked with
 * sequential scans disabled (tiny test tables would otherwise always be scanned).
 */
const { pool } = require('../../src/db');

const indexes = async () => (await pool.query(
  "SELECT indexname FROM pg_indexes WHERE schemaname = 'public'")).rows.map(r => r.indexname);

async function plan(sql, params) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL enable_seqscan = off');
    const { rows } = await client.query(`EXPLAIN ${sql}`, params);
    return rows.map(r => r['QUERY PLAN']).join('\n');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

afterAll(() => pool.end());

test('duplicates dropped, their unique twins kept, new indexes present', async () => {
  const names = await indexes();
  for (const gone of ['idx_users_email', 'idx_organizations_slug', 'idx_chunks_doc_index']) expect(names).not.toContain(gone);
  for (const kept of ['users_email_key', 'organizations_slug_key', 'document_chunks_document_id_chunk_index_key', 'uidx_users_email_normalized']) expect(names).toContain(kept);
  for (const added of ['idx_doc_jobs_status_updated', 'idx_doc_jobs_org_created', 'idx_messages_org_created']) expect(names).toContain(added);
});

test('the login/registration email lookup can use the normalized unique index', async () => {
  // The exact statement in src/repositories/user.repository.js
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../src/repositories/user.repository.js'), 'utf8');
  const sql = /'(SELECT \* FROM users WHERE [^']+)'/.exec(src)[1];
  expect(await plan(sql, ['A@Example.com'])).toContain('uidx_users_email_normalized');
});

test('the stale-job sweep can use (status, updated_at)', async () => {
  const p = await plan(
    "SELECT id FROM document_processing_jobs WHERE status IN ('pending', 'queued', 'retrying') AND updated_at < now() - interval '30 minutes' ORDER BY updated_at LIMIT 50");
  expect(p).toContain('idx_doc_jobs_status_updated');
});
