/**
 * Audit MT-02: RLS isolates organizations, not people. Message and citation reads therefore also
 * require the conversation's owner, so a colleague in the same organization gets nothing even
 * if a caller skipped the conversation lookup. Real PostgreSQL (documind_test).
 */
const { pool } = require('../../src/db');
const { withTenantTransaction } = require('../../src/db/transaction');
const messageRepo = require('../../src/repositories/message.repository');
const citationRepo = require('../../src/repositories/citation.repository');
const h = require('../streaming/stream.helpers');

let org;
let convId;
let assistantId;
beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('mt02', ['admin', 'member']);
  const { rows: [conv] } = await pool.query(
    'INSERT INTO conversations (organization_id, user_id, title) VALUES ($1, $2, $3) RETURNING id', [org.orgId, org.users.member.id, 'private']);
  convId = conv.id;
  await pool.query(
    "INSERT INTO messages (conversation_id, organization_id, user_id, role, content, idempotency_key) VALUES ($1, $2, $3, 'user', 'q', 'k-1')",
    [convId, org.orgId, org.users.member.id]);
  const { rows: [a] } = await pool.query(
    "INSERT INTO messages (conversation_id, organization_id, role, content) VALUES ($1, $2, 'assistant', 'a') RETURNING id", [convId, org.orgId]);
  assistantId = a.id;
  const { rows: [doc] } = await pool.query(
    "INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status) VALUES ($1, $2, 'doc.pdf', 'doc.pdf', 'application/pdf', 1, 'k/doc.pdf', 'ready') RETURNING id",
    [org.orgId, org.users.member.id]);
  await pool.query(
    "INSERT INTO citations (message_id, organization_id, document_id, document_name, chunk_index, relevance_score) VALUES ($1, $2, $3, 'doc.pdf', 0, 0.9)",
    [assistantId, org.orgId, doc.id]);
});
afterAll(async () => {
  await h.truncateAll();
  await pool.end();
});

const inOrg = (fn) => withTenantTransaction(org.orgId, fn);

test('the owner reads messages, the idempotent message and citations', async () => {
  const me = org.users.member.id;
  await inOrg(async (c) => {
    expect(await messageRepo.getConversationMessages(c, convId, { userId: me })).toHaveLength(2);
    expect(await messageRepo.getConversationMessages(c, convId, { userId: me, limit: 1 })).toHaveLength(1);
    expect(await messageRepo.findByIdempotencyKey(c, convId, 'k-1', me)).not.toBeNull();
    expect(await citationRepo.getCitationsByMessageId(c, assistantId, me)).toHaveLength(1);
    expect(await citationRepo.getCitationsByConversationId(c, convId, me)).toHaveLength(1);
  });
});

test('a colleague in the same organization reads nothing', async () => {
  const other = org.users.admin.id;
  await inOrg(async (c) => {
    expect(await messageRepo.getConversationMessages(c, convId, { userId: other })).toEqual([]);
    expect(await messageRepo.getConversationMessages(c, convId, { userId: other, limit: 5 })).toEqual([]);
    expect(await messageRepo.findByIdempotencyKey(c, convId, 'k-1', other)).toBeNull();
    expect(await citationRepo.getCitationsByMessageId(c, assistantId, other)).toEqual([]);
    expect(await citationRepo.getCitationsByConversationId(c, convId, other)).toEqual([]);
  });
});

test('a read without the owner is a programming error', async () => {
  await inOrg(async (c) => {
    await expect(messageRepo.getConversationMessages(c, convId)).rejects.toThrow('userId');
    await expect(messageRepo.findByIdempotencyKey(c, convId, 'k-1')).rejects.toThrow('userId');
    await expect(citationRepo.getCitationsByMessageId(c, assistantId)).rejects.toThrow('userId');
    await expect(citationRepo.getCitationsByConversationId(c, convId)).rejects.toThrow('userId');
  });
});

// Audit DB-10: a source without a document id is skipped; the others are stored.
test('createCitations skips a source without documentId instead of failing the transaction', async () => {
  const { rows: [doc] } = await pool.query('SELECT id FROM documents WHERE organization_id = $1 LIMIT 1', [org.orgId]);
  const rows = await inOrg((c) => citationRepo.createCitations(c, {
    messageId: assistantId,
    organizationId: org.orgId,
    sources: [
      { documentId: null, documentName: 'ghost.pdf', chunkIndex: 1, score: 0.5 },
      { documentId: doc.id, documentName: 'doc.pdf', chunkIndex: 2, score: 0.4 },
    ],
  }));
  expect(rows).toHaveLength(1);
  expect(rows[0].chunk_index).toBe(2);
  expect(await inOrg((c) => citationRepo.createCitations(c, { messageId: assistantId, organizationId: org.orgId, sources: [{ documentName: 'x' }] }))).toEqual([]);
});
