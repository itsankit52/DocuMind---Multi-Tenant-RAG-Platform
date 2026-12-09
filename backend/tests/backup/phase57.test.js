/**
 * Phase 5.7 — scripts/check-vector-consistency.js (read-only PostgreSQL ↔ Qdrant report) and
 * Phase 5.9 — GET /health/version.
 * Real PostgreSQL (documind_test), Qdrant, MinIO, RabbitMQ and the fake embedding provider.
 */
const path = require('path');
const { execFile } = require('child_process');
const supertest = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const qdrantService = require('../../src/vector/qdrant.service');
const minioService = require('../../src/storage/minio.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const DocumentProcessor = require('../../src/workers/processor');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

const SCRIPT = path.join(__dirname, '../../scripts/check-vector-consistency.js');
let org;
let docId;

function runCheck(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { env: process.env, timeout: 60000 }, (err, stdout, stderr) => {
      const lines = stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      resolve({ code: err ? err.code : 0, lines, summary: lines[lines.length - 1], stderr });
    });
  });
}

beforeAll(async () => {
  await minioService.ensureBucketExists();
  await h.truncateAll();
  org = await h.createOrgWithUsers('p57', ['admin']);
  const processor = new DocumentProcessor('p57-worker');
  ({ id: docId } = await h.uploadAndProcess({
    token: org.users.admin.token, orgId: org.orgId, processor, filename: 'consistency.pdf',
    pdf: await createTestPdf(['First page about backups.', 'Second page about restores.']),
  }));
}, 120000);

afterAll(async () => {
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

test('a processed document is consistent; output has ids and counts only', async () => {
  const res = await runCheck(['--org', org.orgId]);
  expect(res.code).toBe(0);
  expect(res.summary).toMatchObject({ organizations: 1, readyDocuments: 1, consistent: 1, mismatched: 0, cleanupPending: 0 });
  expect(JSON.stringify(res.lines)).not.toMatch(/consistency\.pdf|backups/);
}, 90000);

test('a missing vector is reported as a mismatch (exit 1) and nothing is changed', async () => {
  const { rows } = await pool.query('SELECT id FROM document_chunks WHERE document_id = $1 ORDER BY chunk_index LIMIT 1', [docId]);
  await qdrantService.deletePoints(env.QDRANT_COLLECTION, [rows[0].id]);
  const before = await pool.query('SELECT count(*)::int AS n FROM document_chunks WHERE document_id = $1', [docId]);

  const res = await runCheck(['--org', org.orgId]);
  expect(res.code).toBe(1);
  const mismatch = res.lines.find((l) => l.mismatch).mismatch;
  expect(mismatch).toMatchObject({ organizationId: org.orgId, documentId: docId, chunks: before.rows[0].n, points: before.rows[0].n - 1 });
  expect((await pool.query('SELECT count(*)::int AS n FROM document_chunks WHERE document_id = $1', [docId])).rows[0].n).toBe(before.rows[0].n);
  expect((await pool.query('SELECT count(*)::int AS n FROM document_processing_jobs WHERE document_id = $1', [docId])).rows[0].n).toBe(1);
}, 90000);

test('bad arguments exit 2 without touching anything', async () => {
  expect((await runCheck(['--org', 'not-a-uuid'])).code).toBe(2);
  expect((await runCheck(['--delete'])).code).toBe(2);
});

test('GET /health/version reports the build commit (or null), never configuration', async () => {
  const saved = process.env.APP_GIT_COMMIT;
  try {
    process.env.APP_GIT_COMMIT = 'ABCDEF0123456789abcdef0123456789abcdef01';
    let res = await supertest(app).get('/health/version');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ service: 'documind-api', commit: 'abcdef0123456789abcdef0123456789abcdef01', shortCommit: 'abcdef0', node: process.versions.node });
    process.env.APP_GIT_COMMIT = 'not a commit; DROP';
    res = await supertest(app).get('/health/version');
    expect(res.body.commit).toBeNull();
  } finally {
    if (saved === undefined) delete process.env.APP_GIT_COMMIT; else process.env.APP_GIT_COMMIT = saved;
  }
});
