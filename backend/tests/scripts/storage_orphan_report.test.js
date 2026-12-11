/**
 * Audit DOC-12: the read-only storage report finds an object without a document row (the crash
 * between upload and commit) and a live document without its object. Real PostgreSQL + MinIO.
 */
const crypto = require('crypto');
const { pool } = require('../../src/db');
const { withTenantTransaction } = require('../../src/db/transaction');
const minio = require('../../src/storage/minio.service');
const { compareStorage, buildReport, parseArgs } = require('../../scripts/storage-orphan-report');
const h = require('../streaming/stream.helpers');

let org;
const key = (docId, name = 'f.pdf') => `organizations/${org.orgId}/documents/${docId}/original/${name}`;

beforeAll(async () => {
  await minio.ensureBucketExists();
  await h.truncateAll();
  org = await h.createOrgWithUsers('doc12', ['admin']);
});
afterAll(async () => {
  const objs = await new Promise((res, rej) => {
    const out = []; const s = minio.client.listObjectsV2(minio.defaultBucket, `organizations/${org.orgId}/`, true);
    s.on('data', o => out.push(o.name)); s.on('error', rej); s.on('end', () => res(out));
  });
  for (const n of objs) await minio.deleteObject(n).catch(() => {});
  await h.truncateAll();
  await pool.end();
});

test('compareStorage: orphans (old enough), missing objects, deleted rows ignored', () => {
  const now = Date.parse('2026-06-01T12:00:00Z');
  const a = '11111111-1111-4111-8111-111111111111';
  const objects = [
    { name: `organizations/${a}/documents/22222222-2222-4222-8222-222222222222/original/x.pdf`, lastModified: new Date(now - 2 * 3600e3) },
    { name: `organizations/${a}/documents/33333333-3333-4333-8333-333333333333/original/y.pdf`, lastModified: new Date(now - 60e3) },
    { name: 'organizations/kept', lastModified: new Date(now - 7200e3) },
  ];
  const rows = [
    { id: 'd1', storage_key: 'organizations/kept', deleted_at: null },
    { id: 'd2', storage_key: 'gone/live.pdf', deleted_at: null },
    { id: 'd3', storage_key: 'gone/deleted.pdf', deleted_at: new Date() },
  ];
  expect(compareStorage(objects, rows, { now, minAgeMs: 3600e3 })).toEqual({
    orphanObjects: [{ organizationId: a, documentId: '22222222-2222-4222-8222-222222222222' }],
    missingObjects: [{ documentId: 'd2' }],
  });
});

test('parseArgs validates input', () => {
  expect(parseArgs([])).toEqual({ minAgeMinutes: 60 });
  expect(() => parseArgs(['--org', 'x'])).toThrow('--org');
  expect(() => parseArgs(['--min-age-minutes', '-1'])).toThrow('--min-age-minutes');
  expect(() => parseArgs(['--delete'])).toThrow('Unknown argument');
});

test('against the real bucket and database', async () => {
  const orphanDoc = crypto.randomUUID();
  await minio.uploadObject(key(orphanDoc), Buffer.from('%PDF-1.4 orphan'), 'application/pdf');
  const liveDoc = crypto.randomUUID();
  await pool.query(
    `INSERT INTO documents (id, organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, $3, 'live.pdf', 'live.pdf', 'application/pdf', 1, $4, 'ready')`,
    [liveDoc, org.orgId, org.users.admin.id, key(liveDoc, 'live.pdf')]);
  const keptDoc = crypto.randomUUID();
  await minio.uploadObject(key(keptDoc), Buffer.from('%PDF-1.4 kept'), 'application/pdf');
  await pool.query(
    `INSERT INTO documents (id, organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, $3, 'f.pdf', 'f.pdf', 'application/pdf', 1, $4, 'ready')`,
    [keptDoc, org.orgId, org.users.admin.id, key(keptDoc)]);

  const deps = { pool, withTenantTransaction, minioClient: minio.client, bucket: minio.defaultBucket, org: org.orgId };
  const fresh = await buildReport({ ...deps, minAgeMinutes: 60 });
  expect(fresh.totals).toMatchObject({ organizations: 1, objects: 2, documents: 2, orphanObjects: 0, missingObjects: 1 });

  const later = await buildReport({ ...deps, minAgeMinutes: 60, now: Date.now() + 2 * 3600e3 });
  expect(later.totals).toMatchObject({ orphanObjects: 1, missingObjects: 1 });
  expect(later.findings).toEqual(expect.arrayContaining([
    { orphanObject: { organizationId: org.orgId, documentId: orphanDoc } },
    { missingObject: { organizationId: org.orgId, documentId: liveDoc } },
  ]));
  expect(JSON.stringify(later)).not.toContain('.pdf'); // ids only, never file names
});
