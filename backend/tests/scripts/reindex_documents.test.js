/**
 * Audit INF-05 — scripts/reindex-documents.js can rebuild vectors after the Qdrant collection is
 * lost: --all selects every ready document whatever its embedding version, and --doc one document.
 * Real PostgreSQL (documind_test); the selection runs under RLS like the script does.
 */
const crypto = require('crypto');
const { pool } = require('../../src/db');
const { withTenantTransaction } = require('../../src/db/transaction');
const { parseArgs, findCandidates } = require('../../scripts/reindex-documents');
const h = require('../streaming/stream.helpers');

const CURRENT = 'current-model:v1';
let org;
let other;
const docs = {};

async function addDoc(o, name, status, chunkVersion) {
  const { rows: [d] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, $3, $3, 'application/pdf', 10, $4, $5) RETURNING id`,
    [o.orgId, o.users.admin.id, name, `reindex-test/${crypto.randomUUID()}.pdf`, status],
  );
  if (chunkVersion !== undefined) {
    await pool.query(
      `INSERT INTO document_chunks (organization_id, document_id, chunk_index, content, page_start, page_end, character_count, embedding_version)
       SELECT $1, $2, i, 'chunk ' || i, 1, 1, 7, $3 FROM generate_series(0, 1) i`,
      [o.orgId, d.id, chunkVersion],
    );
  }
  return d.id;
}

const select = (opts, o = org) => withTenantTransaction(o.orgId, (client) => findCandidates(client, { version: CURRENT, ...opts }))
  .then(rows => rows.map(r => r.id).sort());

beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('rx', ['admin']);
  other = await h.createOrgWithUsers('rx2', ['admin']);
  docs.current = await addDoc(org, 'current.pdf', 'ready', CURRENT);
  docs.legacy = await addDoc(org, 'legacy.pdf', 'ready', 'old-model:v0');
  docs.failed = await addDoc(org, 'failed.pdf', 'failed');
  docs.processing = await addDoc(org, 'processing.pdf', 'processing');
  docs.otherOrg = await addDoc(other, 'other.pdf', 'ready', CURRENT);
});
afterAll(async () => {
  await h.truncateAll();
  await pool.end();
});

describe('INF-05: reindex selection', () => {
  test('default: only ready documents embedded with another version', async () => {
    expect(await select({})).toEqual([docs.legacy]);
    expect(await select({ includeFailed: true })).toEqual([docs.legacy, docs.failed].sort());
  });

  test('--all: every ready document of the organization, whatever its version', async () => {
    expect(await select({ all: true })).toEqual([docs.current, docs.legacy].sort());
    expect(await select({ all: true, includeFailed: true })).toEqual([docs.current, docs.legacy, docs.failed].sort());
    // Never a processing document, never another tenant's
    expect(await select({ all: true })).not.toContain(docs.processing);
    expect(await select({ all: true })).not.toContain(docs.otherOrg);
  });

  test('--doc: exactly that document, even when it is already current', async () => {
    expect(await select({ docId: docs.current })).toEqual([docs.current]);
    expect(await select({ docId: docs.processing })).toEqual([]); // not ready
    expect(await select({ docId: docs.otherOrg })).toEqual([]); // RLS: another organization
    expect(await select({ docId: docs.otherOrg }, other)).toEqual([docs.otherOrg]);
  });

  test('arguments', () => {
    const org1 = '0190f7a2-0000-7000-8000-000000000001';
    const doc1 = '0190f7a2-0000-7000-8000-000000000002';
    expect(parseArgs(['--all', '--limit', '5'])).toMatchObject({ all: true, limit: 5, apply: false });
    expect(parseArgs(['--org', org1, '--doc', doc1, '--apply'])).toMatchObject({ org: org1, doc: doc1, apply: true });
    expect(() => parseArgs(['--doc', doc1])).toThrow('--doc requires --org');
    expect(() => parseArgs(['--org', org1, '--doc', 'nope'])).toThrow('--doc must be a document UUID');
    expect(() => parseArgs(['--everything'])).toThrow('Unknown argument');
  });
});
