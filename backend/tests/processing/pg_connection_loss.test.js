/**
 * A PostgreSQL connection that dies while a client is checked out must not crash the process
 * (worker restart incident, 2026-12-06/07: unhandled pg Client 'error' after host suspend/resume).
 *
 * The connection is killed for real with pg_terminate_backend against documind_test. Without the
 * permanent client 'error' listener in src/db/index.js, each of these tests ends with an uncaught
 * "Connection terminated unexpectedly" instead of a rejected query.
 */
const crypto = require('crypto');
const { pool } = require('../../src/db');
const { withTenantTransaction } = require('../../src/db/transaction');
const logger = require('../../src/observability/logger');
const { metrics } = require('../../src/observability/metrics');
const outboxRepo = require('../../src/repositories/outbox.repository');
const { relayPendingOutbox } = require('../../src/queue/outbox.relay');
const docRepo = require('../../src/repositories/document.repository');
const minioService = require('../../src/storage/minio.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const DocumentProcessor = require('../../src/workers/processor');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

const IN_USE_MSG = 'PostgreSQL connection lost while in use';
const IDLE_MSG = 'PostgreSQL idle client error';

let A;
let errorSpy;

/** Kill the backend behind `client` from another connection and wait until pg notices. */
async function killBackend(client) {
  const pid = client.processID;
  const { rows: [r] } = await pool.query('SELECT pg_terminate_backend($1) AS ok', [pid]);
  expect(r.ok).toBe(true);
  for (let i = 0; i < 100 && client._queryable; i++) await new Promise(res => setTimeout(res, 20));
  expect(client._queryable).toBe(false);
}

const loggedWith = msg => errorSpy.mock.calls.filter(([m]) => m === msg);
const connectionErrors = async () => {
  const { values } = await metrics.dbQueryErrors.get();
  const v = values.find(x => x.labels.operation === 'connection');
  return v ? v.value : 0;
};

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('pgloss-a', ['admin']);
});

beforeEach(() => { errorSpy = jest.spyOn(logger, 'error'); });
afterEach(() => { jest.restoreAllMocks(); });

afterAll(async () => {
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

describe('checked-out PostgreSQL client loses its connection', () => {
  test('raw checkout: no crash, query rejects, logged once, client evicted, pool still works', async () => {
    const before = await connectionErrors();
    const client = await pool.connect();
    await client.query('BEGIN');
    await killBackend(client);

    await expect(client.query('SELECT 1')).rejects.toThrow(/not queryable|terminat/i);
    expect(loggedWith(IN_USE_MSG)).toHaveLength(1);
    expect(loggedWith(IN_USE_MSG)[0][1].error.message).toMatch(/terminat/i);
    expect(loggedWith(IDLE_MSG)).toHaveLength(0);
    expect(await connectionErrors()).toBe(before + 1);

    const total = pool.totalCount;
    client.release();
    expect(pool.totalCount).toBe(total - 1); // broken client is not returned to the pool
    expect((await pool.query('SELECT 1 AS one')).rows[0].one).toBe(1);
  });

  test('idle client: still reported once by the pool handler, not by the in-use handler', async () => {
    const killer = await pool.connect(); // held, so the victim is the only idle client
    const client = await pool.connect();
    const pid = client.processID;
    client.release();
    try {
      await killer.query('SELECT pg_terminate_backend($1)', [pid]);
    } finally {
      killer.release();
    }
    for (let i = 0; i < 100 && loggedWith(IDLE_MSG).length === 0; i++) await new Promise(res => setTimeout(res, 20));
    expect(loggedWith(IDLE_MSG)).toHaveLength(1);
    expect(loggedWith(IN_USE_MSG)).toHaveLength(0);
    expect((await pool.query('SELECT 1 AS one')).rows[0].one).toBe(1);
  });

  test('withTenantTransaction: rejects instead of crashing; the next tenant transaction works', async () => {
    await expect(withTenantTransaction(A.orgId, async (client) => {
      await killBackend(client);
      return client.query('SELECT 1');
    })).rejects.toThrow(/not queryable|terminat/i);
    expect(loggedWith(IN_USE_MSG)).toHaveLength(1);

    const setting = await withTenantTransaction(A.orgId, c => c.query('SELECT current_user AS u'));
    expect(setting.rows[0].u).toBe('documind_app'); // RLS role path unchanged
  });

  test('outbox relay: a run whose connection dies rejects (caught by the relay loop), no crash', async () => {
    jest.spyOn(outboxRepo, 'fetchPendingEvents').mockImplementation(async (client) => {
      await killBackend(client);
      return [];
    });
    await expect(relayPendingOutbox()).rejects.toThrow(/not queryable|terminat/i);
    expect(loggedWith(IN_USE_MSG)).toHaveLength(1);
    expect((await pool.query('SELECT 1 AS one')).rows[0].one).toBe(1);
  });

  test('worker: connection lost mid-processing -> transient retry, nothing persisted, worker keeps going', async () => {
    const pdf = await createTestPdf();
    const key = `pgloss-test/${crypto.randomUUID()}.pdf`;
    await minioService.ensureBucketExists();
    await minioService.uploadObject(key, pdf, 'application/pdf');
    const { rows: [doc] } = await pool.query(
      `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
       VALUES ($1, $2, 'x.pdf', 'x.pdf', 'application/pdf', $3, $4, 'uploaded') RETURNING *`,
      [A.orgId, A.users.admin.id, pdf.length, key],
    );
    const { rows: [job] } = await pool.query(
      `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts)
       VALUES ($1, $2, 'text_extraction', 'queued', 0, 3) RETURNING *`,
      [A.orgId, doc.id],
    );
    const original = docRepo.markProcessing;
    jest.spyOn(docRepo, 'markProcessing').mockImplementation(async (client, id) => {
      const row = await original(client, id);
      await killBackend(client); // the processing transaction's connection dies
      return row;
    });

    const settled = [];
    await new DocumentProcessor('pgloss-worker').processJob(
      { event: 'document.process', jobId: job.id, documentId: doc.id, organizationId: A.orgId, version: 1 },
      { ack: () => settled.push('ack'), nack: () => settled.push('nack'), retry: () => settled.push('retry') },
    );

    expect(settled).toEqual(['retry']);
    expect(loggedWith(IN_USE_MSG).length).toBeGreaterThanOrEqual(1);
    const { rows: [j] } = await pool.query('SELECT status, stage, attempts FROM document_processing_jobs WHERE id = $1', [job.id]);
    expect(j).toMatchObject({ status: 'retrying', stage: 'text_extraction', attempts: 1 });
    const { rows: [d] } = await pool.query('SELECT status FROM documents WHERE id = $1', [doc.id]);
    expect(d.status).toBe('uploaded'); // the 'processing' UPDATE died with the transaction
    const { rows: [c] } = await pool.query('SELECT count(*)::int AS n FROM document_chunks WHERE document_id = $1', [doc.id]);
    expect(c.n).toBe(0);
  });
});
