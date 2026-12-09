/**
 * Performance Phase 2, P1-4 — the four finalisation writes (chunks embedded, document ready, job
 * completed, completion audit) are one statement of data-modifying CTEs. Pins: identical persisted
 * values to the four separate statements, RLS/WITH CHECK on every sub-statement, all-or-nothing
 * behaviour when the document disappears, and the end-to-end worker result.
 * Runs against documind_test, local MinIO/Qdrant and the fake Cloudflare provider.
 */
const crypto = require('crypto');
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const { withTenantTransaction } = require('../../src/db/transaction');
const minioService = require('../../src/storage/minio.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const qdrantService = require('../../src/vector/qdrant.service');
const embeddingService = require('../../src/embeddings/embedding.service');
const jobRepo = require('../../src/repositories/job.repository');
const chunkRepo = require('../../src/repositories/chunk.repository');
const auditRepo = require('../../src/repositories/audit.repository');
const DocumentProcessor = require('../../src/workers/processor');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

let A;
let B;
let samplePdf;
const ROLLBACK = new Error('rollback');

/** A processing-state document with 3 chunks and a claimed job, inserted directly (owner). */
async function claimedFixture(org) {
  const { rows: [doc] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, 'p14.pdf', 'p14.pdf', 'application/pdf', 10, $3, 'uploaded') RETURNING *`,
    [org.orgId, org.users.admin.id, `p14-test/${crypto.randomUUID()}.pdf`],
  );
  const { rows: [job] } = await pool.query(
    `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts, worker_id, locked_at, started_at, error_log)
     VALUES ($1, $2, 'text_extraction', 'processing', 2, 3, 'p14-worker', now(), now(), 'previous attempt error') RETURNING *`,
    [org.orgId, doc.id],
  );
  const { rows: chunks } = await pool.query(
    `INSERT INTO document_chunks (organization_id, document_id, chunk_index, content, page_start, page_end, character_count, embedding_error)
     SELECT $1, $2, i, 'chunk ' || i, 1, 1, 7, 'old error' FROM generate_series(0, 2) i RETURNING id`,
    [org.orgId, doc.id],
  );
  return { doc, job, chunkIds: chunks.map(c => c.id) };
}

const auditInput = (org, f) => ({
  organizationId: org.orgId,
  actorId: org.users.admin.id,
  resourceId: f.doc.id,
  metadata: { jobId: f.job.id, workerId: 'p14-worker', chunkCount: 3, vectorCount: 3, numPages: 1, durationMs: 5 },
});

/** Persisted state of a fixture as seen INSIDE the given transaction client (volatile columns removed). */
async function snapshot(c, f) {
  const doc = (await c.query('SELECT status, deleted_at FROM documents WHERE id = $1', [f.doc.id])).rows[0];
  const job = (await c.query(
    'SELECT status, stage, attempts, worker_id, error_log, locked_at IS NULL AS unlocked, finished_at FROM document_processing_jobs WHERE id = $1', [f.job.id])).rows[0];
  const chunks = (await c.query(
    'SELECT id, embedded_at IS NOT NULL AS embedded, embedding_version, embedding_error FROM document_chunks WHERE document_id = $1 ORDER BY chunk_index', [f.doc.id])).rows;
  const audits = (await c.query(
    "SELECT organization_id, actor_id, action, resource_id, metadata FROM audit_logs WHERE resource_id = $1 AND action = 'DOCUMENT_PROCESSING_COMPLETED'", [f.doc.id])).rows;
  return { doc, job, chunks, audits };
}

/** Run fn in a tenant transaction that is always rolled back; resolve with fn's value. */
async function inRolledBackTx(orgId, fn) {
  let value;
  await withTenantTransaction(orgId, async (c) => { value = await fn(c); throw ROLLBACK; }).catch((e) => { if (e !== ROLLBACK) throw e; });
  return value;
}

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('p14-a', ['admin']);
  B = await h.createOrgWithUsers('p14-b', ['admin']);
  await minioService.ensureBucketExists();
  samplePdf = await createTestPdf();
});

afterEach(() => { jest.restoreAllMocks(); });

afterAll(async () => {
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

describe('P1-4: combined finalisation statement', () => {
  test('[semantics] persists exactly what the four separate statements persisted', async () => {
    const f = await claimedFixture(A);
    const finishedAt = new Date('2026-12-09T10:00:00.000Z');
    const combined = await inRolledBackTx(A.orgId, async (c) => {
      expect(await jobRepo.completeProcessing(c, {
        jobId: f.job.id, documentId: f.doc.id, chunkIds: f.chunkIds, embeddingVersion: 'v-test', finishedAt, audit: auditInput(A, f),
      })).toBe(1);
      return snapshot(c, f);
    });
    const separate = await inRolledBackTx(A.orgId, async (c) => {
      await chunkRepo.markChunksEmbedded(c, f.chunkIds, 'v-test');
      const r = await c.query("UPDATE documents SET status = 'ready', updated_at = now() WHERE id = $1 AND deleted_at IS NULL", [f.doc.id]);
      expect(r.rowCount).toBe(1);
      await jobRepo.updateJobStatus(c, f.job.id, { status: 'completed', stage: 'completed', finishedAt });
      await auditRepo.log({ ...auditInput(A, f), action: 'DOCUMENT_PROCESSING_COMPLETED' }, c);
      return snapshot(c, f);
    });
    expect(combined).toEqual(separate);
    expect(combined.doc).toEqual({ status: 'ready', deleted_at: null });
    expect(combined.job).toEqual({ status: 'completed', stage: 'completed', attempts: 2, worker_id: 'p14-worker', error_log: 'previous attempt error', unlocked: true, finished_at: finishedAt });
    expect(combined.chunks.every(ch => ch.embedded && ch.embedding_version === 'v-test' && ch.embedding_error === null)).toBe(true);
    expect(combined.audits).toHaveLength(1);
    // both transactions rolled back: nothing persisted
    expect((await snapshot(pool, f)).doc.status).toBe('uploaded');
  });

  test('a deleted document returns 0, and the caller\'s rollback discards every other write', async () => {
    const f = await claimedFixture(A);
    await pool.query('UPDATE documents SET deleted_at = now() WHERE id = $1', [f.doc.id]);
    await expect(withTenantTransaction(A.orgId, async (c) => {
      const n = await jobRepo.completeProcessing(c, {
        jobId: f.job.id, documentId: f.doc.id, chunkIds: f.chunkIds, embeddingVersion: 'v', finishedAt: new Date(), audit: auditInput(A, f),
      });
      expect(n).toBe(0);
      throw new Error(`Document ${f.doc.id} not found or has been deleted.`);
    })).rejects.toThrow('not found or has been deleted');
    const after = await snapshot(pool, f);
    expect(after.job).toMatchObject({ status: 'processing', stage: 'text_extraction', unlocked: false, finished_at: null });
    expect(after.chunks.some(ch => ch.embedded)).toBe(false);
    expect(after.audits).toHaveLength(0);
  });

  test('RLS: a committed tenant-B transaction cannot touch tenant A\'s document, chunks or job', async () => {
    const f = await claimedFixture(A);
    const n = await withTenantTransaction(B.orgId, c => jobRepo.completeProcessing(c, {
      jobId: f.job.id, documentId: f.doc.id, chunkIds: f.chunkIds, embeddingVersion: 'v', finishedAt: new Date(),
      audit: auditInput(B, f), // B's own organisation: allowed by WITH CHECK, so the statement commits
    }));
    expect(n).toBe(0);
    const after = await snapshot(pool, f);
    expect(after.doc.status).toBe('uploaded');
    expect(after.job).toMatchObject({ status: 'processing', stage: 'text_extraction', finished_at: null });
    expect(after.chunks.some(ch => ch.embedded)).toBe(false);
  });

  test('RLS WITH CHECK: the audit sub-statement cannot write a row for another organisation', async () => {
    const f = await claimedFixture(A);
    await expect(withTenantTransaction(B.orgId, c => jobRepo.completeProcessing(c, {
      jobId: f.job.id, documentId: f.doc.id, chunkIds: f.chunkIds, embeddingVersion: 'v', finishedAt: new Date(), audit: auditInput(A, f),
    }))).rejects.toMatchObject({ code: '42501' });
    expect((await snapshot(pool, f)).audits).toHaveLength(0);
  });

  test('worker end to end: one finalisation statement, final state and audit as before, 11 statements per job', async () => {
    const key = `p14-test/${crypto.randomUUID()}.pdf`;
    await minioService.uploadObject(key, samplePdf, 'application/pdf');
    const { rows: [doc] } = await pool.query(
      `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
       VALUES ($1, $2, 'p14.pdf', 'p14.pdf', 'application/pdf', $3, $4, 'uploaded') RETURNING *`,
      [A.orgId, A.users.admin.id, samplePdf.length, key]);
    const { rows: [job] } = await pool.query(
      `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts)
       VALUES ($1, $2, 'text_extraction', 'queued', 0, 3) RETURNING *`, [A.orgId, doc.id]);
    const complete = jest.spyOn(jobRepo, 'completeProcessing');
    const logger = require('../../src/observability/logger');
    const info = jest.spyOn(logger, 'info');
    const settled = [];
    await new DocumentProcessor('p14-worker').processJob(
      { event: 'document.process', jobId: job.id, documentId: doc.id, organizationId: A.orgId, version: 1 },
      { ack: () => settled.push('ack'), nack: () => settled.push('nack'), retry: () => settled.push('retry') });
    expect(settled).toEqual(['ack']);
    expect(complete).toHaveBeenCalledTimes(1);
    const summary = info.mock.calls.filter(([m]) => m === 'worker.job.performance').map(([, s]) => s).pop();
    expect(summary).toMatchObject({ status: 'completed', postgresStatements: 11 });
    expect(summary.postgresByOperation).toEqual({ begin: 2, select: 2, update: 2, insert: 1, delete: 1, with: 1, commit: 2 });
    const s = await snapshot(pool, { doc, job });
    expect(s.doc.status).toBe('ready');
    expect(s.job).toMatchObject({ status: 'completed', stage: 'completed', attempts: 1, worker_id: 'p14-worker', unlocked: true });
    expect(s.job.finished_at).not.toBeNull();
    expect(s.chunks.length).toBeGreaterThan(0);
    expect(s.chunks.every(ch => ch.embedded && ch.embedding_version === embeddingService.version)).toBe(true);
    expect(s.audits).toHaveLength(1);
    expect(s.audits[0]).toMatchObject({ organization_id: A.orgId, actor_id: A.users.admin.id, resource_id: doc.id });
    expect(s.audits[0].metadata).toMatchObject({ jobId: job.id, workerId: 'p14-worker', chunkCount: s.chunks.length, vectorCount: s.chunks.length, numPages: 2 });
    expect(typeof s.audits[0].metadata.durationMs).toBe('number');
  });

  test('worker end to end: document gone at finalisation → permanent failure, nothing completed, vectors removed', async () => {
    const key = `p14-test/${crypto.randomUUID()}.pdf`;
    await minioService.uploadObject(key, samplePdf, 'application/pdf');
    const { rows: [doc] } = await pool.query(
      `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
       VALUES ($1, $2, 'p14.pdf', 'p14.pdf', 'application/pdf', $3, $4, 'uploaded') RETURNING *`,
      [A.orgId, A.users.admin.id, samplePdf.length, key]);
    const { rows: [job] } = await pool.query(
      `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts)
       VALUES ($1, $2, 'text_extraction', 'queued', 0, 3) RETURNING *`, [A.orgId, doc.id]);
    const real = jobRepo.completeProcessing;
    // Simulate the row disappearing just before finalisation (inside the same transaction).
    jest.spyOn(jobRepo, 'completeProcessing').mockImplementation(async (c, args) => {
      await c.query('UPDATE documents SET deleted_at = now() WHERE id = $1', [args.documentId]);
      return real(c, args);
    });
    jest.spyOn(rabbitmqService, 'publishDeadLetter').mockResolvedValue(true);
    const settled = [];
    await new DocumentProcessor('p14-worker').processJob(
      { event: 'document.process', jobId: job.id, documentId: doc.id, organizationId: A.orgId, version: 1 },
      { ack: () => settled.push('ack'), nack: () => settled.push('nack'), retry: () => settled.push('retry') });
    expect(settled).toEqual(['ack']);
    const s = await snapshot(pool, { doc, job });
    expect(s.job).toMatchObject({ status: 'failed', error_log: `Document ${doc.id} not found or has been deleted.` });
    expect(s.chunks).toHaveLength(0); // the processing transaction rolled back
    expect(s.audits).toHaveLength(0);
    const { result } = await qdrantService._request(`/collections/${env.QDRANT_COLLECTION}/points/count`, {
      method: 'POST', body: JSON.stringify({ exact: true, filter: { must: [{ key: 'document_id', match: { value: doc.id } }] } }),
    });
    expect(result.count).toBe(0);
  });
});
