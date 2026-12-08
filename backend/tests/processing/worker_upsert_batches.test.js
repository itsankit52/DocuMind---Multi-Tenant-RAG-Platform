/**
 * P1-5 end to end through the real DocumentProcessor (documind_test, local MinIO and Qdrant, fake
 * Cloudflare). The batch limit is forced to 1 point per request so the small fixture document needs
 * several upsert batches. Checks completion only after every batch, the retry and permanent-failure
 * paths after a failed batch, cleanup of partially written points, and tenant scoping.
 */
const crypto = require('crypto');
const env = require('../../src/config/env');
const { pool } = require('../../src/db');
const { withTenantTransaction } = require('../../src/db/transaction');
const minioService = require('../../src/storage/minio.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const qdrantService = require('../../src/vector/qdrant.service');
const chunkRepo = require('../../src/repositories/chunk.repository');
const logger = require('../../src/observability/logger');
const DocumentProcessor = require('../../src/workers/processor');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

let A;
let samplePdf;
let savedLimits;
const processor = new DocumentProcessor('p15-worker');
const UPSERT = /\/points\?wait=true$/;

async function queuedJob({ attempts = 0 } = {}) {
  const key = `p15-test/${crypto.randomUUID()}.pdf`;
  await minioService.uploadObject(key, samplePdf, 'application/pdf');
  const { rows: [doc] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, 'p15.pdf', 'p15.pdf', 'application/pdf', $3, $4, 'uploaded') RETURNING *`,
    [A.orgId, A.users.admin.id, samplePdf.length, key],
  );
  const { rows: [job] } = await pool.query(
    `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts)
     VALUES ($1, $2, 'text_extraction', 'queued', $3, 3) RETURNING *`,
    [A.orgId, doc.id, attempts],
  );
  return { doc, job, payload: { event: 'document.process', jobId: job.id, documentId: doc.id, organizationId: A.orgId, version: 1 } };
}

async function run(payload) {
  const settled = [];
  const spy = jest.spyOn(logger, 'info');
  try {
    await processor.processJob(payload, { ack: () => settled.push('ack'), nack: () => settled.push('nack'), retry: () => settled.push('retry') });
    const perf = spy.mock.calls.filter(([m]) => m === 'worker.job.performance').map(([, s]) => s)[0];
    return { settled, perf };
  } finally {
    spy.mockRestore();
  }
}

/** Fail the n-th upsert request (1-based) of the next processing run; count every upsert request. */
function upsertRequests({ failAt = 0 } = {}) {
  const original = qdrantService._request.bind(qdrantService);
  const state = { count: 0 };
  jest.spyOn(qdrantService, '_request').mockImplementation((path, opts) => {
    if (UPSERT.test(path)) {
      state.count += 1;
      if (state.count === failAt) return Promise.reject(new Error('Qdrant API error (503): simulated batch failure'));
    }
    return original(path, opts);
  });
  return state;
}

const row = async (table, id) => (await pool.query(`SELECT * FROM ${table} WHERE id = $1`, [id])).rows[0];
const chunkIds = async docId => (await pool.query('SELECT id FROM document_chunks WHERE document_id = $1 ORDER BY chunk_index', [docId])).rows.map(r => r.id);

/** Point ids in Qdrant for this tenant + document (tenant-filtered, as every reader is). */
async function pointIds(orgId, docId) {
  const res = await qdrantService._request(`/collections/${env.QDRANT_COLLECTION}/points/scroll`, {
    method: 'POST',
    body: JSON.stringify({
      filter: { must: [{ key: 'organization_id', match: { value: orgId } }, { key: 'document_id', match: { value: docId } }] },
      limit: 1000, with_payload: true, with_vector: true,
    }),
  });
  return res.result.points;
}

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('p15-a', ['admin']);
  await minioService.ensureBucketExists();
  // 3 pages x 25 short lines (~3,100 characters) → 6 chunks at CHUNK_SIZE 1000 (measured)
  samplePdf = await createTestPdf(Array.from({ length: 3 }, (_, p) => Array.from({ length: 25 }, (_, l) =>
    `Section ${p + 1} line ${l + 1}: bounded Qdrant upsert batches keep requests small.`).join('\n')));
  savedLimits = qdrantService.upsertBatchLimits;
  qdrantService.upsertBatchLimits = Object.freeze({ maxBytes: savedLimits.maxBytes, maxPoints: 1 });
});

afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
  qdrantService.upsertBatchLimits = savedLimits;
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

describe('worker with batched Qdrant upserts', () => {
  test('success: completed only after every batch; one request per batch; points match chunks exactly', async () => {
    const { doc, job, payload } = await queuedJob();
    const reqs = upsertRequests();
    const { settled, perf } = await run(payload);

    expect(settled).toEqual(['ack']);
    expect(await row('document_processing_jobs', job.id)).toMatchObject({ status: 'completed', stage: 'completed', attempts: 1 });
    expect((await row('documents', doc.id)).status).toBe('ready');
    const ids = await chunkIds(doc.id);
    expect(ids.length).toBeGreaterThanOrEqual(3); // enough for first / middle / final batches
    expect(reqs.count).toBe(ids.length); // 1 point per batch here
    const points = await pointIds(A.orgId, doc.id);
    expect(points.map(p => p.id).sort()).toEqual([...ids].sort()); // ids = chunk ids, no extras
    for (const p of points) {
      expect(p.vector).toHaveLength(768);
      expect(p.payload).toMatchObject({ organization_id: A.orgId, document_id: doc.id, chunk_id: p.id, embedding_version: expect.any(String) });
    }
    expect(perf.counts).toMatchObject({ chunks: ids.length, points: ids.length, upsertRequests: ids.length });
    expect(perf.counts.upsertMaxBatchBytes).toBeLessThanOrEqual(perf.counts.upsertBytes);
    expect(logger.sanitize(perf)).toEqual(perf);
  });

  test.each([['first', 1], ['middle', 2], ['final', 0]])(
    'transient failure on the %s batch: retried, not completed, nothing committed; the retry converges with no orphans',
    async (_label, failAtIndex) => {
      const { doc, job, payload } = await queuedJob();
      const probe = await chunkCountForSample();
      const failAt = failAtIndex || probe; // 0 → the final batch
      upsertRequests({ failAt });
      const first = await run(payload);

      expect(first.settled).toEqual(['retry']);
      expect(await row('document_processing_jobs', job.id)).toMatchObject({ status: 'retrying', stage: 'text_extraction', attempts: 1 });
      expect((await row('documents', doc.id)).status).toBe('uploaded'); // never marked ready/completed
      expect(await chunkIds(doc.id)).toEqual([]); // processing transaction rolled back
      expect(first.perf.failedStages).toEqual(['qdrantUpsert', 'processingTransaction']);

      // Points of the batches before the failure remain until the retry; they reference rolled-back
      // chunk ids, so retrieval's PostgreSQL cross-check (tenant RLS) cannot return them.
      const orphans = await pointIds(A.orgId, doc.id);
      expect(orphans).toHaveLength(failAt - 1);
      const served = await withTenantTransaction(A.orgId, c => chunkRepo.findChunksWithDocumentByIds(c, orphans.map(p => p.id)));
      expect(served).toEqual([]);

      jest.restoreAllMocks();
      const second = await run(payload); // redelivery from the retry queue
      expect(second.settled).toEqual(['ack']);
      expect(await row('document_processing_jobs', job.id)).toMatchObject({ status: 'completed', attempts: 2 });
      expect((await row('documents', doc.id)).status).toBe('ready');
      const ids = await chunkIds(doc.id);
      const points = await pointIds(A.orgId, doc.id);
      expect(points.map(p => p.id).sort()).toEqual([...ids].sort()); // old partial points deleted first
    },
  );

  test('failure on the last allowed attempt: job and document failed, every written batch cleaned up', async () => {
    const { doc, job, payload } = await queuedJob({ attempts: 2 }); // this run is attempt 3 of 3
    const dlq = jest.spyOn(rabbitmqService, 'publishDeadLetter').mockResolvedValue(true);
    upsertRequests({ failAt: 3 });
    const { settled, perf } = await run(payload);

    expect(settled).toEqual(['ack']);
    expect(dlq).toHaveBeenCalledTimes(1);
    expect(await row('document_processing_jobs', job.id)).toMatchObject({ status: 'failed', attempts: 3 });
    expect((await row('documents', doc.id)).status).toBe('failed');
    expect(await chunkIds(doc.id)).toEqual([]);
    expect(await pointIds(A.orgId, doc.id)).toEqual([]); // 2 written batches removed by the existing cleanup
    expect(perf.stages).toHaveProperty('failureQdrantCleanupMs');
  });
});

let sampleChunks;
/** Chunk count the fixture produces (from a completed run), cached. */
async function chunkCountForSample() {
  if (sampleChunks) return sampleChunks;
  const { rows: [r] } = await pool.query(
    `SELECT count(*)::int AS n FROM document_chunks c JOIN documents d ON d.id = c.document_id
     WHERE d.organization_id = $1 AND d.status = 'ready' GROUP BY c.document_id LIMIT 1`, [A.orgId],
  );
  sampleChunks = r.n;
  return sampleChunks;
}
