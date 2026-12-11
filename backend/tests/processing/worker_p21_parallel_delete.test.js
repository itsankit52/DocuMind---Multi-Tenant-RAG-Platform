/**
 * Performance Phase 2, P2-1 — the Qdrant delete of a document's old vectors runs while embeddings
 * are generated, but ONLY when the document had no committed chunks (no query can use its vectors).
 * Pins: overlap on first processing, every delete finishes before the first upsert, a reprocess of a
 * document with live chunks stays strictly sequential, failures settle the in-flight delete before
 * the attempt ends, error precedence, no unhandled rejections, and tenant-correct payloads.
 * Runs against documind_test, local MinIO/Qdrant and the fake Cloudflare provider.
 */
const crypto = require('crypto');
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const minioService = require('../../src/storage/minio.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const qdrantService = require('../../src/vector/qdrant.service');
const embeddingService = require('../../src/embeddings/embedding.service');
const logger = require('../../src/observability/logger');
const DocumentProcessor = require('../../src/workers/processor');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

let A;
let samplePdf;
const processor = new DocumentProcessor('p21-worker');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function uploadedDoc(org) {
  const key = `p21-test/${crypto.randomUUID()}.pdf`;
  await minioService.uploadObject(key, samplePdf, 'application/pdf');
  const { rows: [doc] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, 'p21.pdf', 'p21.pdf', 'application/pdf', $3, $4, 'uploaded') RETURNING *`,
    [org.orgId, org.users.admin.id, samplePdf.length, key]);
  return doc;
}

async function newJob(org, doc) {
  const { rows: [job] } = await pool.query(
    `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts)
     VALUES ($1, $2, 'text_extraction', 'queued', 0, 3) RETURNING *`, [org.orgId, doc.id]);
  return { job, payload: { event: 'document.process', jobId: job.id, documentId: doc.id, organizationId: org.orgId, version: 1 } };
}

/** Records the start/end of delete, embed and upsert calls (real implementations run underneath). */
function traceCalls({ deleteDelayMs = 0, embedDelayMs = 0, deleteError = null, embedError = null } = {}) {
  const events = [];
  const realDelete = qdrantService.deleteByDocument.bind(qdrantService);
  const realUpsert = qdrantService.upsertPoints.bind(qdrantService);
  const realEmbed = embeddingService.embedTexts.bind(embeddingService);
  const del = jest.spyOn(qdrantService, 'deleteByDocument').mockImplementation(async (args) => {
    events.push('delete:start');
    try {
      await sleep(deleteDelayMs);
      if (deleteError) throw deleteError;
      return await realDelete(args);
    } finally { events.push('delete:end'); }
  });
  jest.spyOn(embeddingService, 'embedTexts').mockImplementation(async (texts) => {
    events.push('embed:start');
    try {
      await sleep(embedDelayMs);
      if (embedError) throw embedError;
      return await realEmbed(texts);
    } finally { events.push('embed:end'); }
  });
  jest.spyOn(qdrantService, 'upsertPoints').mockImplementation(async (...args) => {
    events.push('upsert:start');
    return realUpsert(...args);
  });
  return { events, del };
}

async function deliver(payload) {
  const settled = [];
  const info = jest.spyOn(logger, 'info');
  await processor.processJob(payload, {
    ack: () => settled.push('ack'), nack: () => settled.push('nack'), retry: () => settled.push('retry'),
  });
  const summary = info.mock.calls.filter(([m]) => m === 'worker.job.performance').map(([, s]) => s).pop();
  info.mockRestore();
  return { settled, summary };
}

async function pointsOf(documentId) {
  const res = await qdrantService._request(`/collections/${env.QDRANT_COLLECTION}/points/scroll`, {
    method: 'POST',
    body: JSON.stringify({ limit: 1000, with_payload: true, filter: { must: [{ key: 'document_id', match: { value: documentId } }] } }),
  });
  return res.result.points;
}
const committedChunks = async id => (await pool.query('SELECT id FROM document_chunks WHERE document_id = $1', [id])).rows.map(r => r.id).sort();

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('p21-a', ['admin']);
  await minioService.ensureBucketExists();
  samplePdf = await createTestPdf();
});

afterEach(() => { jest.restoreAllMocks(); });

afterAll(async () => {
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

describe('P2-1: old-vector delete overlapped with embedding', () => {
  test('first processing: the delete starts before embedding ends and finishes before the first upsert', async () => {
    const doc = await uploadedDoc(A);
    const { payload } = await newJob(A, doc);
    const { events, del } = traceCalls({ deleteDelayMs: 150, embedDelayMs: 300 });
    const { settled, summary } = await deliver(payload);
    expect(settled).toEqual(['ack']);
    expect(events.indexOf('delete:start')).toBeLessThan(events.indexOf('embed:end'));
    expect(events.indexOf('delete:end')).toBeLessThan(events.indexOf('upsert:start'));
    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith({ organizationId: A.orgId, documentId: doc.id, collectionName: env.QDRANT_COLLECTION });
    expect(summary.counts.qdrantDeleteOverlapped).toBe(1);
    expect(summary.stages.qdrantDeleteMs).toBeGreaterThanOrEqual(140);
    expect(summary.stages.embedMs).toBeGreaterThanOrEqual(290);
    expect(summary.failedStages || []).toEqual([]);
  });

  test('a slow delete still completes before the first upsert (no race with indexing)', async () => {
    const doc = await uploadedDoc(A);
    const { payload } = await newJob(A, doc);
    const { events } = traceCalls({ deleteDelayMs: 600, embedDelayMs: 0 });
    const { settled } = await deliver(payload);
    expect(settled).toEqual(['ack']);
    expect(events).toEqual(['delete:start', 'embed:start', 'embed:end', 'delete:end', 'upsert:start']);
    const points = await pointsOf(doc.id);
    expect(points.map(p => p.id).sort()).toEqual(await committedChunks(doc.id));
    for (const p of points) expect(p.payload).toMatchObject({ organization_id: A.orgId, document_id: doc.id, embedding_version: embeddingService.version });
  });

  test('reprocess of a document with live chunks: stale vectors are deleted only after the commit (DOC-05)', async () => {
    const doc = await uploadedDoc(A);
    expect((await deliver((await newJob(A, doc)).payload)).settled).toEqual(['ack']);
    const firstIds = await committedChunks(doc.id);
    expect(firstIds.length).toBeGreaterThan(0);

    const { payload } = await newJob(A, doc);
    const { events, del } = traceCalls({ deleteDelayMs: 50, embedDelayMs: 100 });
    const { settled, summary } = await deliver(payload);
    expect(settled).toEqual(['ack']);
    expect(events).toEqual(['embed:start', 'embed:end', 'upsert:start', 'delete:start', 'delete:end']);
    expect(del).toHaveBeenCalledTimes(1);
    expect(del.mock.calls[0][0].exceptIds.slice().sort()).toEqual(await committedChunks(doc.id));
    expect(summary.counts.qdrantDeleteOverlapped).toBe(0);
    const ids = await committedChunks(doc.id);
    expect(ids).not.toEqual(firstIds); // fresh chunk ids …
    expect((await pointsOf(doc.id)).map(p => p.id).sort()).toEqual(ids); // … and only their vectors remain
  });

  test('reprocess whose embedding fails transiently: the live document keeps its vectors (no delete issued)', async () => {
    const doc = await uploadedDoc(A);
    expect((await deliver((await newJob(A, doc)).payload)).settled).toEqual(['ack']);
    const before = (await pointsOf(doc.id)).map(p => p.id).sort();
    const { payload } = await newJob(A, doc);
    const { del } = traceCalls({ embedError: new Error('Workers AI upstream 503') });
    const { settled } = await deliver(payload);
    expect(settled).toEqual(['retry']);
    expect(del).not.toHaveBeenCalled();
    expect((await pointsOf(doc.id)).map(p => p.id).sort()).toEqual(before);
    expect((await pool.query('SELECT status FROM documents WHERE id = $1', [doc.id])).rows[0].status).toBe('ready');
  });

  test('embedding failure on first processing: the in-flight delete settles before the attempt ends', async () => {
    const doc = await uploadedDoc(A);
    const { job, payload } = await newJob(A, doc);
    const { events } = traceCalls({ deleteDelayMs: 400, embedError: new Error('Workers AI upstream 503') });
    const { settled, summary } = await deliver(payload);
    // the retry decision was taken only after the delete had finished
    expect(events).toEqual(['delete:start', 'embed:start', 'embed:end', 'delete:end']);
    expect(settled).toEqual(['retry']);
    expect(summary.failedStages).toEqual(['embed', 'processingTransaction']);
    const j = (await pool.query('SELECT status, error_log FROM document_processing_jobs WHERE id = $1', [job.id])).rows[0];
    expect(j).toEqual({ status: 'retrying', error_log: 'Workers AI upstream 503' });
    expect(await committedChunks(doc.id)).toEqual([]);
  });

  test('delete failure while embedding succeeds: the attempt fails with the delete error (retry), as before', async () => {
    const doc = await uploadedDoc(A);
    const { job, payload } = await newJob(A, doc);
    const { events } = traceCalls({ deleteError: new Error('Qdrant delete timeout'), embedDelayMs: 200 });
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const { settled, summary } = await deliver(payload);
      expect(settled).toEqual(['retry']);
      expect(events).not.toContain('upsert:start');
      expect(summary.failedStages).toContain('qdrantDelete');
      expect(summary.failedStages).not.toContain('embed');
      await sleep(50);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.removeListener('unhandledRejection', unhandled);
    }
    expect((await pool.query('SELECT error_log FROM document_processing_jobs WHERE id = $1', [job.id])).rows[0].error_log).toBe('Qdrant delete timeout');
  });

  test('both fail: the embedding error decides the outcome (as when embedding ran first)', async () => {
    const doc = await uploadedDoc(A);
    const { job, payload } = await newJob(A, doc);
    traceCalls({ deleteError: new Error('Qdrant delete timeout'), embedError: Object.assign(new Error('Workers AI quota exhausted'), { permanent: true }) });
    jest.spyOn(rabbitmqService, 'publishDeadLetter').mockResolvedValue(true);
    const { settled } = await deliver(payload);
    expect(settled).toEqual(['ack']); // permanent → failed + DLQ
    const j = (await pool.query('SELECT status, error_log FROM document_processing_jobs WHERE id = $1', [job.id])).rows[0];
    expect(j).toEqual({ status: 'failed', error_log: 'Workers AI quota exhausted' });
  });

  test('retry after a rolled-back attempt that had already upserted: orphan vectors removed, only new ones remain', async () => {
    const doc = await uploadedDoc(A);
    const { payload } = await newJob(A, doc);
    // attempt 1 upserts its vectors, then fails at finalisation → transaction rolled back, vectors orphaned
    const jobRepo = require('../../src/repositories/job.repository');
    jest.spyOn(jobRepo, 'completeProcessing').mockRejectedValueOnce(new Error('transient finalisation error'));
    expect((await deliver(payload)).settled).toEqual(['retry']);
    expect((await pointsOf(doc.id)).length).toBeGreaterThan(0);
    expect(await committedChunks(doc.id)).toEqual([]);
    jest.restoreAllMocks();
    const { summary, settled } = await deliver(payload);
    expect(settled).toEqual(['ack']);
    expect(summary.counts.qdrantDeleteOverlapped).toBe(1);
    expect((await pointsOf(doc.id)).map(p => p.id).sort()).toEqual(await committedChunks(doc.id));
  });
});
