/**
 * Audit DB-05: audit-log pages must not skip entries that share a timestamp down to the
 * microsecond (rows written in one transaction get the same now()). Real PostgreSQL.
 */
const { pool } = require('../../src/db');
const { listAuditLogs, decodeCursor } = require('../../src/audit/audit-log.reader');
const h = require('../streaming/stream.helpers');

let org;
beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('db05', ['admin']);
  for (const at of ['2026-01-01 00:00:00.123456+00', '2026-01-01 00:00:00.123456+00', '2026-01-01 00:00:00.123456+00', '2026-01-01 00:00:00.123+00']) {
    await pool.query(
      "INSERT INTO audit_logs (organization_id, actor_id, action, metadata, created_at) VALUES ($1, $2, 'ORG_UPDATE', '{}', $3)",
      [org.orgId, org.users.admin.id, at]);
  }
});
afterAll(async () => {
  await h.truncateAll();
  await pool.end();
});

test('page size 2 over 3 same-microsecond entries plus one older: all 4 returned once', async () => {
  const seen = [];
  let cursor;
  for (let i = 0; i < 5; i += 1) {
    const page = await listAuditLogs({ organizationId: org.orgId, limit: 2, cursor });
    seen.push(...page.entries.map(e => e.id));
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  expect(seen).toHaveLength(4);
  expect(new Set(seen).size).toBe(4);
});

test('the cursor keeps microseconds; millisecond cursors still parse; junk is a 400', () => {
  const enc = (s) => Buffer.from(s).toString('base64url');
  const id = '0b7c6f5e-1a2b-4c3d-8e9f-001122334455';
  expect(decodeCursor(enc(`2026-01-01T00:00:00.123456Z|${id}`))).toEqual({ at: '2026-01-01T00:00:00.123456Z', id });
  expect(decodeCursor(enc(`2026-01-01T00:00:00.123Z|${id}`))).toEqual({ at: '2026-01-01T00:00:00.123Z', id });
  for (const bad of [`yesterday|${id}`, `2026-01-01 00:00:00|${id}`, '2026-01-01T00:00:00.123456Z|nope']) {
    expect(() => decodeCursor(enc(bad))).toThrow('Invalid cursor.');
  }
});
