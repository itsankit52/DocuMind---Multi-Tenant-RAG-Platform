/**
 * Performance Phase 2, P1-3 — the job lookup and the claim share one tenant transaction.
 * Pins the behaviour that must not change: checks run before any claim, duplicate/mismatched
 * deliveries never claim, lookup errors keep the retry header / dead-letter-after-N handling,
 * claim errors propagate with nothing persisted, and two deliveries never both process a job.
 * Runs against documind_test, local MinIO/Qdrant and the fake Cloudflare provider.
 */
const crypto = require('crypto');
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const minioService = require('../../src/storage/minio.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const jobRepo = require('../../src/repositories/job.repository');
const logger = require('../../src/observability/logger');
const DocumentProcessor = require('../../src/workers/processor');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

const LOOKUP_ATTEMPTS_HEADER = 'x-documind-lookup-attempts';
let A;
let samplePdf;

async function queuedJob(org, { status = 'queued', attempts = 0, lockedAgo = null, workerId = null } = {}) {
  const key = `p13-test/${crypto.randomUUID()}.pdf`;
  await minioService.uploadObject(key, samplePdf, 'application/pdf');
  const { rows: [doc] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, 'p13.pdf', 'p13.pdf', 'application/pdf', $3, $4, 'uploaded') RETURNING *`,
    [org.orgId, org.users.admin.id, samplePdf.length, key],
  );
  const { rows: [job] } = await pool.query(
    `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts, worker_id, locked_at)
     VALUES ($1, $2, 'text_extraction', $3, $4, 3, $5, CASE WHEN $6::int IS NULL THEN NULL ELSE now() - make_interval(mins => $6::int) END) RETURNING *`,
    [org.orgId, doc.id, status, attempts, workerId, lockedAgo],
  );
  return { doc, job, payload: { event: 'document.process', jobId: job.id, documentId: doc.id, organizationId: org.orgId, version: 1 } };
}

const jobRow = async id => (await pool.query('SELECT * FROM document_processing_jobs WHERE id = $1', [id])).rows[0];
const docRow = async id => (await pool.query('SELECT * FROM documents WHERE id = $1', [id])).rows[0];

/** Run one delivery; collect how it was settled and its performance summary. */
async function deliver(processor, payload, headers = {}) {
  const settled = [];
  const spy = jest.spyOn(logger, 'info');
  try {
    await processor.processJob(payload, {
      headers,
      ack: () => settled.push(['ack']),
      nack: () => settled.push(['nack']),
      retry: (delay, extraHeaders) => settled.push(['retry', delay, extraHeaders]),
    });
    const summary = spy.mock.calls.filter(([m]) => m === 'worker.job.performance').map(([, s]) => s).pop();
    return { settled, summary };
  } finally {
    spy.mockRestore();
  }
}

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('p13-a', ['admin']);
  await minioService.ensureBucketExists();
  samplePdf = await createTestPdf();
});

afterEach(() => { jest.restoreAllMocks(); });

afterAll(async () => {
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

describe('P1-3: lookup and claim in one transaction', () => {
  const processor = new DocumentProcessor('p13-worker');

  test('success: one lookupClaim transaction (preamble, SELECT, claim UPDATE, COMMIT), 11 statements in total (with P1-4)', async () => {
    const { doc, job, payload } = await queuedJob(A);
    const order = [];
    const realFind = jobRepo.findById;
    const realClaim = jobRepo.claimJob;
    const find = jest.spyOn(jobRepo, 'findById').mockImplementation(async (...args) => { order.push('find'); return realFind(...args); });
    const claim = jest.spyOn(jobRepo, 'claimJob').mockImplementation(async (...args) => { order.push('claim'); return realClaim(...args); });
    const { settled, summary } = await deliver(processor, payload);
    expect(settled).toEqual([['ack']]);
    expect(order).toEqual(['find', 'claim']);
    expect(find.mock.calls[0][0]).toBe(claim.mock.calls[0][0]); // the same transaction client
    expect(summary).toMatchObject({ status: 'completed', postgresStatements: 11 });
    expect(Object.keys(summary.stages)).toContain('lookupClaimMs');
    expect(summary.stages).not.toHaveProperty('lookupMs');
    expect(summary.stages).not.toHaveProperty('claimMs');
    expect(await jobRow(job.id)).toMatchObject({ status: 'completed', attempts: 1, worker_id: 'p13-worker' });
    expect((await docRow(doc.id)).status).toBe('ready');
  });

  test('duplicate delivery of a completed job: ack, no claim, no change, 3 statements', async () => {
    const { job, payload } = await queuedJob(A, { status: 'completed', attempts: 1 });
    const claim = jest.spyOn(jobRepo, 'claimJob');
    const { settled, summary } = await deliver(processor, payload);
    expect(settled).toEqual([['ack']]);
    expect(claim).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ status: 'duplicate', postgresStatements: 3 });
    expect(await jobRow(job.id)).toMatchObject({ status: 'completed', attempts: 1, worker_id: null });
  });

  test('job/document mismatch: dead-lettered, never claimed', async () => {
    const { job, payload } = await queuedJob(A);
    const other = await queuedJob(A);
    const dlq = jest.spyOn(rabbitmqService, 'publishDeadLetter').mockResolvedValue(true);
    const claim = jest.spyOn(jobRepo, 'claimJob');
    const { settled } = await deliver(processor, { ...payload, documentId: other.doc.id });
    expect(settled).toEqual([['ack']]);
    expect(dlq).toHaveBeenCalledWith(expect.anything(), 'Job/document mismatch');
    expect(claim).not.toHaveBeenCalled();
    expect(await jobRow(job.id)).toMatchObject({ status: 'queued', attempts: 0, worker_id: null });
  });

  test('unknown job id under the claimed organisation: dead-lettered as not found, never claimed', async () => {
    const { payload } = await queuedJob(A);
    const dlq = jest.spyOn(rabbitmqService, 'publishDeadLetter').mockResolvedValue(true);
    const claim = jest.spyOn(jobRepo, 'claimJob');
    const { settled } = await deliver(processor, { ...payload, jobId: crypto.randomUUID() });
    expect(settled).toEqual([['ack']]);
    expect(dlq).toHaveBeenCalledWith(expect.anything(), 'Job record not found in PostgreSQL');
    expect(claim).not.toHaveBeenCalled();
  });

  test('lookup database error: retried with the lookup-attempt header incremented, nothing claimed', async () => {
    const { job, payload } = await queuedJob(A);
    jest.spyOn(jobRepo, 'findById').mockRejectedValueOnce(Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }));
    const claim = jest.spyOn(jobRepo, 'claimJob');
    const { settled } = await deliver(processor, payload, { [LOOKUP_ATTEMPTS_HEADER]: 1 });
    expect(settled).toEqual([['retry', 6000, { [LOOKUP_ATTEMPTS_HEADER]: 2 }]]);
    expect(claim).not.toHaveBeenCalled();
    expect(await jobRow(job.id)).toMatchObject({ status: 'queued', attempts: 0 });
  });

  test('connection failure before the transaction starts is a lookup error too (retry header)', async () => {
    const { payload } = await queuedJob(A);
    jest.spyOn(pool, 'connect').mockRejectedValueOnce(new Error('timeout exceeded when trying to connect'));
    const { settled } = await deliver(processor, payload);
    expect(settled).toEqual([['retry', 3000, { [LOOKUP_ATTEMPTS_HEADER]: 1 }]]);
  });

  test('lookup errors reaching JOB_LOOKUP_MAX_ATTEMPTS are dead-lettered (never dropped)', async () => {
    const { payload } = await queuedJob(A);
    jest.spyOn(jobRepo, 'findById').mockRejectedValueOnce(new Error('db down'));
    const dlq = jest.spyOn(rabbitmqService, 'publishDeadLetter').mockResolvedValue(true);
    const { settled } = await deliver(processor, payload, { [LOOKUP_ATTEMPTS_HEADER]: env.JOB_LOOKUP_MAX_ATTEMPTS - 1 });
    expect(settled).toEqual([['ack']]);
    expect(dlq.mock.calls[0][1]).toMatch(/^Job lookup failed after \d+ attempts: db down$/);
  });

  test('claim error: propagates as before and the whole transaction is rolled back (nothing persisted)', async () => {
    const { job, payload } = await queuedJob(A);
    jest.spyOn(jobRepo, 'claimJob').mockRejectedValueOnce(new Error('claim failed'));
    await expect(deliver(processor, payload)).rejects.toThrow('claim failed');
    expect(await jobRow(job.id)).toMatchObject({ status: 'queued', attempts: 0, worker_id: null });
  });

  test('a job in progress under another live worker is skipped (ack), not processed', async () => {
    const { job, payload } = await queuedJob(A, { status: 'processing', attempts: 1, lockedAgo: 0, workerId: 'other-worker' });
    const { settled, summary } = await deliver(processor, payload);
    expect(settled).toEqual([['ack']]);
    expect(summary.status).toBe('skipped');
    expect(await jobRow(job.id)).toMatchObject({ status: 'processing', attempts: 1, worker_id: 'other-worker' });
  });

  test('a stale processing lock (crashed worker) is still recovered by the claim', async () => {
    const { job, payload } = await queuedJob(A, { status: 'processing', attempts: 1, lockedAgo: env.JOB_LOCK_TIMEOUT_MINUTES + 5, workerId: 'dead-worker' });
    const { settled } = await deliver(processor, payload);
    expect(settled).toEqual([['ack']]);
    expect(await jobRow(job.id)).toMatchObject({ status: 'completed', attempts: 2, worker_id: 'p13-worker' });
  });

  test('a retrying job is claimed and completed', async () => {
    const { job, payload } = await queuedJob(A, { status: 'retrying', attempts: 1 });
    const { settled } = await deliver(processor, payload);
    expect(settled).toEqual([['ack']]);
    expect(await jobRow(job.id)).toMatchObject({ status: 'completed', attempts: 2 });
  });

  test('two concurrent deliveries of one job: exactly one claims and processes it', async () => {
    const { doc, job, payload } = await queuedJob(A);
    const one = new DocumentProcessor('p13-worker-1');
    const two = new DocumentProcessor('p13-worker-2');
    const spy = jest.spyOn(logger, 'info');
    const controls = { ack: () => {}, nack: () => {}, retry: () => {} };
    await Promise.all([one.processJob(payload, controls), two.processJob(payload, controls)]);
    const statuses = spy.mock.calls.filter(([m]) => m === 'worker.job.performance').map(([, s]) => s.status).sort();
    expect(statuses).toHaveLength(2);
    expect(statuses.filter(s => s === 'completed')).toHaveLength(1);
    expect(['duplicate', 'skipped']).toContain(statuses.find(s => s !== 'completed'));
    expect(await jobRow(job.id)).toMatchObject({ status: 'completed', attempts: 1 });
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'DOCUMENT_PROCESSING_COMPLETED' AND resource_id = $1", [doc.id]);
    expect(rows[0].n).toBe(1);
  });
});
