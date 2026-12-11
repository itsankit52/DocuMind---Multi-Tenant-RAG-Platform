/**
 * Performance Phase 3, Step 3.2 (H3/H4) — bounded database waits.
 *  - The pool waits at most DB_POOL_CONNECTION_TIMEOUT_MS for a free connection (503, not a hang,
 *    and not a 401 from the auth middleware).
 *  - API tenant transactions carry transaction-local statement / lock / idle-in-transaction limits
 *    in the same single preamble round trip; the worker's job transaction carries none.
 *  - SET LOCAL never leaks to the next user of a pooled connection (COMMIT or ROLLBACK).
 *  - A delete or rename of a document the worker is processing returns a retryable 409 after the
 *    lock timeout instead of waiting for the whole job; nothing is changed.
 * Runs against documind_test only.
 */
const crypto = require('crypto');
const { Client } = require('pg');
const supertest = require('supertest');
const app = require('../../src/app');
const env = require('../../src/config/env');
const { pool, poolOptionsFor, DEFAULT_IDLE_TIMEOUT_MS } = require('../../src/db');
const { withTenantTransaction, combinedPreamble, transactionLimitStatements } = require('../../src/db/transaction');
const AppError = require('../../src/utils/AppError');
const { createErrorHandler } = require('../../src/middleware/error-handler');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const h = require('../streaming/stream.helpers');

const DOC_BUSY = 'This document is being processed. Try again when it has finished.';
let A;
let B;

const api = (org) => {
  const auth = (r) => r.set('Authorization', `Bearer ${org.users.admin.token}`).set('X-Organization-Id', org.orgId);
  const req = supertest(app);
  return {
    get: (url) => auth(req.get(url)),
    del: (url) => auth(req.delete(url)),
    patch: (url) => auth(req.patch(url)),
  };
};

async function insertDoc(org, name) {
  const { rows: [doc] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, $3, $3, 'application/pdf', 10, $4, 'ready') RETURNING id`,
    [org.orgId, org.users.admin.id, name, `p32-test/${crypto.randomUUID()}.pdf`],
  );
  return doc.id;
}

/** A separate connection that behaves like the worker: holds the document row lock (markProcessing). */
async function holdDocumentLockLikeWorker(org, documentId) {
  const c = new Client({ connectionString: env.DATABASE_URL });
  await c.connect();
  await c.query('BEGIN');
  await c.query('SET LOCAL ROLE documind_app');
  await c.query('SELECT set_config($1, $2, true)', [env.PG_TENANT_SETTING, org.orgId]);
  const { rowCount } = await c.query(
    "UPDATE documents SET status = 'processing', updated_at = now() WHERE id = $1 AND deleted_at IS NULL",
    [documentId],
  );
  expect(rowCount).toBe(1);
  return {
    release: async () => { await c.query('ROLLBACK'); await c.end(); },
  };
}

/** Run fn with temporary values on the shared env object, always restored. */
async function withEnv(patch, fn) {
  const saved = {};
  for (const k of Object.keys(patch)) { saved[k] = env[k]; env[k] = patch[k]; }
  try { return await fn(); } finally { Object.assign(env, saved); }
}

async function withProcessRole(role, fn) {
  const saved = process.env.DOCUMIND_PROCESS_ROLE;
  if (role === undefined) delete process.env.DOCUMIND_PROCESS_ROLE; else process.env.DOCUMIND_PROCESS_ROLE = role;
  try { return await fn(); } finally {
    if (saved === undefined) delete process.env.DOCUMIND_PROCESS_ROLE; else process.env.DOCUMIND_PROCESS_ROLE = saved;
  }
}

const limitsQuery = `SELECT pg_backend_pid() AS pid, current_user AS usr,
  current_setting('statement_timeout') AS st, current_setting('lock_timeout') AS lt,
  current_setting('idle_in_transaction_session_timeout') AS it`;

async function idleConnectionLimits() {
  const c = await pool.connect();
  try { return (await c.query(limitsQuery)).rows[0]; } finally { c.release(); }
}

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('p32-a', ['admin']);
  B = await h.createOrgWithUsers('p32-b', ['admin']);
});

afterEach(() => { jest.restoreAllMocks(); });

afterAll(async () => {
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

describe('configuration (pure)', () => {
  test('pool options: bounded connection wait, keep-alive and a per-process application_name', () => {
    const cfg = { DATABASE_URL: 'postgres://u@h/db', DATABASE_POOL_MAX: 7, DB_POOL_CONNECTION_TIMEOUT_MS: 1234 };
    const apiOpts = poolOptionsFor(undefined, cfg);
    expect(apiOpts).toMatchObject({ max: 7, connectionTimeoutMillis: 1234, keepAlive: true, application_name: 'documind-api' });
    expect(poolOptionsFor('worker', cfg).application_name).toBe('documind-worker');
    expect(pool.options.connectionTimeoutMillis).toBe(env.DB_POOL_CONNECTION_TIMEOUT_MS);
    expect(pool.options.keepAlive).toBe(true);
  });

  test('Phase 4.2: idle timeout by role — API keeps 10 s, worker 30 s, an explicit value wins for both', () => {
    const cfg = { DATABASE_URL: 'postgres://u@h/db', DATABASE_POOL_MAX: 7, DB_POOL_CONNECTION_TIMEOUT_MS: 1234 };
    expect(poolOptionsFor(undefined, cfg).idleTimeoutMillis).toBe(10000);
    expect(poolOptionsFor('api', cfg).idleTimeoutMillis).toBe(10000);
    expect(poolOptionsFor('worker', cfg).idleTimeoutMillis).toBe(30000);
    expect(DEFAULT_IDLE_TIMEOUT_MS).toEqual({ api: 10000, worker: 30000 });
    const explicit = { ...cfg, DB_POOL_IDLE_TIMEOUT_MS: 45000 };
    expect(poolOptionsFor(undefined, explicit).idleTimeoutMillis).toBe(45000);
    expect(poolOptionsFor('worker', explicit).idleTimeoutMillis).toBe(45000);
    // 0 is a valid explicit value (pg: never close idle clients), not "unset"
    expect(poolOptionsFor('worker', { ...cfg, DB_POOL_IDLE_TIMEOUT_MS: 0 }).idleTimeoutMillis).toBe(0);
    // This (API-role) test process: setting unset -> unchanged pg default
    expect(env.DB_POOL_IDLE_TIMEOUT_MS).toBeUndefined();
    expect(pool.options.idleTimeoutMillis).toBe(10000);
  });

  test('Phase 4.2: DB_POOL_IDLE_TIMEOUT_MS / WORKER_READY_DB_TIMEOUT_MS parsing and validation', () => {
    // Load env.js in isolation with overrides; an invalid value makes it call process.exit(1).
    const load = (overrides) => {
      const saved = {};
      for (const k of Object.keys(overrides)) { saved[k] = process.env[k]; }
      const exit = jest.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit ${code}`); });
      const err = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        for (const [k, v] of Object.entries(overrides)) {
          if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
        let loaded;
        jest.isolateModules(() => { loaded = require('../../src/config/env'); });
        return loaded;
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
        exit.mockRestore();
        err.mockRestore();
      }
    };
    const unset = { DB_POOL_IDLE_TIMEOUT_MS: undefined, WORKER_READY_DB_TIMEOUT_MS: undefined };
    expect(load(unset)).toMatchObject({ WORKER_READY_DB_TIMEOUT_MS: 5000, HEALTH_CHECK_TIMEOUT_MS: env.HEALTH_CHECK_TIMEOUT_MS });
    expect(load(unset).DB_POOL_IDLE_TIMEOUT_MS).toBeUndefined();
    expect(load({ DB_POOL_IDLE_TIMEOUT_MS: '' }).DB_POOL_IDLE_TIMEOUT_MS).toBeUndefined(); // empty line in .env
    expect(load({ DB_POOL_IDLE_TIMEOUT_MS: '45000' }).DB_POOL_IDLE_TIMEOUT_MS).toBe(45000);
    expect(load({ DB_POOL_IDLE_TIMEOUT_MS: '0' }).DB_POOL_IDLE_TIMEOUT_MS).toBe(0);
    expect(load({ WORKER_READY_DB_TIMEOUT_MS: '4000' }).WORKER_READY_DB_TIMEOUT_MS).toBe(4000);
    for (const bad of ['abc', '-1', '1.5', '3600001']) {
      expect(() => load({ DB_POOL_IDLE_TIMEOUT_MS: bad })).toThrow('exit 1');
    }
    for (const bad of ['abc', '50', '60001']) {
      expect(() => load({ WORKER_READY_DB_TIMEOUT_MS: bad })).toThrow('exit 1');
    }
  });

  test('defaults are 10 s pool wait, 15 s statement, 5 s lock, 60 s idle-in-transaction', () => {
    expect(env.DB_POOL_CONNECTION_TIMEOUT_MS).toBe(10000);
    expect(transactionLimitStatements(undefined, env)).toEqual([
      'SET LOCAL statement_timeout = 15000',
      'SET LOCAL lock_timeout = 5000',
      'SET LOCAL idle_in_transaction_session_timeout = 60000',
    ]);
  });

  test('the worker gets only an idle limit of JOB_LOCK_TIMEOUT_MINUTES (audit DOC-04); 0 switches a limit off', () => {
    expect(transactionLimitStatements('worker', env)).toEqual(['SET LOCAL idle_in_transaction_session_timeout = 1800000']);
    expect(transactionLimitStatements('worker', { JOB_LOCK_TIMEOUT_MINUTES: 0 })).toEqual([]);
    expect(transactionLimitStatements('worker', { JOB_LOCK_TIMEOUT_MINUTES: '1; DROP TABLE users' })).toEqual([]);
    expect(transactionLimitStatements('worker', { JOB_LOCK_TIMEOUT_MINUTES: 1.5 })).toEqual([]);
    expect(transactionLimitStatements('worker', { JOB_LOCK_TIMEOUT_MINUTES: 10 ** 9 })).toEqual(['SET LOCAL idle_in_transaction_session_timeout = 2147483647']);
    expect(transactionLimitStatements(undefined, {
      DB_API_STATEMENT_TIMEOUT_MS: 0, DB_API_LOCK_TIMEOUT_MS: 5000, DB_API_IDLE_TX_TIMEOUT_MS: 0,
    })).toEqual(['SET LOCAL lock_timeout = 5000']);
  });

  test.each([
    ['a string with SQL', '1; DROP TABLE users'],
    ['a negative number', -5],
    ['a fraction', 1.5],
    ['NaN', NaN],
    ['undefined', undefined],
  ])('a non-integer limit (%s) is never spliced into SQL', (_label, value) => {
    const out = transactionLimitStatements(undefined, {
      DB_API_STATEMENT_TIMEOUT_MS: value, DB_API_LOCK_TIMEOUT_MS: value, DB_API_IDLE_TX_TIMEOUT_MS: value,
    });
    expect(out).toEqual([]);
  });

  test('limits ride inside the single preamble, after SET LOCAL ROLE and before the tenant setting', () => {
    const client = { escapeLiteral: (s) => `'${s}'` };
    const sql = combinedPreamble(client, 'app.current_tenant', A.orgId, ['SET LOCAL lock_timeout = 5000']);
    expect(sql).toBe(`BEGIN; SET LOCAL ROLE documind_app; SET LOCAL lock_timeout = 5000; SELECT set_config('app.current_tenant', '${A.orgId}', true)`);
    expect(combinedPreamble(client, 'app.current_tenant', 'not-a-uuid', ['SET LOCAL lock_timeout = 5000'])).toBeNull();
  });
});

describe('API tenant transactions carry the limits (one round trip, no leak)', () => {
  test('inside: limits set, role documind_app, tenant set; still one preamble round trip', async () => {
    const realConnect = pool.connect.bind(pool);
    const calls = [];
    jest.spyOn(pool, 'connect').mockImplementationOnce(async (...args) => {
      const client = await realConnect(...args);
      const original = client.query;
      jest.spyOn(client, 'query').mockImplementation(function spied(...q) {
        calls.push(typeof q[0] === 'string' ? q[0] : q[0].text);
        return original.apply(this, q);
      });
      return client;
    });
    const row = await withTenantTransaction(A.orgId, async (c) => (await c.query(
      `${limitsQuery}, current_setting($1, true) AS tenant`, [env.PG_TENANT_SETTING],
    )).rows[0]);
    expect(row).toMatchObject({ usr: 'documind_app', st: '15s', lt: '5s', it: '1min', tenant: A.orgId });
    expect(calls).toHaveLength(3); // preamble, the query, COMMIT
    expect(calls[0]).toMatch(/^BEGIN; SET LOCAL ROLE documind_app; SET LOCAL statement_timeout = 15000; SET LOCAL lock_timeout = 5000; SET LOCAL idle_in_transaction_session_timeout = 60000; SELECT set_config/);
  });

  test('after COMMIT the same pooled connection is back to the server defaults', async () => {
    const inside = await withTenantTransaction(A.orgId, async (c) => (await c.query(limitsQuery)).rows[0]);
    const after = await idleConnectionLimits();
    expect(after.pid).toBe(inside.pid);
    expect(after).toMatchObject({ st: '0', lt: '0', it: '0' });
    expect(after.usr).not.toBe('documind_app');
  });

  test('after ROLLBACK the same pooled connection is back to the server defaults', async () => {
    let pid;
    await expect(withTenantTransaction(A.orgId, async (c) => {
      pid = (await c.query(limitsQuery)).rows[0].pid;
      throw new Error('boom');
    })).rejects.toThrow('boom');
    const after = await idleConnectionLimits();
    expect(after.pid).toBe(pid);
    expect(after).toMatchObject({ st: '0', lt: '0', it: '0' });
  });

  test('the parameterised fallback path (non-canonical tenant id) applies the same limits', async () => {
    const row = await withTenantTransaction('not-a-uuid', async (c) => (await c.query(limitsQuery)).rows[0]);
    expect(row).toMatchObject({ usr: 'documind_app', st: '15s', lt: '5s', it: '1min' });
  });

  test('the worker process role gets no statement/lock limit, only the job idle limit (DOC-04)', async () => {
    const row = await withProcessRole('worker', () => withTenantTransaction(A.orgId, async (c) => (await c.query(limitsQuery)).rows[0]));
    expect(row).toMatchObject({ usr: 'documind_app', st: '0', lt: '0', it: '30min' });
  });

  test('RLS still isolates tenants under the new preamble', async () => {
    const docB = await insertDoc(B, 'b-only.pdf');
    const seen = await withTenantTransaction(A.orgId, async (c) => (await c.query('SELECT id FROM documents WHERE id = $1', [docB])).rowCount);
    expect(seen).toBe(0);
    const own = await withTenantTransaction(B.orgId, async (c) => (await c.query('SELECT id FROM documents WHERE id = $1', [docB])).rowCount);
    expect(own).toBe(1);
  });

  test('statement_timeout ends a long statement with 57014, mapped to a retryable 503', async () => {
    const err = await withEnv({ DB_API_STATEMENT_TIMEOUT_MS: 200 }, () => withTenantTransaction(A.orgId, (c) => c.query('SELECT pg_sleep(2)')))
      .catch(e => e);
    expect(err.code).toBe('57014');
    const mapped = AppError.fromDatabaseLimit(err);
    expect(mapped).toMatchObject({ statusCode: 503, message: 'The request took too long. Please retry.' });
    expect((await idleConnectionLimits()).st).toBe('0');
  });
});

describe('H3: the pool wait is bounded', () => {
  test('with every connection checked out, an authenticated request gets 503 (not a hang, not a 401)', async () => {
    const saved = pool.options.connectionTimeoutMillis;
    pool.options.connectionTimeoutMillis = 300;
    const held = [];
    try {
      while (pool.totalCount < pool.options.max || pool.idleCount > 0) held.push(await pool.connect());
      const started = Date.now();
      const res = await api(A).get('/api/documents');
      const elapsed = Date.now() - started;
      expect(res.status).toBe(503);
      expect(res.body.message).toBe('The service is busy. Please retry shortly.');
      expect(JSON.stringify(res.body)).not.toMatch(/timeout exceeded|stack/);
      expect(elapsed).toBeLessThan(3000);
    } finally {
      held.forEach(c => c.release());
      pool.options.connectionTimeoutMillis = saved;
    }
    expect((await api(A).get('/api/documents')).status).toBe(200);
  });
});

describe('H4: delete / rename while the worker holds the document lock (option A)', () => {
  test('delete returns the document-specific 409 after the 5 s default lock timeout; nothing changes', async () => {
    const docId = await insertDoc(A, 'busy-delete.pdf');
    const lock = await holdDocumentLockLikeWorker(A, docId);
    let res;
    let elapsed;
    try {
      const started = Date.now();
      res = await api(A).del(`/api/documents/${docId}`);
      elapsed = Date.now() - started;
    } finally {
      await lock.release();
    }
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(DOC_BUSY);
    expect(elapsed).toBeGreaterThanOrEqual(4500);
    expect(elapsed).toBeLessThan(9000);
    const { rows: [doc] } = await pool.query('SELECT deleted_at FROM documents WHERE id = $1', [docId]);
    expect(doc.deleted_at).toBeNull();
    const { rowCount } = await pool.query("SELECT 1 FROM audit_logs WHERE resource_id = $1 AND action = 'DOCUMENT_DELETE'", [docId]);
    expect(rowCount).toBe(0);
    // Once the job is done the same delete works as before.
    expect((await api(A).del(`/api/documents/${docId}`)).status).toBe(200);
  }, 30000);

  test('rename returns the same 409 (short lock timeout); the filename is unchanged; works afterwards', async () => {
    const docId = await insertDoc(A, 'busy-rename.pdf');
    const lock = await holdDocumentLockLikeWorker(A, docId);
    let res;
    try {
      res = await withEnv({ DB_API_LOCK_TIMEOUT_MS: 300 }, () => api(A).patch(`/api/documents/${docId}`).send({ filename: 'renamed.pdf' }));
    } finally {
      await lock.release();
    }
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(DOC_BUSY);
    const { rows: [doc] } = await pool.query('SELECT filename FROM documents WHERE id = $1', [docId]);
    expect(doc.filename).toBe('busy-rename.pdf');
    const ok = await api(A).patch(`/api/documents/${docId}`).send({ filename: 'renamed.pdf' });
    expect(ok.status).toBe(200);
  }, 30000);

  test('reads of the locked document are not blocked', async () => {
    const docId = await insertDoc(A, 'busy-read.pdf');
    const lock = await holdDocumentLockLikeWorker(A, docId);
    try {
      const started = Date.now();
      const res = await api(A).get(`/api/documents/${docId}`);
      expect(res.status).toBe(200);
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await lock.release();
    }
  });
});

describe('error mapping', () => {
  const run = (err) => {
    const res = { headersSent: false, statusCode: 0, body: null };
    res.status = (s) => { res.statusCode = s; return res; };
    res.json = (b) => { res.body = b; return res; };
    createErrorHandler()(err, { requestId: 't' }, res, () => {});
    return res;
  };
  const pgError = (code, message = 'driver detail SELECT secret') => Object.assign(new Error(message), { code });

  test('raw 55P03 → 409, 57014 → 503, pool wait → 503; driver text never reaches the client', () => {
    expect(run(pgError('55P03'))).toMatchObject({ statusCode: 409, body: { status: 'fail', message: 'The resource is busy. Please retry.' } });
    expect(run(pgError('57014'))).toMatchObject({ statusCode: 503, body: { status: 'error', message: 'The request took too long. Please retry.' } });
    expect(run(new Error('timeout exceeded when trying to connect'))).toMatchObject({ statusCode: 503, body: { message: 'The service is busy. Please retry shortly.' } });
    for (const r of [run(pgError('55P03')), run(pgError('57014'))]) {
      expect(JSON.stringify(r.body)).not.toMatch(/driver detail|55P03|57014/);
    }
  });

  test('other errors are unchanged', () => {
    expect(run(pgError('23503'))).toMatchObject({ statusCode: 500, body: { message: 'Something went wrong!' } });
    expect(run(new AppError('Document not found.', 404))).toMatchObject({ statusCode: 404, body: { message: 'Document not found.' } });
    expect(AppError.from(pgError('23505')).statusCode).toBe(409);
    expect(AppError.from(pgError('55P03')).statusCode).toBe(409);
    expect(AppError.fromDatabaseLimit(new AppError('x', 400))).toBeNull();
  });
});
