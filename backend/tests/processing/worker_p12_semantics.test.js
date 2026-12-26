/**
 * Performance Phase 2, Step 2 (P1-2) — behaviour that must be identical before and after removing
 * the two uncommitted job-stage UPDATEs and merging the document UPDATE + SELECT.
 * Tests named "[semantics]" were run against the code both before and after the change.
 * Runs against documind_test, local MinIO/Qdrant and the fake Cloudflare provider.
 */
const crypto = require('crypto');
const { Readable } = require('stream');
const { pool } = require('../../src/db');
const { withTenantTransaction } = require('../../src/db/transaction');
const minioService = require('../../src/storage/minio.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const qdrantService = require('../../src/vector/qdrant.service');
const embeddingService = require('../../src/embeddings/embedding.service');
const docRepo = require('../../src/repositories/document.repository');
const DocumentProcessor = require('../../src/workers/processor');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

let A;
let B;
let samplePdf;
const WORKER = 'p12-worker';
const processor = new DocumentProcessor(WORKER);
const settleLog = [];
const controls = { ack: () => settleLog.push('ack'), nack: () => settleLog.push('nack'), retry: () => settleLog.push('retry') };

async function queuedJob(org, buffer = samplePdf, mime = 'application/pdf') {
  const key = `p12-test/${crypto.randomUUID()}.pdf`;
  await minioService.uploadObject(key, buffer, mime);
  const { rows: [doc] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, 'p12.pdf', 'p12.pdf', $3, $4, $5, 'uploaded') RETURNING *`,
    [org.orgId, org.users.admin.id, mime, buffer.length, key],
  );
  const { rows: [job] } = await pool.query(
    `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts)
     VALUES ($1, $2, 'text_extraction', 'queued', 0, 3) RETURNING *`,
    [org.orgId, doc.id],
  );
  return { doc, job, payload: { event: 'document.process', jobId: job.id, documentId: doc.id, organizationId: org.orgId, version: 1 } };
}

const jobRow = async id => (await pool.query('SELECT * FROM document_processing_jobs WHERE id = $1', [id])).rows[0];
const docRow = async id => (await pool.query('SELECT * FROM documents WHERE id = $1', [id])).rows[0];
const chunkCount = async id => (await pool.query('SELECT count(*)::int AS n FROM document_chunks WHERE document_id = $1', [id])).rows[0].n;

/** Try a NOWAIT row lock on documents from a separate tenant transaction; returns 'ok' or the SQLSTATE. */
async function probeLock(orgId, table, id, mode) {
  try {
    await withTenantTransaction(orgId, c => c.query(`SELECT id FROM ${table} WHERE id = $1 FOR ${mode} NOWAIT`, [id]));
    return 'ok';
  } catch (err) {
    return err.code;
  }
}

async function waitUntil(predicate, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await h.sleep(20);
  }
}

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('p12-a', ['admin']);
  B = await h.createOrgWithUsers('p12-b', ['admin']);
  await minioService.ensureBucketExists();
  samplePdf = await createTestPdf();
});

beforeEach(() => { settleLog.length = 0; });
afterEach(() => { jest.restoreAllMocks(); });

afterAll(async () => {
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

describe('P1-2 behaviour', () => {
  test('[semantics] successful job: final job, document, chunk and audit state', async () => {
    const { doc, job, payload } = await queuedJob(A);
    await processor.processJob(payload, controls);
    expect(settleLog).toEqual(['ack']);
    const j = await jobRow(job.id);
    expect(j).toMatchObject({ status: 'completed', stage: 'completed', attempts: 1, worker_id: WORKER, locked_at: null, error_log: null });
    expect(j.finished_at).not.toBeNull();
    const d = await docRow(doc.id);
    expect(d).toMatchObject({ status: 'ready', deleted_at: null });
    const { rows: chunks } = await pool.query('SELECT embedded_at, embedding_version FROM document_chunks WHERE document_id = $1', [doc.id]);
    expect(chunks.length).toBeGreaterThan(0);
    for (const c of chunks) {
      expect(c.embedded_at).not.toBeNull();
      expect(c.embedding_version).toBe(embeddingService.version);
    }
    const { rows: audits } = await pool.query("SELECT metadata FROM audit_logs WHERE action = 'DOCUMENT_PROCESSING_COMPLETED' AND resource_id = $1", [doc.id]);
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata).toMatchObject({ jobId: job.id, workerId: WORKER, chunkCount: chunks.length, vectorCount: chunks.length });
  });

  test('[semantics] mid-run (after the old stage UPDATEs would have run): other sessions see only committed state, and the lock modes are unchanged', async () => {
    const { doc, job, payload } = await queuedJob(A);
    let release;
    const gate = new Promise(r => { release = r; });
    let reached = false;
    const original = qdrantService.upsertPoints.bind(qdrantService);
    jest.spyOn(qdrantService, 'upsertPoints').mockImplementation(async (...args) => { reached = true; await gate; return original(...args); });

    const run = processor.processJob(payload, controls);
    try {
      await waitUntil(() => reached, 'upsert to start');

      // The API's view (tenant transaction, documind_app): claim committed, nothing from the run visible
      const seen = await withTenantTransaction(A.orgId, async c => ({
        job: (await c.query('SELECT status, stage, attempts FROM document_processing_jobs WHERE id = $1', [job.id])).rows[0],
        doc: (await c.query('SELECT status FROM documents WHERE id = $1', [doc.id])).rows[0],
        chunks: (await c.query('SELECT count(*)::int AS n FROM document_chunks WHERE document_id = $1', [doc.id])).rows[0].n,
      }));
      expect(seen.job).toEqual({ status: 'processing', stage: 'text_extraction', attempts: 1 });
      expect(seen.doc).toEqual({ status: 'uploaded' });
      expect(seen.chunks).toBe(0);

      // documents row: FOR NO KEY UPDATE held → KEY SHARE (FK checks) still allowed; SHARE / NO KEY UPDATE / UPDATE blocked
      expect(await probeLock(A.orgId, 'documents', doc.id, 'KEY SHARE')).toBe('ok');
      expect(await probeLock(A.orgId, 'documents', doc.id, 'SHARE')).toBe('55P03');
      expect(await probeLock(A.orgId, 'documents', doc.id, 'NO KEY UPDATE')).toBe('55P03');
      expect(await probeLock(A.orgId, 'documents', doc.id, 'UPDATE')).toBe('55P03');
      // job row: FOR UPDATE held → even KEY SHARE blocked
      expect(await probeLock(A.orgId, 'document_processing_jobs', job.id, 'KEY SHARE')).toBe('55P03');
    } finally {
      release();
      await run;
    }
    expect(settleLog).toEqual(['ack']);
    expect(await jobRow(job.id)).toMatchObject({ status: 'completed', stage: 'completed' });
    expect((await docRow(doc.id)).status).toBe('ready');
  });

  test('[semantics] document soft-deleted before processing: permanent "not found" failure, no provider calls', async () => {
    const { doc, job, payload } = await queuedJob(A);
    await pool.query('UPDATE documents SET deleted_at = now() WHERE id = $1', [doc.id]);
    const dlq = jest.spyOn(rabbitmqService, 'publishDeadLetter').mockResolvedValue(true);
    const embed = jest.spyOn(embeddingService, 'embedTexts');
    const download = jest.spyOn(minioService, 'getObjectStream');
    await processor.processJob(payload, controls);
    expect(settleLog).toEqual(['ack']);
    expect(dlq).toHaveBeenCalledTimes(1);
    expect(download).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
    const j = await jobRow(job.id);
    expect(j.status).toBe('failed');
    expect(j.error_log).toBe(`Document ${doc.id} not found or has been deleted.`);
    const d = await docRow(doc.id);
    expect(d.status).toBe('failed');
    expect(d.deleted_at).not.toBeNull();
    expect(await chunkCount(doc.id)).toBe(0);
  });

  const transientCases = [
    ['embedding failure', () => jest.spyOn(embeddingService, 'embedTexts').mockRejectedValueOnce(new Error('Workers AI upstream 503'))],
    ['Qdrant delete failure', () => jest.spyOn(qdrantService, 'deleteByDocument').mockRejectedValueOnce(new Error('Qdrant delete timeout'))],
    ['Qdrant upsert failure', () => jest.spyOn(qdrantService, 'upsertPoints').mockRejectedValueOnce(new Error('Qdrant upsert 502'))],
    ['B2 download failure', () => jest.spyOn(minioService, 'getObjectStream').mockRejectedValueOnce(new Error('B2 connection reset'))],
  ];
  test.each(transientCases)('[semantics] %s: retried, everything from the attempt rolled back', async (_label, inject) => {
    const { doc, job, payload } = await queuedJob(A);
    inject();
    await processor.processJob(payload, controls);
    expect(settleLog).toEqual(['retry']);
    const j = await jobRow(job.id);
    expect(j).toMatchObject({ status: 'retrying', stage: 'text_extraction', attempts: 1, locked_at: null, finished_at: null });
    expect(j.error_log).toBeTruthy();
    expect((await docRow(doc.id)).status).toBe('uploaded');
    expect(await chunkCount(doc.id)).toBe(0);
  });

  // Phase 3: a connection dropped in the middle of the file used to fail the whole attempt
  test('[semantics] download dropped mid-file: continued, the job completes on its first attempt', async () => {
    const { doc, job, payload } = await queuedJob(A);
    const original = minioService.getObjectStream.bind(minioService);
    jest.spyOn(minioService, 'getObjectStream').mockImplementationOnce(async (key) => {
      const source = await original(key);
      const file = Buffer.concat(await source.toArray());
      const dropped = Readable.from((function* half() {
        yield file.subarray(0, Math.floor(file.length / 2));
        throw Object.assign(new Error('aborted'), { code: 'ECONNRESET' });
      }()));
      return Object.assign(dropped, { headers: source.headers });
    });
    const ranged = jest.spyOn(minioService.client, 'getPartialObject');
    await processor.processJob(payload, controls);
    expect(settleLog).toEqual(['ack']);
    expect(ranged.mock.calls.filter(c => c[2] > 0)).toHaveLength(1);
    expect(await jobRow(job.id)).toMatchObject({ status: 'completed', attempts: 1 });
    expect((await docRow(doc.id)).status).toBe('ready');
    expect(await chunkCount(doc.id)).toBeGreaterThan(0);
  });

  // Audit DOC-09: the same bytes always fail the same way, so a corrupt PDF fails at once
  // (no retries), rolled back, with a readable reason.
  test('[semantics] corrupt PDF: permanent failure on the first attempt, rolled back', async () => {
    const { doc, job, payload } = await queuedJob(A, Buffer.from('%PDF-1.4 this is not a real pdf body'));
    const dlq = jest.spyOn(rabbitmqService, 'publishDeadLetter').mockResolvedValue(true);
    await processor.processJob(payload, controls);
    expect(settleLog).toEqual(['ack']);
    expect(dlq).toHaveBeenCalledWith(expect.anything(), 'Unsupported document: The file is not a valid PDF.');
    const j = await jobRow(job.id);
    expect(j).toMatchObject({ status: 'failed', stage: 'text_extraction', attempts: 1 });
    expect(j.error_log).toBe('Unsupported document: The file is not a valid PDF.');
    expect((await docRow(doc.id)).status).toBe('failed');
    expect(await chunkCount(doc.id)).toBe(0);
  });

  test('[semantics] message naming tenant B for a tenant A job: dead-lettered, nothing claimed or changed', async () => {
    const { doc, job, payload } = await queuedJob(A);
    const dlq = jest.spyOn(rabbitmqService, 'publishDeadLetter').mockResolvedValue(true);
    await processor.processJob({ ...payload, organizationId: B.orgId }, controls);
    expect(settleLog).toEqual(['ack']);
    expect(dlq).toHaveBeenCalledWith(expect.anything(), 'Job record not found in PostgreSQL');
    expect(await jobRow(job.id)).toMatchObject({ status: 'queued', attempts: 0, worker_id: null });
    expect((await docRow(doc.id)).status).toBe('uploaded');
  });

  test('[semantics] FORCE row level security still enabled on all 8 tenant tables', async () => {
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relrowsecurity AND relforcerowsecurity");
    expect(rows[0].n).toBe(8);
  });

  describe('[repo] markProcessing (the merged statement)', () => {
    const rollback = new Error('rollback');
    /** Run fn in a tenant transaction that is always rolled back; resolve with fn's value. */
    async function inRolledBackTx(orgId, fn) {
      let value;
      await withTenantTransaction(orgId, async c => { value = await fn(c); throw rollback; }).catch(e => { if (e !== rollback) throw e; });
      return value;
    }

    test('returns the same row the old UPDATE + SELECT pair returned (values as seen inside the transaction)', async () => {
      const { doc } = await queuedJob(A);
      const merged = await inRolledBackTx(A.orgId, c => docRepo.markProcessing(c, doc.id));
      const oldPair = await inRolledBackTx(A.orgId, async c => {
        await c.query("UPDATE documents SET status = 'processing', updated_at = now() WHERE id = $1 AND deleted_at IS NULL", [doc.id]);
        return docRepo.findById(c, doc.id);
      });
      const strip = r => ({ ...r, updated_at: undefined }); // now() differs between the two transactions
      expect(strip(merged)).toEqual(strip(oldPair));
      expect(merged.status).toBe('processing');
      expect((await docRow(doc.id)).status).toBe('uploaded'); // both rolled back
    });

    test('tenant B cannot see or modify tenant A\'s document (RLS)', async () => {
      const { doc } = await queuedJob(A);
      const asB = await inRolledBackTx(B.orgId, c => docRepo.markProcessing(c, doc.id));
      expect(asB).toBeNull();
      const { rowCount } = await withTenantTransaction(B.orgId, c => c.query(
        "UPDATE documents SET status = 'processing', updated_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING *", [doc.id]));
      expect(rowCount).toBe(0);
      expect((await docRow(doc.id)).status).toBe('uploaded');
    });

    test('a soft-deleted document returns null, like findById', async () => {
      const { doc } = await queuedJob(A);
      await pool.query('UPDATE documents SET deleted_at = now() WHERE id = $1', [doc.id]);
      expect(await inRolledBackTx(A.orgId, c => docRepo.markProcessing(c, doc.id))).toBeNull();
      expect(await inRolledBackTx(A.orgId, c => docRepo.findById(c, doc.id))).toBeNull();
    });
  });
});
