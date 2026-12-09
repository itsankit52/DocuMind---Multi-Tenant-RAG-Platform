/**
 * Worker performance summary (Phase 2 Step 1) emitted by the real DocumentProcessor against
 * documind_test, local MinIO/Qdrant and the fake Cloudflare provider. Also checks that the
 * instrumented processor still produces the same job/document/chunk outcomes.
 */
const crypto = require('crypto');
const { pool } = require('../../src/db');
const minioService = require('../../src/storage/minio.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const DocumentProcessor = require('../../src/workers/processor');
const logger = require('../../src/observability/logger');
const jobPerf = require('../../src/observability/job-perf');
const { createTestPdf, createEmptyPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

let A;
let samplePdf;
let emptyPdf;
const processor = new DocumentProcessor('perf-test-worker');

// After P1-2: the two stage UPDATEs are gone and the document UPDATE + SELECT is one UPDATE ... RETURNING (was 25: select 6, update 7)
// P1-1: each transaction's preamble (BEGIN; SET LOCAL ROLE; set_config) is one round trip, counted as 'begin'
// P1-3: lookup and claim share one transaction ('lookupClaim'), so a job has 2 transactions, not 3
// P1-4: chunks embedded + document ready + job completed + audit are one WITH statement
const SUCCESS_OPS = { begin: 2, select: 2, update: 2, insert: 1, delete: 1, with: 1, commit: 2 };
const SUCCESS_STAGES = ['lookupClaimMs', 'processingTransactionMs', 'prepareMs', 'downloadMs', 'extractionMs',
  'chunkingMs', 'chunkPersistMs', 'collectionCheckMs', 'embedMs', 'qdrantDeleteMs',
  'qdrantUpsertMs', 'finalUpdateMs'];

/** A stored object + uploaded document + queued job, inserted directly (owner connection). */
async function queuedJob(buffer) {
  const key = `perf-test/${crypto.randomUUID()}.pdf`;
  await minioService.uploadObject(key, buffer, 'application/pdf');
  const { rows: [doc] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, 'perf.pdf', 'perf.pdf', 'application/pdf', $3, $4, 'uploaded') RETURNING *`,
    [A.orgId, A.users.admin.id, buffer.length, key],
  );
  const { rows: [job] } = await pool.query(
    `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts)
     VALUES ($1, $2, 'text_extraction', 'queued', 0, 3) RETURNING *`,
    [A.orgId, doc.id],
  );
  return { doc, job, key, payload: { event: 'document.process', jobId: job.id, documentId: doc.id, organizationId: A.orgId, version: 1 } };
}

/** Process one delivery; resolve with the performance summaries logged and the control used. */
async function processWithPerf(payload) {
  const spy = jest.spyOn(logger, 'info');
  const settled = [];
  try {
    await processor.processJob(payload, {
      ack: () => settled.push('ack'), nack: () => settled.push('nack'), retry: () => settled.push('retry'),
    });
    const summaries = spy.mock.calls.filter(([msg]) => msg === 'worker.job.performance').map(([, s]) => s);
    return { summaries, settled };
  } finally {
    spy.mockRestore();
  }
}

const row = async (table, id) => (await pool.query(`SELECT * FROM ${table} WHERE id = $1`, [id])).rows[0];

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('perf-a', ['admin']);
  await minioService.ensureBucketExists();
  samplePdf = await createTestPdf();
  emptyPdf = await createEmptyPdf();
});

afterAll(async () => {
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

describe('worker.job.performance summary', () => {
  test('successful job: one summary, 11 statements, every stage timed, outcome unchanged', async () => {
    const { doc, job, key, payload } = await queuedJob(samplePdf);
    const { summaries, settled } = await processWithPerf(payload);

    // Behaviour unchanged
    expect(settled).toEqual(['ack']);
    expect(await row('document_processing_jobs', job.id)).toMatchObject({ status: 'completed', stage: 'completed', attempts: 1 });
    expect((await row('documents', doc.id)).status).toBe('ready');
    const { rows: chunks } = await pool.query('SELECT id FROM document_chunks WHERE document_id = $1', [doc.id]);

    expect(summaries).toHaveLength(1);
    const s = summaries[0];
    expect(s).toMatchObject({ event: 'worker.job.performance', jobId: job.id, status: 'completed', postgresStatements: 11 });
    expect(s.postgresByOperation).toEqual(SUCCESS_OPS);
    expect(Object.keys(s.stages).sort()).toEqual([...SUCCESS_STAGES].sort());
    for (const v of Object.values(s.stages)) expect(v).toBeGreaterThanOrEqual(0);
    expect(s.failedStages).toBeUndefined();
    expect(s.counts).toMatchObject({ attempt: 1, chunks: chunks.length, points: chunks.length, fileBytes: samplePdf.length, pages: 2 });

    // Nesting is consistent: inner stages fit inside the transaction, the transaction inside the job
    const inner = ['prepareMs', 'downloadMs', 'extractionMs', 'chunkingMs', 'chunkPersistMs', 'embedMs', 'qdrantDeleteMs', 'qdrantUpsertMs', 'finalUpdateMs']
      .reduce((sum, k) => sum + s.stages[k], 0);
    expect(s.stages.processingTransactionMs).toBeGreaterThanOrEqual(inner - 1);
    expect(s.durationMs).toBeGreaterThanOrEqual(s.stages.processingTransactionMs + s.stages.lookupClaimMs - 1);
    expect(s.postgresTimeMs).toBeLessThanOrEqual(s.durationMs);
    // start + one sample per stage end + end
    expect(s.memory.samples).toBe(Object.keys(s.stages).length + 2);
    expect(s.memory.peakSampled.rss).toBeGreaterThanOrEqual(s.memory.start.rss);

    // No tenant, document, storage or content data in the line
    const text = JSON.stringify(s);
    for (const secret of [A.orgId, doc.id, key, 'perf.pdf', 'DocuMind Architecture', A.users.admin.id]) {
      expect(text).not.toContain(secret);
    }
    expect(logger.sanitize(s)).toEqual(s); // nothing would be redacted by the logger
    expect(jobPerf.current()).toBeUndefined();
  });

  test('duplicate delivery of a completed job: lookup only (3 statements)', async () => {
    const { payload } = await queuedJob(samplePdf);
    await processWithPerf(payload);
    const { summaries, settled } = await processWithPerf(payload);
    expect(settled).toEqual(['ack']);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ status: 'duplicate', postgresStatements: 3 });
    expect(Object.keys(summaries[0].stages)).toEqual(['lookupClaimMs']);
  });

  test('transient failure: failed stage recorded, rollback counted, retry path unchanged', async () => {
    const { job, payload } = await queuedJob(samplePdf);
    const minioSpy = jest.spyOn(minioService, 'getObjectStream').mockRejectedValueOnce(new Error('MinIO temporary connection timeout'));
    try {
      const { summaries, settled } = await processWithPerf(payload);
      expect(settled).toEqual(['retry']);
      expect((await row('document_processing_jobs', job.id)).status).toBe('retrying');
      const s = summaries[0];
      expect(s.status).toBe('retried');
      expect(s.failedStages).toEqual(['download', 'processingTransaction']);
      expect(s.stages).toHaveProperty('downloadMs');
      expect(s.stages).toHaveProperty('retryStatusUpdateMs');
      expect(s.stages).not.toHaveProperty('embedMs');
      // lookup+claim 4 + tx (preamble, lock, UPDATE doc RETURNING, ROLLBACK) 4 + retry tx 3
      expect(s.postgresStatements).toBe(11);
      expect(s.postgresByOperation.rollback).toBe(1);
    } finally {
      minioSpy.mockRestore();
    }
  });

  test('permanent failure: failure-record and cleanup stages timed, job and document failed', async () => {
    const { doc, job, payload } = await queuedJob(emptyPdf);
    const dlqSpy = jest.spyOn(rabbitmqService, 'publishDeadLetter').mockResolvedValue(true);
    try {
      const { summaries, settled } = await processWithPerf(payload);
      expect(settled).toEqual(['ack']);
      expect(dlqSpy).toHaveBeenCalledTimes(1);
      expect((await row('document_processing_jobs', job.id)).status).toBe('failed');
      expect((await row('documents', doc.id)).status).toBe('failed');
      const s = summaries[0];
      expect(s.status).toBe('failed');
      expect(s.failedStages).toEqual(['processingTransaction']);
      expect(s.stages).toHaveProperty('extractionMs');
      expect(s.stages).toHaveProperty('failureRecordMs');
      expect(s.stages).toHaveProperty('failureQdrantCleanupMs');
    } finally {
      dlqSpy.mockRestore();
    }
  });

  test('two jobs processed concurrently get independent, uncontaminated summaries', async () => {
    const [one, two] = await Promise.all([queuedJob(samplePdf), queuedJob(samplePdf)]);
    const spy = jest.spyOn(logger, 'info');
    const controls = { ack: () => {}, nack: () => {}, retry: () => {} };
    try {
      await Promise.all([processor.processJob(one.payload, controls), processor.processJob(two.payload, controls)]);
      const summaries = spy.mock.calls.filter(([msg]) => msg === 'worker.job.performance').map(([, s]) => s);
      expect(summaries).toHaveLength(2);
      expect(summaries.map(s => s.jobId).sort()).toEqual([one.job.id, two.job.id].sort());
      for (const s of summaries) {
        expect(s.status).toBe('completed');
        expect(s.postgresStatements).toBe(11);
        expect(s.postgresByOperation).toEqual(SUCCESS_OPS);
      }
    } finally {
      spy.mockRestore();
    }
    expect((await row('documents', one.doc.id)).status).toBe('ready');
    expect((await row('documents', two.doc.id)).status).toBe('ready');
  });
});
