/**
 * Performance Phase 3, Step 3.3.
 *  H1 — a broker REDELIVERY of a job still marked 'processing' re-claims it at once when no live
 *       transaction holds its row lock (the previous worker stopped or crashed), instead of acking
 *       it and leaving the document for the 30-minute stale-job sweep. Never steals from a live
 *       run, never re-claims exhausted or superseded jobs, never processes a job twice.
 *  H2 — embedding concurrency is configurable (default unchanged: 2).
 * Runs against documind_test, local MinIO/Qdrant and the fake Cloudflare provider.
 */
const crypto = require('crypto');
const { Client } = require('pg');
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const minioService = require('../../src/storage/minio.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const qdrantService = require('../../src/vector/qdrant.service');
const jobRepo = require('../../src/repositories/job.repository');
const logger = require('../../src/observability/logger');
const DocumentProcessor = require('../../src/workers/processor');
const DocumentWorker = require('../../src/workers/document.worker');
const { claimForDelivery } = require('../../src/workers/job-claim');
const { CloudflareEmbeddingProvider } = require('../../src/ai/providers/cloudflare-embedding.provider');
const { createTestPdf } = require('../fixtures/document.fixtures');
const { metricValue } = require('../observability/obs.helpers');
const h = require('../streaming/stream.helpers');

let A;
let samplePdf;

/** A job left behind by a worker that died mid-run: 'processing', fresh lock, no live transaction. */
async function abandonedJob(org, { attempts = 1, maxAttempts = 3, status = 'processing', lockedAgoMin = 1 } = {}) {
  const key = `p33-test/${crypto.randomUUID()}.pdf`;
  await minioService.uploadObject(key, samplePdf, 'application/pdf');
  const { rows: [doc] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, 'p33.pdf', 'p33.pdf', 'application/pdf', $3, $4, 'uploaded') RETURNING *`,
    [org.orgId, org.users.admin.id, samplePdf.length, key],
  );
  const { rows: [job] } = await pool.query(
    `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts, worker_id, locked_at, started_at)
     VALUES ($1, $2, 'text_extraction', $3, $4, $5, 'dead-worker', now() - make_interval(mins => $6::int), now()) RETURNING *`,
    [org.orgId, doc.id, status, attempts, maxAttempts, lockedAgoMin],
  );
  return { doc, job, payload: { event: 'document.process', jobId: job.id, documentId: doc.id, organizationId: org.orgId, version: 1 } };
}

const jobRow = async id => (await pool.query('SELECT * FROM document_processing_jobs WHERE id = $1', [id])).rows[0];
const docRow = async id => (await pool.query('SELECT * FROM documents WHERE id = $1', [id])).rows[0];
const completedAudits = async docId => (await pool.query(
  "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'DOCUMENT_PROCESSING_COMPLETED' AND resource_id = $1", [docId])).rows[0].n;
const reclaimedMetric = () => metricValue('document_processing_jobs_recovered_total', { outcome: 'reclaimed' });

async function deliver(processor, payload, { redelivered }) {
  const settled = [];
  const spy = jest.spyOn(logger, 'info');
  try {
    await processor.processJob(payload, {
      headers: {},
      redelivered,
      ack: () => settled.push('ack'),
      nack: () => settled.push('nack'),
      retry: () => settled.push('retry'),
    });
    const summary = spy.mock.calls.filter(([m]) => m === 'worker.job.performance').map(([, s]) => s).pop();
    const reclaimLog = spy.mock.calls.some(([m]) => m === 'worker.job.reclaimed');
    return { settled, summary, reclaimLog };
  } finally {
    spy.mockRestore();
  }
}

/** Hold the job row like a live processing transaction (lockForProcessing). */
async function holdJobRowLock(org, jobId) {
  const c = new Client({ connectionString: env.DATABASE_URL });
  await c.connect();
  await c.query('BEGIN');
  await c.query('SET LOCAL ROLE documind_app');
  await c.query('SELECT set_config($1, $2, true)', [env.PG_TENANT_SETTING, org.orgId]);
  await c.query('SELECT id FROM document_processing_jobs WHERE id = $1 FOR UPDATE', [jobId]);
  return async () => { await c.query('ROLLBACK'); await c.end(); };
}

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('p33-a', ['admin']);
  await minioService.ensureBucketExists();
  samplePdf = await createTestPdf();
});

afterEach(() => { jest.restoreAllMocks(); });

afterAll(async () => {
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

describe('H1: re-claim on redelivery', () => {
  test('a redelivered job whose worker is gone is re-claimed and processed now (not after 30 min)', async () => {
    const { doc, job, payload } = await abandonedJob(A, { attempts: 1 });
    const before = await reclaimedMetric();
    const started = Date.now();
    const { settled, summary, reclaimLog } = await deliver(new DocumentProcessor('p33-new-worker'), payload, { redelivered: true });
    expect(settled).toEqual(['ack']);
    expect(summary.status).toBe('completed');
    expect(summary.counts).toMatchObject({ reclaimed: 1, attempt: 2 });
    expect(reclaimLog).toBe(true);
    expect(await jobRow(job.id)).toMatchObject({ status: 'completed', attempts: 2, worker_id: 'p33-new-worker' });
    expect((await docRow(doc.id)).status).toBe('ready');
    expect(await completedAudits(doc.id)).toBe(1);
    expect(await reclaimedMetric()).toBe(before + 1);
    expect(Date.now() - started).toBeLessThan(30000);
  });

  test('a fresh (not redelivered) delivery keeps the old behaviour: acked as skipped, job untouched', async () => {
    const { job, payload } = await abandonedJob(A);
    const reclaim = jest.spyOn(jobRepo, 'reclaimAbandonedJob');
    const { settled, summary } = await deliver(new DocumentProcessor('p33-w'), payload, { redelivered: false });
    expect(settled).toEqual(['ack']);
    expect(summary.status).toBe('skipped');
    expect(reclaim).not.toHaveBeenCalled();
    expect(await jobRow(job.id)).toMatchObject({ status: 'processing', attempts: 1, worker_id: 'dead-worker' });
  });

  test('never steals from a live run: row locked → not re-claimed, and the delivery does not wait', async () => {
    const { job, payload } = await abandonedJob(A);
    const release = await holdJobRowLock(A, job.id);
    try {
      const started = Date.now();
      const { settled, summary } = await deliver(new DocumentProcessor('p33-w'), payload, { redelivered: true });
      expect(Date.now() - started).toBeLessThan(3000); // SKIP LOCKED: no lock wait
      expect(settled).toEqual(['ack']);
      expect(summary.status).toBe('skipped');
    } finally {
      await release();
    }
    expect(await jobRow(job.id)).toMatchObject({ status: 'processing', attempts: 1, worker_id: 'dead-worker' });
  });

  test('attempts exhausted: not re-claimed (stale-job recovery fails it as before)', async () => {
    const { job, payload } = await abandonedJob(A, { attempts: 3, maxAttempts: 3 });
    const { summary } = await deliver(new DocumentProcessor('p33-w'), payload, { redelivered: true });
    expect(summary.status).toBe('skipped');
    expect(await jobRow(job.id)).toMatchObject({ status: 'processing', attempts: 3, worker_id: 'dead-worker' });
  });

  test('superseded by a newer job for the same document: not re-claimed', async () => {
    const { doc, job, payload } = await abandonedJob(A);
    await pool.query(
      `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts, created_at)
       VALUES ($1, $2, 'text_extraction', 'queued', 0, 3, now() + interval '1 second')`, [A.orgId, doc.id]);
    const { summary } = await deliver(new DocumentProcessor('p33-w'), payload, { redelivered: true });
    expect(summary.status).toBe('skipped');
    expect(await jobRow(job.id)).toMatchObject({ status: 'processing', attempts: 1, worker_id: 'dead-worker' });
  });

  test('a redelivered queued job is claimed normally (not counted as a re-claim)', async () => {
    const { job, payload } = await abandonedJob(A, { status: 'queued', attempts: 0 });
    const reclaim = jest.spyOn(jobRepo, 'reclaimAbandonedJob');
    const { summary, reclaimLog } = await deliver(new DocumentProcessor('p33-w'), payload, { redelivered: true });
    expect(summary.status).toBe('completed');
    expect(reclaim).not.toHaveBeenCalled();
    expect(reclaimLog).toBe(false);
    expect(await jobRow(job.id)).toMatchObject({ status: 'completed', attempts: 1 });
  });

  test('a redelivered completed job is still a duplicate ack', async () => {
    const { job, payload } = await abandonedJob(A, { status: 'completed' });
    const { summary } = await deliver(new DocumentProcessor('p33-w'), payload, { redelivered: true });
    expect(summary.status).toBe('duplicate');
    expect((await jobRow(job.id)).status).toBe('completed');
  });

  test('two racing redeliveries: exactly one processes; one completion, one vector set', async () => {
    const { doc, job, payload } = await abandonedJob(A);
    const spy = jest.spyOn(logger, 'info');
    const controls = { headers: {}, redelivered: true, ack: () => {}, nack: () => {}, retry: () => {} };
    await Promise.all([
      new DocumentProcessor('p33-race-1').processJob(payload, controls),
      new DocumentProcessor('p33-race-2').processJob(payload, controls),
    ]);
    const statuses = spy.mock.calls.filter(([m]) => m === 'worker.job.performance').map(([, s]) => s.status);
    expect(statuses.filter(s => s === 'completed')).toHaveLength(1);
    expect(['duplicate', 'skipped']).toContain(statuses.find(s => s !== 'completed'));
    expect(await jobRow(job.id)).toMatchObject({ status: 'completed', attempts: 2 });
    expect(await completedAudits(doc.id)).toBe(1);
    const { rows: [{ n }] } = await pool.query('SELECT count(*)::int AS n FROM document_chunks WHERE document_id = $1', [doc.id]);
    const count = await qdrantService._request(`/collections/${env.QDRANT_COLLECTION}/points/count`, {
      method: 'POST',
      body: JSON.stringify({ exact: true, filter: { must: [{ key: 'document_id', match: { value: doc.id } }] } }),
    });
    expect(n).toBeGreaterThan(0);
    expect(count.result.count).toBe(n);
  });

  test('tenant isolation: the re-claim runs under RLS and cannot see another tenant\'s job', async () => {
    const B = await h.createOrgWithUsers(`p33-b-${Date.now()}`, ['admin']);
    const { job } = await abandonedJob(A);
    const { withTenantTransaction } = require('../../src/db/transaction');
    const fromB = await withTenantTransaction(B.orgId, c => jobRepo.reclaimAbandonedJob(c, job.id, 'intruder'));
    expect(fromB).toBeNull();
    expect(await jobRow(job.id)).toMatchObject({ worker_id: 'dead-worker', attempts: 1 });
  });

  test('claimForDelivery only tries a re-claim for a redelivered processing job', async () => {
    const claim = jest.spyOn(jobRepo, 'claimJob').mockResolvedValue(null);
    const reclaim = jest.spyOn(jobRepo, 'reclaimAbandonedJob').mockResolvedValue({ id: 'j', attempts: 2 });
    const args = { jobId: 'j', workerId: 'w' };
    expect(await claimForDelivery({}, { status: 'processing' }, { ...args, redelivered: false })).toEqual({ claimedJob: null, reclaimed: false });
    expect(await claimForDelivery({}, { status: 'queued' }, { ...args, redelivered: true })).toEqual({ claimedJob: null, reclaimed: false });
    expect(await claimForDelivery({}, { status: 'processing' }, { ...args, redelivered: 'yes' })).toEqual({ claimedJob: null, reclaimed: false });
    expect(reclaim).not.toHaveBeenCalled();
    expect(await claimForDelivery({}, { status: 'processing' }, { ...args, redelivered: true })).toEqual({ claimedJob: { id: 'j', attempts: 2 }, reclaimed: true });
    claim.mockResolvedValueOnce({ id: 'j', attempts: 1 });
    expect(await claimForDelivery({}, { status: 'processing' }, { ...args, redelivered: true })).toEqual({ claimedJob: { id: 'j', attempts: 1 }, reclaimed: false });
    expect(reclaim).toHaveBeenCalledTimes(1);
  });

  test('the worker passes the broker redelivery flag to the processor', async () => {
    let handler;
    jest.spyOn(rabbitmqService, 'connect').mockResolvedValue();
    jest.spyOn(rabbitmqService, 'consume').mockImplementation(async (fn) => { handler = fn; return { consumerTag: 'p33' }; });
    const seen = [];
    jest.spyOn(DocumentProcessor.prototype, 'processJob').mockImplementation(async (_p, controls) => { seen.push(controls.redelivered); });
    const worker = new DocumentWorker({ workerId: 'p33-flag' });
    await worker.start();
    const noop = () => {};
    await handler({ fields: { redelivered: true }, properties: {} }, {}, noop, noop, noop);
    await handler({ fields: { redelivered: false }, properties: {} }, {}, noop, noop, noop);
    await handler({ properties: {} }, {}, noop, noop, noop);
    expect(seen).toEqual([true, false, false]);
  });
});

describe('H2: configurable embedding concurrency', () => {
  function providerWithClock(concurrency) {
    let inFlight = 0;
    let peak = 0;
    const client = {
      run: async (_model, { text }) => {
        inFlight += 1; peak = Math.max(peak, inFlight);
        await new Promise(r => setTimeout(r, 20));
        inFlight -= 1;
        return { data: text.map(() => Array(8).fill(0.1)), shape: [text.length, 8] };
      },
    };
    const provider = new CloudflareEmbeddingProvider({ client, dimension: 8, batchSize: 5, ...(concurrency ? { concurrency } : {}) });
    return { provider, peak: () => peak };
  }
  const texts = Array.from({ length: 40 }, (_, i) => `text ${i}`); // 8 batches

  test('default comes from CLOUDFLARE_EMBEDDING_CONCURRENCY and is still 2', async () => {
    expect(env.CLOUDFLARE_EMBEDDING_CONCURRENCY).toBe(2);
    const { provider, peak } = providerWithClock();
    const out = await provider.embedTexts(texts);
    expect(out).toHaveLength(40);
    expect(peak()).toBe(2);
  });

  test('a configured value is honoured, output order unchanged', async () => {
    const { provider, peak } = providerWithClock(4);
    const out = await provider.embedTexts(texts);
    expect(out).toHaveLength(40);
    expect(peak()).toBe(4);
  });

  test('an explicit per-call value still wins', async () => {
    const { provider, peak } = providerWithClock(4);
    await provider.embedTexts(texts, { concurrency: 1 });
    expect(peak()).toBe(1);
  });
});
