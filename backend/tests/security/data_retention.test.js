/**
 * Audit DB-03 — data that can no longer be used is deleted:
 *   - a deleted document's chunks (its full text) once its file/vector cleanup completes
 *   - expired or used sign-up links, password reset links, expired refresh tokens (API)
 *   - published outbox events after 7 days (worker, migration 025)
 * Real PostgreSQL (documind_test). Storage and vector removal are stubbed.
 */
const crypto = require('crypto');
const { pool } = require('../../src/db');
const minioService = require('../../src/storage/minio.service');
const qdrantService = require('../../src/vector/qdrant.service');
const { cleanupDeletedDocument } = require('../../src/documents/document-cleanup');
const { purgeExpiredIdentityRows } = require('../../src/auth/identity-retention');
const { purgePublishedOutbox } = require('../../src/queue/outbox.relay');
const h = require('../streaming/stream.helpers');

const hash = () => crypto.randomBytes(32).toString('hex');
let org;

beforeAll(async () => {
  await h.truncateAll();
  await pool.query('TRUNCATE password_resets, refresh_tokens');
  org = await h.createOrgWithUsers('ret', ['admin']);
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await h.truncateAll();
  await pool.end();
});

async function documentWithCitation() {
  const { rows: [doc] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, 'gone.pdf', 'gone.pdf', 'application/pdf', 10, $3, 'ready') RETURNING id, storage_key`,
    [org.orgId, org.users.admin.id, `ret/${crypto.randomUUID()}.pdf`],
  );
  const { rows: chunks } = await pool.query(
    `INSERT INTO document_chunks (organization_id, document_id, chunk_index, content, page_start, page_end, character_count)
     SELECT $1, $2, i, 'secret text ' || i, 1, 1, 13 FROM generate_series(0, 2) i RETURNING id`,
    [org.orgId, doc.id],
  );
  const { rows: [conv] } = await pool.query(
    'INSERT INTO conversations (organization_id, user_id) VALUES ($1, $2) RETURNING id', [org.orgId, org.users.admin.id]);
  const { rows: [msg] } = await pool.query(
    `INSERT INTO messages (conversation_id, organization_id, role, content) VALUES ($1, $2, 'assistant', 'answer') RETURNING id`,
    [conv.id, org.orgId]);
  await pool.query(
    `INSERT INTO citations (message_id, document_id, organization_id, chunk_id, chunk_index, document_name, page_number)
     VALUES ($1, $2, $3, $4, 0, 'gone.pdf', 1)`,
    [msg.id, doc.id, org.orgId, chunks[0].id]);
  await pool.query('UPDATE documents SET deleted_at = now() WHERE id = $1', [doc.id]);
  return { doc, msgId: msg.id };
}
const chunkCount = async (docId) => (await pool.query('SELECT count(*)::int n FROM document_chunks WHERE document_id = $1', [docId])).rows[0].n;

describe('DB-03: deleted documents', () => {
  test('completed cleanup deletes the chunks; earlier citations keep name and page', async () => {
    jest.spyOn(minioService, 'deleteObject').mockResolvedValue();
    jest.spyOn(qdrantService, 'deleteByDocument').mockResolvedValue();
    const { doc, msgId } = await documentWithCitation();

    expect(await cleanupDeletedDocument({ organizationId: org.orgId, documentId: doc.id, storageKey: doc.storage_key })).toBe(true);
    expect(await chunkCount(doc.id)).toBe(0);
    const { rows: [cit] } = await pool.query('SELECT chunk_id, document_name, page_number, chunk_index FROM citations WHERE message_id = $1', [msgId]);
    expect(cit).toEqual({ chunk_id: null, document_name: 'gone.pdf', page_number: 1, chunk_index: 0 });
  });

  test('a failed cleanup keeps the chunks for the retry', async () => {
    jest.spyOn(minioService, 'deleteObject').mockRejectedValue(new Error('storage down'));
    const { doc } = await documentWithCitation();
    expect(await cleanupDeletedDocument({ organizationId: org.orgId, documentId: doc.id, storageKey: doc.storage_key })).toBe(false);
    expect(await chunkCount(doc.id)).toBe(3);
  });

  test('a live (not deleted) document never loses its chunks', async () => {
    jest.spyOn(minioService, 'deleteObject').mockResolvedValue();
    jest.spyOn(qdrantService, 'deleteByDocument').mockResolvedValue();
    const { doc } = await documentWithCitation();
    await pool.query('UPDATE documents SET deleted_at = NULL WHERE id = $1', [doc.id]);
    await cleanupDeletedDocument({ organizationId: org.orgId, documentId: doc.id, storageKey: doc.storage_key });
    expect(await chunkCount(doc.id)).toBe(3);
  });
});

describe('DB-03: sign-in data (API)', () => {
  test('expired or used links and expired refresh tokens are deleted; usable ones stay', async () => {
    const ev = async (expires, consumed = null) => (await pool.query(
      `INSERT INTO email_verifications (email, token_hash, expires_at, consumed_at) VALUES ('r@documind.test', $1, $2, $3) RETURNING id`,
      [hash(), expires, consumed])).rows[0].id;
    const pr = async (expires, consumed = null) => (await pool.query(
      'INSERT INTO password_resets (user_id, token_hash, expires_at, consumed_at) VALUES ($1, $2, $3, $4) RETURNING id',
      [org.users.admin.id, hash(), expires, consumed])).rows[0].id;
    const rt = async (expires) => (await pool.query(
      'INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at) VALUES ($1, gen_random_uuid(), $2, $3) RETURNING id',
      [org.users.admin.id, hash(), expires])).rows[0].id;
    const ago = (days) => new Date(Date.now() - days * 86400000);
    const ahead = (days) => new Date(Date.now() + days * 86400000);

    const keep = [await ev(ahead(1)), await ev(ago(0.5)), await pr(ahead(0.04)), await pr(ahead(0.04), ago(0.5)), await rt(ahead(7)), await rt(ago(0.5))];
    const gone = [await ev(ago(2)), await ev(ahead(1), ago(2)), await pr(ago(2)), await pr(ahead(0.04), ago(3)), await rt(ago(2))];

    expect(await purgeExpiredIdentityRows()).toEqual({ emailVerifications: 2, passwordResets: 2, refreshTokens: 1 });
    const { rows } = await pool.query(
      `SELECT id FROM email_verifications UNION ALL SELECT id FROM password_resets UNION ALL SELECT id FROM refresh_tokens`);
    const left = rows.map(r => r.id);
    for (const id of keep) expect(left).toContain(id);
    for (const id of gone) expect(left).not.toContain(id);
  });
});

describe('DB-03: outbox (worker)', () => {
  test('only published events older than 7 days are deleted', async () => {
    const add = async (status, publishedDaysAgo) => (await pool.query(
      `INSERT INTO outbox_events (organization_id, aggregate_type, aggregate_id, event_type, payload, status, published_at, created_at)
       VALUES ($1, 'document', gen_random_uuid(), 'document.uploaded', '{}'::jsonb, $2,
               CASE WHEN $3::float IS NULL THEN NULL ELSE now() - make_interval(secs => $3::float * 86400) END,
               now() - interval '30 days')
       RETURNING id`, [org.orgId, status, publishedDaysAgo])).rows[0].id;
    const old = await add('published', 8);
    const recent = await add('published', 6);
    const pending = await add('pending', null);
    const failed = await add('failed', null);

    expect(await purgePublishedOutbox()).toBe(1);
    const { rows } = await pool.query('SELECT id FROM outbox_events');
    const left = rows.map(r => r.id);
    expect(left).not.toContain(old);
    expect(left).toEqual(expect.arrayContaining([recent, pending, failed]));
  });

  test('the worker login role may delete outbox events; the tenant role may not', async () => {
    const { rows: [p] } = await pool.query(`SELECT
      has_table_privilege('documind_worker', 'outbox_events', 'DELETE') AS worker,
      has_table_privilege('documind_app', 'outbox_events', 'DELETE') AS app`);
    expect(p).toEqual({ worker: true, app: false });
  });
});
