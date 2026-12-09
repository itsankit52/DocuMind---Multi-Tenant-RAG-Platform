/**
 * Performance Phase 2, P1-1 — the tenant transaction preamble (BEGIN, SET LOCAL ROLE documind_app,
 * transaction-local tenant setting) is sent in ONE round trip. These tests pin the security
 * properties that must not change: role, RLS, transaction-local tenant context (no leak through a
 * reused pooled connection after COMMIT or ROLLBACK), rollback on a failure inside the preamble,
 * and that nothing other than a canonical UUID is ever spliced into SQL text.
 * Runs against documind_test only.
 */
const crypto = require('crypto');
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const { withTenantTransaction, combinedPreamble } = require('../../src/db/transaction');
const h = require('../streaming/stream.helpers');

let A;
let B;
let docA;
let docB;
let loginUser;

/** Spy on every query sent by the client that withTenantTransaction checks out next. */
function spyOnNextClient() {
  const realConnect = pool.connect.bind(pool);
  const holder = { client: null, calls: [] };
  jest.spyOn(pool, 'connect').mockImplementation(async (...args) => {
    const client = await realConnect(...args);
    holder.client = client;
    const original = client.query;
    jest.spyOn(client, 'query').mockImplementation(function spied(...qargs) {
      holder.calls.push(typeof qargs[0] === 'string' ? qargs[0] : qargs[0] && qargs[0].text);
      return original.apply(this, qargs);
    });
    return client;
  });
  return holder;
}

/** State of the next idle pooled connection, read outside any tenant transaction. */
async function connectionState() {
  const client = await pool.connect();
  try {
    const { rows: [row] } = await client.query(
      'SELECT pg_backend_pid() AS pid, current_user AS usr, current_setting($1, true) AS tenant',
      [env.PG_TENANT_SETTING],
    );
    return row;
  } finally {
    client.release();
  }
}

async function insertDoc(org, name) {
  const { rows: [doc] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, $3, $3, 'application/pdf', 10, $4, 'ready') RETURNING id`,
    [org.orgId, org.users.admin.id, name, `preamble-test/${crypto.randomUUID()}.pdf`],
  );
  return doc.id;
}

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('preamble-a', ['admin']);
  B = await h.createOrgWithUsers('preamble-b', ['admin']);
  docA = await insertDoc(A, 'a.pdf');
  docB = await insertDoc(B, 'b.pdf');
  loginUser = (await pool.query('SELECT current_user AS u')).rows[0].u;
});

afterEach(() => { jest.restoreAllMocks(); });

afterAll(async () => {
  await h.truncateAll();
  await pool.end();
});

describe('combinedPreamble (pure)', () => {
  const fakeClient = { escapeLiteral: s => `'${String(s).replace(/'/g, "''")}'` };
  const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';

  test('builds BEGIN; SET LOCAL ROLE; transaction-local set_config for a canonical UUID', () => {
    expect(combinedPreamble(fakeClient, 'app.current_tenant', uuid)).toBe(
      `BEGIN; SET LOCAL ROLE documind_app; SELECT set_config('app.current_tenant', '${uuid}', true)`);
    expect(combinedPreamble(fakeClient, 'app.current_tenant', uuid.toUpperCase())).toContain(uuid.toUpperCase());
  });

  test.each([
    ['SQL injection after a UUID', `${uuid}'; SET ROLE postgres; --`],
    ['quote only', "'"],
    ['statement separator', `${uuid};`],
    ['UUID without dashes', uuid.replace(/-/g, '')],
    ['braced UUID', `{${uuid}}`],
    ['trailing newline', `${uuid}\n`],
    ['empty string', ''],
    ['null', null],
    ['undefined', undefined],
    ['number', 42],
    ['object', { toString: () => uuid }],
  ])('tenant id rejected for the combined form: %s', (_label, tenantId) => {
    expect(combinedPreamble(fakeClient, 'app.current_tenant', tenantId)).toBeNull();
  });

  test.each([
    'app.current_tenant; DROP TABLE documents',
    "app.current_tenant'",
    'current_tenant',
    'App.Current_Tenant',
    'a.b.c',
    '',
    null,
  ])('setting name rejected for the combined form: %p', (name) => {
    expect(combinedPreamble(fakeClient, name, uuid)).toBeNull();
  });

  test('a client without escapeLiteral falls back', () => {
    expect(combinedPreamble({}, 'app.current_tenant', uuid)).toBeNull();
  });
});

describe('withTenantTransaction on the real database', () => {
  test('a UUID tenant uses exactly one round trip for the preamble, then the callback, then COMMIT', async () => {
    const spy = spyOnNextClient();
    await withTenantTransaction(A.orgId, c => c.query('SELECT 1'));
    // Phase 3.2: the API's transaction-local limits ride in the same single round trip.
    expect(spy.calls).toEqual([
      'BEGIN; SET LOCAL ROLE documind_app; SET LOCAL statement_timeout = 15000; SET LOCAL lock_timeout = 5000; '
        + `SET LOCAL idle_in_transaction_session_timeout = 60000; SELECT set_config('${env.PG_TENANT_SETTING}', '${A.orgId}', true)`,
      'SELECT 1',
      'COMMIT',
    ]);
  });

  test('inside the transaction: role documind_app, tenant setting = the organisation, login unchanged', async () => {
    const seen = await withTenantTransaction(A.orgId, async c => (await c.query(
      'SELECT current_user AS usr, session_user AS sess, current_setting($1, true) AS tenant, '
      + "(SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass", [env.PG_TENANT_SETTING])).rows[0]);
    expect(seen).toEqual({ usr: 'documind_app', sess: loginUser, tenant: A.orgId, bypass: false });
  });

  test('RLS: tenant A sees only its document; tenant B sees only its document', async () => {
    const list = org => withTenantTransaction(org.orgId, async c => (await c.query('SELECT id FROM documents ORDER BY id')).rows.map(r => r.id));
    expect(await list(A)).toEqual([docA]);
    expect(await list(B)).toEqual([docB]);
    expect(await withTenantTransaction(B.orgId, async c => (await c.query('SELECT id FROM documents WHERE id = $1', [docA])).rowCount)).toBe(0);
  });

  test('RLS WITH CHECK: tenant B cannot write a row for tenant A', async () => {
    await expect(withTenantTransaction(B.orgId, c => c.query(
      "INSERT INTO audit_logs (organization_id, actor_id, action, resource_id, metadata) VALUES ($1, NULL, 'X', NULL, '{}')", [A.orgId],
    ))).rejects.toMatchObject({ code: '42501' });
  });

  test('no tenant leak after COMMIT on the same pooled connection, and A → B reuse stays isolated', async () => {
    const pidA = await withTenantTransaction(A.orgId, async c => (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    const after = await connectionState();
    expect(after.pid).toBe(pidA); // the very same connection was handed out again
    expect(after.usr).toBe(loginUser);
    expect(after.tenant || '').toBe('');

    // Reuse the same connection for tenant B: only B's data is visible.
    const asB = await withTenantTransaction(B.orgId, async c => ({
      pid: (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
      ids: (await c.query('SELECT id FROM documents')).rows.map(r => r.id),
    }));
    expect(asB.pid).toBe(pidA);
    expect(asB.ids).toEqual([docB]);
  });

  test('no tenant leak after ROLLBACK (callback error) on the same pooled connection', async () => {
    let pid;
    const boom = new Error('callback failed');
    await expect(withTenantTransaction(A.orgId, async c => {
      pid = (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      throw boom;
    })).rejects.toBe(boom);
    const after = await connectionState();
    expect(after.pid).toBe(pid);
    expect(after.usr).toBe(loginUser);
    expect(after.tenant || '').toBe('');
  });

  test('a failure inside the combined preamble rolls back the whole transaction and leaves a clean connection', async () => {
    const spy = spyOnNextClient();
    const realConnect = pool.connect.getMockImplementation();
    // Make the SET LOCAL ROLE part of the single preamble query fail on the server.
    jest.spyOn(pool, 'connect').mockImplementation(async (...args) => {
      const client = await realConnect(...args);
      const spied = client.query;
      client.query = function failingPreamble(text, ...rest) {
        if (typeof text === 'string' && text.startsWith('BEGIN;')) text = text.replace('documind_app', 'documind_no_such_role');
        return spied.call(this, text, ...rest);
      };
      return client;
    });
    const callback = jest.fn();
    await expect(withTenantTransaction(A.orgId, callback)).rejects.toMatchObject({ code: '22023' });
    expect(callback).not.toHaveBeenCalled();
    expect(spy.calls[spy.calls.length - 1]).toBe('ROLLBACK');
    jest.restoreAllMocks();
    const after = await connectionState();
    expect(after.usr).toBe(loginUser);
    expect(after.tenant || '').toBe('');
  });

  test('server semantics relied on: an error mid-way through the multi-statement preamble aborts the open transaction', async () => {
    const client = await pool.connect();
    try {
      const literal = client.escapeLiteral(A.orgId);
      await expect(client.query(`BEGIN; SET LOCAL ROLE documind_no_such_role; SELECT set_config('${env.PG_TENANT_SETTING}', ${literal}, true)`))
        .rejects.toMatchObject({ code: '22023' });
      // still inside the (aborted) transaction block: nothing runs until ROLLBACK
      await expect(client.query('SELECT 1')).rejects.toMatchObject({ code: '25P02' });
      await client.query('ROLLBACK');
      const { rows: [row] } = await client.query('SELECT current_user AS usr, current_setting($1, true) AS tenant', [env.PG_TENANT_SETTING]);
      expect(row.usr).toBe(loginUser);
      expect(row.tenant || '').toBe('');
    } finally {
      client.release();
    }
  });

  test('a non-UUID tenant id keeps the parameterised 3-statement path and is never spliced into SQL', async () => {
    const hostile = `${A.orgId}'; RESET ROLE; --`;
    const spy = spyOnNextClient();
    await expect(withTenantTransaction(hostile, async (c) => {
      const { rows: [row] } = await c.query('SELECT current_user AS usr, current_setting($1, true) AS tenant', [env.PG_TENANT_SETTING]);
      expect(row).toEqual({ usr: 'documind_app', tenant: hostile }); // stored as an inert string
      return c.query('SELECT id FROM documents'); // the RLS cast rejects it
    })).rejects.toMatchObject({ code: '22P02' });
    // Phase 3.2: the API's transaction-local limits sit between the role and the tenant setting.
    expect(spy.calls.slice(0, 6)).toEqual([
      'BEGIN', 'SET LOCAL ROLE documind_app',
      'SET LOCAL statement_timeout = 15000', 'SET LOCAL lock_timeout = 5000', 'SET LOCAL idle_in_transaction_session_timeout = 60000',
      'SELECT set_config($1, $2, true)',
    ]);
    expect(spy.calls.join('\n')).not.toContain('RESET ROLE');
    expect(spy.calls[spy.calls.length - 1]).toBe('ROLLBACK');
  });

  test('an upper-case UUID behaves exactly like the lower-case one under RLS', async () => {
    const ids = await withTenantTransaction(A.orgId.toUpperCase(), async c => (await c.query('SELECT id FROM documents')).rows.map(r => r.id));
    expect(ids).toEqual([docA]);
  });

  test('FORCE row level security remains enabled on all 8 tenant tables', async () => {
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relrowsecurity AND relforcerowsecurity");
    expect(rows[0].n).toBe(8);
  });
});
