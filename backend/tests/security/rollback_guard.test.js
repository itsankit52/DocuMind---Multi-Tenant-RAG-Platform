/**
 * Audit BE-10: when the connection dies inside a transaction, the caller sees the ORIGINAL error,
 * not the failure of the ROLLBACK that follows. Real PostgreSQL (documind_test).
 */
const { pool } = require('../../src/db');
const { withTenantTransaction } = require('../../src/db/transaction');
const h = require('../streaming/stream.helpers');

let org;
beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('rb-guard', ['admin']);
});
afterAll(async () => {
  await h.truncateAll();
  await pool.end();
});

test('a terminated connection surfaces the original error', async () => {
  const original = new Error('original failure');
  const err = await withTenantTransaction(org.orgId, async (client) => {
    const { rows: [{ pid }] } = await client.query('SELECT pg_backend_pid() AS pid');
    await pool.query('SELECT pg_terminate_backend($1)', [pid]); // the session dies
    await client.query('SELECT 1').catch(() => {}); // the client notices
    throw original;
  }).catch(e => e);
  expect(err).toBe(original);
});

test('the pool still works afterwards', async () => {
  const n = await withTenantTransaction(org.orgId, async (c) => (await c.query('SELECT 1 AS n')).rows[0].n);
  expect(n).toBe(1);
});
