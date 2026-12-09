/**
 * Performance Phase 2, P2-2 — the bulk chunk INSERT no longer returns the chunk text over the
 * network; the text is taken from the input it just wrote. Pins: same returned row shape and values
 * as RETURNING *, the raw database result carries no text, conflict (re-insert) path, exact text
 * round trip (unicode), and Qdrant content_hash unchanged end to end. Runs against documind_test.
 */
const crypto = require('crypto');
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const { withTenantTransaction } = require('../../src/db/transaction');
const chunkRepo = require('../../src/repositories/chunk.repository');
const minioService = require('../../src/storage/minio.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const qdrantService = require('../../src/vector/qdrant.service');
const DocumentProcessor = require('../../src/workers/processor');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

let A;
const ROLLBACK = new Error('rollback');
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

async function docFor(org) {
  const { rows: [doc] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, 'p22.pdf', 'p22.pdf', 'application/pdf', 10, $3, 'uploaded') RETURNING *`,
    [org.orgId, org.users.admin.id, `p22-test/${crypto.randomUUID()}.pdf`]);
  return doc;
}

const sampleChunks = [
  { chunkIndex: 0, content: 'Plain ASCII chunk.', pageStart: 1, pageEnd: 1, characterCount: 18 },
  { chunkIndex: 1, content: 'Unicode: naïve café — 日本語 🚀\n\ttabs and  double  spaces ', pageStart: 1, pageEnd: 2, characterCount: 50 },
  { chunkIndex: 2, content: "Quotes ' \" and backslash \\ and $1 placeholders", pageStart: null, pageEnd: null, characterCount: 44 },
];

async function inRolledBackTx(orgId, fn) {
  let value;
  await withTenantTransaction(orgId, async (c) => { value = await fn(c); throw ROLLBACK; }).catch((e) => { if (e !== ROLLBACK) throw e; });
  return value;
}

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('p22-a', ['admin']);
  await minioService.ensureBucketExists();
});

afterEach(() => { jest.restoreAllMocks(); });

afterAll(async () => {
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

describe('P2-2: chunk insert without returning the text', () => {
  test('returned rows equal SELECT * of the stored rows (same columns and values), text included', async () => {
    const doc = await docFor(A);
    const { inserted, stored } = await inRolledBackTx(A.orgId, async c => ({
      inserted: await chunkRepo.insertChunks(c, { organizationId: A.orgId, documentId: doc.id, chunks: sampleChunks }),
      stored: (await c.query('SELECT * FROM document_chunks WHERE document_id = $1 ORDER BY chunk_index', [doc.id])).rows,
    }));
    const byIndex = rows => [...rows].sort((a, b) => a.chunk_index - b.chunk_index);
    expect(byIndex(inserted)).toEqual(stored);
    for (const row of inserted) expect(row.content).toBe(sampleChunks[row.chunk_index].content);
  });

  test('the database result itself carries no chunk text', async () => {
    const doc = await docFor(A);
    const raw = await inRolledBackTx(A.orgId, async (c) => {
      const spy = jest.spyOn(c, 'query');
      await chunkRepo.insertChunks(c, { organizationId: A.orgId, documentId: doc.id, chunks: sampleChunks });
      const call = spy.mock.calls.findIndex(([text]) => /INSERT INTO document_chunks/.test(text));
      const text = spy.mock.calls[call][0];
      const result = await spy.mock.results[call].value;
      spy.mockRestore();
      return { text, fields: result.fields.map(f => f.name), rows: result.rows };
    });
    expect(raw.fields).not.toContain('content');
    expect(raw.text).not.toMatch(/RETURNING \*/);
    for (const row of raw.rows) expect(row).not.toHaveProperty('content');
  });

  test('conflict path (same document and chunk_index): the new text is stored and returned', async () => {
    const doc = await docFor(A);
    const result = await inRolledBackTx(A.orgId, async (c) => {
      await chunkRepo.insertChunks(c, { organizationId: A.orgId, documentId: doc.id, chunks: sampleChunks });
      const replaced = sampleChunks.map(ch => ({ ...ch, content: `${ch.content} (v2)`, characterCount: ch.characterCount + 5 }));
      const rows = await chunkRepo.insertChunks(c, { organizationId: A.orgId, documentId: doc.id, chunks: replaced });
      const stored = (await c.query('SELECT chunk_index, content FROM document_chunks WHERE document_id = $1 ORDER BY chunk_index', [doc.id])).rows;
      return { rows, stored };
    });
    expect(result.rows.map(r => r.content).sort()).toEqual(result.stored.map(r => r.content).sort());
    expect(result.stored.every(r => r.content.endsWith(' (v2)'))).toBe(true);
  });

  test('worker end to end: every Qdrant content_hash equals sha256 of the stored chunk text', async () => {
    // WinAnsi-encodable text (the fixture's standard font); emoji/CJK are covered at repository level above
    const pdf = await createTestPdf(['Page one: naïve café — tenant isolation and retrieval.', 'Page two: “quoted” text and symbols © ® ± ½ €.']);
    const key = `p22-test/${crypto.randomUUID()}.pdf`;
    await minioService.uploadObject(key, pdf, 'application/pdf');
    const { rows: [doc] } = await pool.query(
      `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
       VALUES ($1, $2, 'p22.pdf', 'p22.pdf', 'application/pdf', $3, $4, 'uploaded') RETURNING *`,
      [A.orgId, A.users.admin.id, pdf.length, key]);
    const { rows: [job] } = await pool.query(
      `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts)
       VALUES ($1, $2, 'text_extraction', 'queued', 0, 3) RETURNING *`, [A.orgId, doc.id]);
    const settled = [];
    await new DocumentProcessor('p22-worker').processJob(
      { event: 'document.process', jobId: job.id, documentId: doc.id, organizationId: A.orgId, version: 1 },
      { ack: () => settled.push('ack'), nack: () => settled.push('nack'), retry: () => settled.push('retry') });
    expect(settled).toEqual(['ack']);
    const { rows: chunks } = await pool.query('SELECT id, chunk_index, content FROM document_chunks WHERE document_id = $1', [doc.id]);
    expect(chunks.length).toBeGreaterThan(0);
    const res = await qdrantService._request(`/collections/${env.QDRANT_COLLECTION}/points/scroll`, {
      method: 'POST',
      body: JSON.stringify({ limit: 100, with_payload: true, filter: { must: [{ key: 'document_id', match: { value: doc.id } }] } }),
    });
    const points = res.result.points;
    expect(points).toHaveLength(chunks.length);
    const byId = new Map(chunks.map(c => [c.id, c]));
    for (const p of points) {
      const c = byId.get(p.id);
      expect(c).toBeDefined();
      expect(p.payload.content_hash).toBe(sha256(c.content));
      expect(p.payload.chunk_index).toBe(c.chunk_index);
    }
  });
});
