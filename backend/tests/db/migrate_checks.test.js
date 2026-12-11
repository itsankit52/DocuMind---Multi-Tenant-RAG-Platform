/**
 * Audit DB-11: migrate.js refuses out-of-order files and verifies row-level security on every
 * tenant table and every table documind_app can reach (not only tables that already have RLS).
 * Catalog cases run in a rolled-back transaction. Real PostgreSQL (documind_test).
 */
const { pool } = require('../../src/db');
const { outOfOrder, rlsProblems } = require('../../migrate');

afterAll(() => pool.end());

describe('outOfOrder', () => {
  const files = ['001_a.sql', '002_b.sql', '003_c.sql', '004_d.sql'];
  test('nothing pending, or only newer files pending: fine', () => {
    expect(outOfOrder(files, new Set(files))).toEqual([]);
    expect(outOfOrder(files, new Set(['001_a.sql', '002_b.sql']))).toEqual([]);
    expect(outOfOrder(files, new Set())).toEqual([]);
  });
  test('a pending file before the newest applied one is reported', () => {
    expect(outOfOrder(files, new Set(['001_a.sql', '003_c.sql']))).toEqual(['002_b.sql']);
  });
  test('applied names missing from disk do not count as the newest', () => {
    expect(outOfOrder(files, new Set(['001_a.sql', '999_future.sql']))).toEqual([]);
  });
});

async function inRolledBack(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    return await fn(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

describe('rlsProblems', () => {
  test('the migrated test database has none', async () => {
    const { problems, tables } = await inRolledBack(rlsProblems);
    expect(problems).toEqual([]);
    expect(tables.map(t => t.table)).toEqual(expect.arrayContaining(['documents', 'messages', 'memberships', 'outbox_events']));
  });

  test('a new tenant table without RLS is reported', async () => {
    const { problems } = await inRolledBack(async (c) => {
      await c.query('CREATE TABLE db11_tenant_thing (id int, organization_id uuid)');
      return rlsProblems(c);
    });
    expect(problems).toEqual(['db11_tenant_thing (no row-level security)']);
  });

  test('a table documind_app can reach without RLS is reported (e.g. via default privileges)', async () => {
    const { problems } = await inRolledBack(async (c) => {
      await c.query('CREATE TABLE db11_shared_thing (id int)');
      await c.query('GRANT SELECT ON db11_shared_thing TO documind_app');
      return rlsProblems(c);
    });
    expect(problems).toEqual(['db11_shared_thing (no row-level security)']);
  });

  test('RLS without FORCE, or without policies, is reported', async () => {
    const { problems } = await inRolledBack(async (c) => {
      await c.query('CREATE TABLE db11_a (id int, organization_id uuid)');
      await c.query('ALTER TABLE db11_a ENABLE ROW LEVEL SECURITY');
      await c.query('CREATE TABLE db11_b (id int, organization_id uuid)');
      await c.query('ALTER TABLE db11_b ENABLE ROW LEVEL SECURITY');
      await c.query('CREATE POLICY p ON db11_b USING (true)');
      return rlsProblems(c);
    });
    expect(problems.sort()).toEqual(['db11_a (no policies)', 'db11_b (not forced)']);
  });
});
