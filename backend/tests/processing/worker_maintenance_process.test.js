/**
 * Phase 4.4 — the real worker process (src/worker.js) against the test stack, plus the image
 * health check.
 *  - R1: at startup the worker relays an old pending outbox event at once (the shared interval is
 *    1 h here, so only the startup trigger can do it);
 *  - R1: after its RabbitMQ connection is dropped, the worker reconnects and runs maintenance
 *    again (a second old event is relayed without waiting for the interval);
 *  - SIGTERM still shuts the worker down cleanly with maintenance in place;
 *  - R3: the worker image's Docker HEALTHCHECK probes /health/live (no database); the API's is
 *    unchanged (/health/ready).
 * The broker connection is closed through the local RabbitMQ management API (test broker on
 * 127.0.0.1 only); the suite skips that part when the management API is unreachable.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { once } = require('events');
const env = require('../../src/config/env');
const { pool } = require('../../src/db');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const h = require('../streaming/stream.helpers');

const BACKEND_DIR = path.join(__dirname, '../..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let A;
let child;
let childOutput = '';

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${label}. Worker output:\n${childOutput.slice(-3000)}`);
}

async function insertQueuedJobWithOldEvent() {
  const { rows: [doc] } = await pool.query(
    `INSERT INTO documents (organization_id, uploaded_by, filename, original_name, mime_type, file_size, storage_key, status)
     VALUES ($1, $2, 'f.pdf', 'f.pdf', 'application/pdf', 10, 'k', 'uploaded') RETURNING *`,
    [A.orgId, A.users.admin.id]);
  const { rows: [job] } = await pool.query(
    `INSERT INTO document_processing_jobs (organization_id, document_id, stage, status, attempts, max_attempts)
     VALUES ($1, $2, 'embedding', 'queued', 0, 3) RETURNING *`, [A.orgId, doc.id]);
  const payload = { event: 'document.process', jobId: job.id, documentId: doc.id, organizationId: A.orgId, version: 1 };
  const { rows: [event] } = await pool.query(
    `INSERT INTO outbox_events (organization_id, aggregate_type, aggregate_id, event_type, payload, status, created_at)
     VALUES ($1, 'document', $2, 'document.process', $3, 'pending', now() - interval '2 minutes') RETURNING *`,
    [A.orgId, doc.id, JSON.stringify(payload)]);
  return event;
}
const eventStatus = async (id) => (await pool.query('SELECT status FROM outbox_events WHERE id = $1', [id])).rows[0].status;
const maintenanceRuns = () => childOutput.split('\n').filter((l) => l.includes('worker.maintenance.run'))
  .map((l) => { try { return JSON.parse(l).reason; } catch (_) { return null; } }).filter(Boolean);

/** Local RabbitMQ management API (test broker only). */
function managementApi() {
  const u = new URL(env.RABBITMQ_URL);
  if (!['127.0.0.1', 'localhost'].includes(u.hostname)) return null;
  const auth = `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`;
  const base = `http://${u.hostname}:15672/api`;
  return async (method, p) => {
    const res = await fetch(base + p, { method, headers: { authorization: auth } });
    if (!res.ok && res.status !== 204) throw new Error(`management API ${method} ${p} -> ${res.status}`);
    return res.status === 204 ? null : res.json().catch(() => null);
  };
}

async function purgeTestQueues() {
  for (const q of [env.RABBITMQ_QUEUE, env.RABBITMQ_RETRY_QUEUE, env.RABBITMQ_DLQ]) {
    if (!/test/i.test(q)) throw new Error(`Refusing to purge non-test queue "${q}"`);
    await rabbitmqService.channel.purgeQueue(q);
  }
}

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('maint-proc', ['admin']);
  await rabbitmqService.connect();
  await purgeTestQueues();
});

afterAll(async () => {
  if (child && child.exitCode === null) child.kill('SIGKILL');
  await purgeTestQueues().catch(() => {});
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

describe('real worker process', () => {
  test('relays at startup and after a RabbitMQ reconnect; the 1 h interval never fires; SIGTERM exits cleanly', async () => {
    const mgmt = managementApi();
    let mgmtUp = false;
    if (mgmt) mgmtUp = await mgmt('GET', '/overview').then(() => true, () => false);

    const first = await insertQueuedJobWithOldEvent();
    // Connections that existed before the worker started (this test's own) are never touched.
    await sleep(mgmtUp ? 6000 : 0); // management statistics refresh every ~5 s
    const before = new Set(mgmtUp ? (await mgmt('GET', '/connections')).map((c) => c.name) : []);
    child = spawn(process.execPath, [path.join(BACKEND_DIR, 'src/worker.js')], {
      cwd: BACKEND_DIR,
      env: { ...process.env, WORKER_METRICS_PORT: '0', WORKER_MAINTENANCE_INTERVAL_MS: '3600000', LOG_LEVEL: 'info', LOG_FORMAT: 'json' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => { childOutput += d; });
    child.stderr.on('data', (d) => { childOutput += d; });

    // R1 — startup run
    await waitFor(async () => (await eventStatus(first.id)) === 'published', 60000, 'startup relay');
    await waitFor(async () => maintenanceRuns().includes('startup'), 10000, 'startup maintenance log');

    if (mgmtUp) {
      // R1 — reconnect run: drop the worker's broker connection (not this test's own)
      const second = await insertQueuedJobWithOldEvent();
      let workerConns = [];
      await waitFor(async () => {
        workerConns = (await mgmt('GET', '/connections')).filter((c) => !before.has(c.name));
        return workerConns.length > 0;
      }, 30000, 'the worker connection to appear in the management API');
      for (const c of workerConns) await mgmt('DELETE', `/connections/${encodeURIComponent(c.name)}`);
      await waitFor(async () => (await eventStatus(second.id)) === 'published', 60000, 'reconnect relay');
      await waitFor(async () => maintenanceRuns().includes('reconnect'), 10000, 'reconnect maintenance log');
      expect(childOutput).toContain('RabbitMQ connection lost; worker will reconnect');
    } else {
      console.warn('RabbitMQ management API unavailable: reconnect part skipped');
    }

    expect(maintenanceRuns()).not.toContain('interval');

    child.kill('SIGTERM');
    const [code] = await once(child, 'exit');
    if (process.platform !== 'win32') {
      // Windows has no POSIX signals: kill() terminates the process without running handlers.
      // (Graceful shutdown with maintenance is verified there with `docker stop` on the image.)
      expect(code).toBe(0);
      expect(childOutput).toContain('Worker stopped cleanly');
    }
    }, 240000); // spawns a real worker and waits on RabbitMQ management statistics (~5 s refresh)
});

describe('R3 — image health checks', () => {
  const dockerfile = fs.readFileSync(path.join(BACKEND_DIR, 'Dockerfile'), 'utf8');
  const stage = (name) => {
    const m = new RegExp(`FROM runtime AS ${name}[\\s\\S]*?(?=\\nFROM |$)`).exec(dockerfile);
    return m ? m[0] : '';
  };

  const healthcheck = (name) => stage(name).split('\n').filter((l) => !l.trim().startsWith('#'))
    .join('\n').match(/HEALTHCHECK[^\n]*\\\n[^\n]*/)[0];

  test('worker: liveness only (/health/live), every 30 s — no database probe', () => {
    const worker = healthcheck('worker');
    expect(worker).toMatch(/HEALTHCHECK --interval=30s /);
    expect(worker).toMatch(/\/health\/live"/);
    expect(worker).not.toMatch(/\/health\/ready/);
  });

  test('api: unchanged readiness probe (/health/ready, 15 s)', () => {
    const api = healthcheck('api');
    expect(api).toMatch(/HEALTHCHECK --interval=15s /);
    expect(api).toMatch(/\/health\/ready"/);
  });
});
