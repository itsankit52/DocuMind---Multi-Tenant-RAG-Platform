/**
 * Audit MT-01 (migration 022): the RLS-bound tenant role documind_app cannot reach identity data
 * or another organization's memberships / outbox events, while the login roles keep working.
 * Real PostgreSQL (documind_test).
 */
const { pool } = require('../../src/db');
const { withTenantTransaction } = require('../../src/db/transaction');
const h = require('../streaming/stream.helpers');

let orgA;
let orgB;
let outboxB;

beforeAll(async () => {
  await h.truncateAll();
  orgA = await h.createOrgWithUsers('mt1a', ['admin']);
  orgB = await h.createOrgWithUsers('mt1b', ['admin', 'member']);
  ({ rows: [outboxB] } = await pool.query(
    `INSERT INTO outbox_events (organization_id, aggregate_type, aggregate_id, event_type, payload, status)
     VALUES ($1, 'document', gen_random_uuid(), 'probe', '{}', 'pending') RETURNING id`,
    [orgB.orgId],
  ));
});
afterAll(async () => {
  await h.truncateAll();
  await pool.end();
});

const asTenantA = (sql, params) => withTenantTransaction(orgA.orgId, c => c.query(sql, params));

describe('documind_app inside tenant A', () => {
  test('cannot read any password hash', async () => {
    await expect(asTenantA('SELECT password_hash FROM users LIMIT 1')).rejects.toMatchObject({ code: '42501' });
    await expect(asTenantA('SELECT * FROM users LIMIT 1')).rejects.toMatchObject({ code: '42501' });
  });

  test('can still read the public user columns it needs', async () => {
    const { rows } = await asTenantA('SELECT id, email, full_name, status FROM users WHERE id = $1', [orgA.users.admin.id]);
    expect(rows).toHaveLength(1);
  });

  test('cannot read oauth_accounts or create users', async () => {
    await expect(asTenantA('SELECT 1 FROM oauth_accounts')).rejects.toMatchObject({ code: '42501' });
    await expect(asTenantA("INSERT INTO users (email, full_name) VALUES ('x@mt1.test', 'x')")).rejects.toMatchObject({ code: '42501' });
  });

  test('sees and changes only its own organization\'s memberships', async () => {
    const seen = await asTenantA('SELECT DISTINCT organization_id FROM memberships');
    expect(seen.rows.map(r => r.organization_id)).toEqual([orgA.orgId]);
    const promote = await asTenantA("UPDATE memberships SET role = 'admin' WHERE organization_id = $1", [orgB.orgId]);
    expect(promote.rowCount).toBe(0);
    await expect(asTenantA("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'admin')",
      [orgB.orgId, orgA.users.admin.id])).rejects.toMatchObject({ code: '42501' });
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM memberships WHERE organization_id = $1 AND role = 'admin'", [orgB.orgId]);
    expect(rows[0].n).toBe(1);
  });

  test('cannot see, change or delete another organization\'s outbox events', async () => {
    expect((await asTenantA('SELECT 1 FROM outbox_events WHERE id = $1', [outboxB.id])).rowCount).toBe(0);
    await expect(asTenantA("UPDATE outbox_events SET status = 'published' WHERE id = $1", [outboxB.id])).rejects.toMatchObject({ code: '42501' });
    await expect(asTenantA('DELETE FROM outbox_events WHERE id = $1', [outboxB.id])).rejects.toMatchObject({ code: '42501' });
    await expect(asTenantA(
      `INSERT INTO outbox_events (organization_id, aggregate_type, aggregate_id, event_type, payload, status)
       VALUES ($1, 'document', gen_random_uuid(), 'probe', '{}', 'pending')`, [orgB.orgId],
    )).rejects.toMatchObject({ code: '42501' });
  });

  test('can still write its own outbox events', async () => {
    const { rows } = await asTenantA(
      `INSERT INTO outbox_events (organization_id, aggregate_type, aggregate_id, event_type, payload, status)
       VALUES ($1, 'document', gen_random_uuid(), 'probe', '{}', 'pending') RETURNING id`, [orgA.orgId],
    );
    expect(rows).toHaveLength(1);
  });
});

describe('login roles keep cross-organization access', () => {
  const asRole = async (role, sql, params) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL ROLE ${role}`);
      return await client.query(sql, params);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  };

  test('documind_api reads memberships of every organization and can publish outbox events', async () => {
    const { rows } = await asRole('documind_api', 'SELECT DISTINCT organization_id FROM memberships WHERE organization_id = ANY($1::uuid[])', [[orgA.orgId, orgB.orgId]]);
    expect(rows).toHaveLength(2);
    expect((await asRole('documind_api', "UPDATE outbox_events SET status = 'published' WHERE id = $1", [outboxB.id])).rowCount).toBe(1);
  });

  test('Google sign-in queries work under documind_api (the production API login role)', async () => {
    const oauthRepo = require('../../src/repositories/oauth.repository');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE documind_api');
      const user = await oauthRepo.createUser(client, { email: 'g-mt1@documind.test', fullName: 'G', avatarUrl: null });
      await oauthRepo.linkProvider(client, { userId: user.id, provider: 'google', providerUserId: 'sub-mt1' });
      expect((await oauthRepo.findUserByProviderIdentity(client, 'google', 'sub-mt1')).id).toBe(user.id);
      expect((await oauthRepo.findUserByEmail(client, 'g-mt1@documind.test')).has_password).toBe(false);
      expect((await oauthRepo.findUserForUpdate(client, user.id)).id).toBe(user.id);
      expect(await oauthRepo.findProviderLinkForUser(client, user.id, 'google')).toBeTruthy();
      await oauthRepo.updateProfileFromProvider(client, user.id, { fullName: 'Other', avatarUrl: 'https://x.test/a.png' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  test('documind_worker (outbox relay) sees every organization\'s pending events', async () => {
    expect((await asRole('documind_worker', 'SELECT 1 FROM outbox_events WHERE id = $1', [outboxB.id])).rowCount).toBe(1);
  });
});
