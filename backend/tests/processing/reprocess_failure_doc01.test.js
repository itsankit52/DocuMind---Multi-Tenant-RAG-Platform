/**
 * Audit DOC-01: a failed reprocess of a READY document must not destroy it when nothing in Qdrant
 * was replaced (e.g. the embedding provider refused: quota 3036, classified permanent).
 * If the failure came after the old vectors were deleted, the previous behaviour stays
 * (document failed, vectors cleaned up). Runs against documind_test, local MinIO/Qdrant and the
 * fake embedding provider.
 */
const crypto = require('crypto');
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const minioService = require('../../src/storage/minio.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const qdrantService = require('../../src/vector/qdrant.service');
const embeddingService = require('../../src/embeddings/embedding.service');
const DocumentProcessor = require('../../src/workers/processor');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

jest.setTimeout(60000);

let A;
let samplePdf;
const processor = new DocumentProcessor('doc01-worker');

async function readyDoc() {
  const key = `doc01-test/${crypto.randomUUID()}.pdf`;
  await minioService.uploadObject(key, samplePdf, 'application/pdf');
  const { rows: [doc] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, 'doc01.pdf', 'doc01.pdf', 'application/pdf', $3, $4, 'uploaded') RETURNING *`,
    [A.orgId, A.users.admin.id, samplePdf.length, key]);
  await deliver(await newJob(doc));
  expect(await statusOf(doc.id)).toBe('ready');
  return doc;
}

async function newJob(doc) {
  const { rows: [job] } = await pool.query(
    `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts)
     VALUES ($1, $2, 'text_extraction', 'queued', 0, 3) RETURNING *`, [A.orgId, doc.id]);
  return { event: 'document.process', jobId: job.id, documentId: doc.id, organizationId: A.orgId, version: 1 };
}

async function deliver(payload) {
  const settled = [];
  await processor.processJob(payload, {
    ack: () => settled.push('ack'), nack: () => settled.push('nack'), retry: () => settled.push('retry'),
  });
  return settled;
}

const statusOf = async id => (await pool.query('SELECT status FROM documents WHERE id = $1', [id])).rows[0].status;
const jobStatus = async id => (await pool.query('SELECT status FROM document_processing_jobs WHERE id = $1', [id])).rows[0].status;
const chunkIds = async id => (await pool.query('SELECT id FROM document_chunks WHERE document_id = $1', [id])).rows.map(r => r.id);
const permanent = (msg) => Object.assign(new Error(msg), { permanent: true });

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('doc01', ['admin']);
  await minioService.ensureBucketExists();
  samplePdf = await createTestPdf(['First page about reprocessing.', 'Second page about quotas.']);
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

test('embedding refused on reprocess: document stays ready, vectors untouched, job failed', async () => {
  const doc = await readyDoc();
  const before = await chunkIds(doc.id);
  expect(await qdrantService.countExistingPoints(env.QDRANT_COLLECTION, before)).toBe(before.length);

  jest.spyOn(embeddingService, 'embedTexts').mockRejectedValue(permanent('Cloudflare daily allocation exhausted (3036)'));
  const del = jest.spyOn(qdrantService, 'deleteByDocument');
  const payload = await newJob(doc);
  expect(await deliver(payload)).toEqual(['ack']);

  expect(await statusOf(doc.id)).toBe('ready');
  expect(await jobStatus(payload.jobId)).toBe('failed');
  // only this run's own points could be removed (DOC-05): never the committed chunks' vectors
  for (const [args] of del.mock.calls) expect(args.exceptIds.slice().sort()).toEqual(before.slice().sort());
  expect(await chunkIds(doc.id)).toEqual(before);
  expect(await qdrantService.countExistingPoints(env.QDRANT_COLLECTION, before)).toBe(before.length);
  const { rows: [audit] } = await pool.query(
    "SELECT metadata FROM audit_logs WHERE action = 'DOCUMENT_PROCESSING_FAILED' AND resource_id = $1", [doc.id]);
  expect(audit.metadata.documentKeptReady).toBe(true);
});

test('upsert refused on reprocess: old vectors were never deleted (DOC-05), so the document stays ready', async () => {
  const doc = await readyDoc();
  const before = await chunkIds(doc.id);
  jest.spyOn(qdrantService, 'upsertPoints').mockRejectedValue(permanent('vector store rejected the batch'));
  const payload = await newJob(doc);
  expect(await deliver(payload)).toEqual(['ack']);

  expect(await statusOf(doc.id)).toBe('ready');
  expect(await jobStatus(payload.jobId)).toBe('failed');
  expect(await chunkIds(doc.id)).toEqual(before);
  expect(await qdrantService.countExistingPoints(env.QDRANT_COLLECTION, before)).toBe(before.length);
});

describe('DOC-05: reprocess is safe across Qdrant and PostgreSQL', () => {
  const jobRepo = require('../../src/repositories/job.repository');
  const pointIdsOf = async (documentId) => {
    const res = await qdrantService._request(`/collections/${env.QDRANT_COLLECTION}/points/scroll`, {
      method: 'POST',
      body: JSON.stringify({ limit: 1000, filter: { must: [{ key: 'document_id', match: { value: documentId } }] } }),
    });
    return res.result.points.map(p => p.id).sort();
  };

  test('the commit fails AFTER the new vectors were written: old chunks and vectors survive, new points removed', async () => {
    const doc = await readyDoc();
    const before = (await chunkIds(doc.id)).sort();
    jest.spyOn(jobRepo, 'completeProcessing').mockRejectedValue(permanent('connection lost at commit'));
    const payload = await newJob(doc);
    expect(await deliver(payload)).toEqual(['ack']);

    expect(await statusOf(doc.id)).toBe('ready');
    expect(await jobStatus(payload.jobId)).toBe('failed');
    expect((await chunkIds(doc.id)).sort()).toEqual(before);
    expect(await pointIdsOf(doc.id)).toEqual(before); // the orphans of the failed run are gone
  });

  test('success: exactly the new chunks have vectors', async () => {
    const doc = await readyDoc();
    const old = (await chunkIds(doc.id)).sort();
    expect(await deliver(await newJob(doc))).toEqual(['ack']);
    const now = (await chunkIds(doc.id)).sort();
    expect(now).not.toEqual(old);
    expect(await pointIdsOf(doc.id)).toEqual(now);
  });

  test('a failed stale cleanup after commit does not fail the job; the next run removes the stale points', async () => {
    const doc = await readyDoc();
    const old = (await chunkIds(doc.id)).sort();
    jest.spyOn(qdrantService, 'deleteByDocument').mockRejectedValueOnce(new Error('qdrant down'));
    const payload = await newJob(doc);
    expect(await deliver(payload)).toEqual(['ack']);
    expect(await jobStatus(payload.jobId)).toBe('completed');
    const now = (await chunkIds(doc.id)).sort();
    expect(await pointIdsOf(doc.id)).toEqual([...old, ...now].sort()); // stale points linger ...
    jest.restoreAllMocks();
    expect(await deliver(await newJob(doc))).toEqual(['ack']);
    expect(await pointIdsOf(doc.id)).toEqual((await chunkIds(doc.id)).sort()); // ... until the next run
  });
});

describe('DOC-03: retry backoff and quota deferral', () => {
  const { retryDelayFor, msUntilQuotaReset } = DocumentProcessor;
  const { recoverStaleJobs } = require('../../src/workers/job-recovery');

  test('backoff is 30 s, 2 min, 8 min, then capped at 10 min', () => {
    expect([1, 2, 3, 4, 5].map(n => retryDelayFor(n))).toEqual([30000, 120000, 480000, 600000, 600000]);
  });

  test('quota reset is 5 minutes after the next 00:00 UTC', () => {
    expect(msUntilQuotaReset(new Date('2026-12-11T23:00:00Z'))).toBe(65 * 60 * 1000);
    expect(msUntilQuotaReset(new Date('2026-12-11T00:00:00Z'))).toBe(24 * 3600 * 1000 + 5 * 60 * 1000);
  });

  test('a quota error defers the job to after the reset instead of failing it', async () => {
    const doc = await readyDoc();
    const quota = Object.assign(new Error('Workers AI daily free allocation exhausted'), { kind: 'quota', permanent: true });
    jest.spyOn(embeddingService, 'embedTexts').mockRejectedValue(quota);
    const payload = await newJob(doc);
    let delay = null;
    await processor.processJob(payload, { ack: () => {}, nack: () => {}, retry: (d) => { delay = d; } });

    expect(delay).toBeGreaterThan(5 * 60 * 1000);
    expect(delay).toBeLessThanOrEqual(24 * 3600 * 1000 + 5 * 60 * 1000);
    const { rows: [job] } = await pool.query('SELECT status, next_attempt_at FROM document_processing_jobs WHERE id = $1', [payload.jobId]);
    expect(job.status).toBe('retrying');
    expect(Math.abs(new Date(job.next_attempt_at).getTime() - (Date.now() + delay))).toBeLessThan(10000);
    expect(await statusOf(doc.id)).toBe('ready');

    // Stale-job recovery leaves a deliberately waiting job alone, even when updated_at is old...
    await pool.query("UPDATE document_processing_jobs SET updated_at = now() - interval '2 hours' WHERE id = $1", [payload.jobId]);
    await recoverStaleJobs();
    expect(await jobStatus(payload.jobId)).toBe('retrying');
    // ...but recovers it once it is overdue by the lock timeout (its message was lost).
    await pool.query("UPDATE document_processing_jobs SET next_attempt_at = now() - interval '2 hours' WHERE id = $1", [payload.jobId]);
    const { jobs } = await recoverStaleJobs();
    expect(jobs.map(j => j.id)).toContain(payload.jobId);
  });

  test('the last attempt with a quota error fails (no endless deferral)', async () => {
    const doc = await readyDoc();
    jest.spyOn(embeddingService, 'embedTexts').mockRejectedValue(Object.assign(new Error('quota'), { kind: 'quota', permanent: true }));
    const payload = await newJob(doc);
    await pool.query('UPDATE document_processing_jobs SET attempts = 2 WHERE id = $1', [payload.jobId]);
    let delay = null;
    await processor.processJob(payload, { ack: () => {}, nack: () => {}, retry: (d) => { delay = d; } });
    expect(delay).toBeNull();
    expect(await jobStatus(payload.jobId)).toBe('failed');
    expect(await statusOf(doc.id)).toBe('ready'); // DOC-01: still searchable
  });
});

test('first processing that fails still marks the document failed', async () => {
  const key = `doc01-test/${crypto.randomUUID()}.pdf`;
  await minioService.uploadObject(key, samplePdf, 'application/pdf');
  const { rows: [doc] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, 'new.pdf', 'new.pdf', 'application/pdf', $3, $4, 'uploaded') RETURNING *`,
    [A.orgId, A.users.admin.id, samplePdf.length, key]);
  jest.spyOn(embeddingService, 'embedTexts').mockRejectedValue(permanent('quota'));
  expect(await deliver(await newJob(doc))).toEqual(['ack']);
  expect(await statusOf(doc.id)).toBe('failed');
});
