/**
 * Audit WRK-02: the worker's maintenance run reports a non-empty dead-letter queue (warning log
 * + depth in the run summary). Real RabbitMQ test queues, PostgreSQL (documind_test).
 */
const env = require('../../src/config/env');
const { pool } = require('../../src/db');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const { createWorkerMaintenance } = require('../../src/workers/maintenance-scheduler');
const { captureLogs } = require('../observability/obs.helpers');
const h = require('../streaming/stream.helpers');

const schedulers = [];
const maintenance = () => { const s = createWorkerMaintenance({ intervalMs: 3600000 }); schedulers.push(s); return s; };
async function purgeTestQueues() {
  for (const q of [env.RABBITMQ_QUEUE, env.RABBITMQ_RETRY_QUEUE, env.RABBITMQ_DLQ]) {
    if (!/test/i.test(q)) throw new Error(`Refusing to purge non-test queue "${q}"`);
    await rabbitmqService.channel.purgeQueue(q);
  }
}
const parsed = (lines) => lines.map(l => JSON.parse(l));

beforeAll(async () => {
  await h.truncateAll();
  await rabbitmqService.connect();
});
beforeEach(purgeTestQueues);
afterEach(async () => { await Promise.all(schedulers.splice(0).map(s => s.stop())); });
afterAll(async () => {
  await purgeTestQueues().catch(() => {});
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

test('an empty DLQ: no warning, depth 0 in the summary', async () => {
  const entries = parsed(await captureLogs(() => maintenance().runNow('manual'), 'info'));
  expect(entries.filter(e => e.event === 'dlq_not_empty')).toEqual([]);
  expect(entries.find(e => e.message === 'worker.maintenance.run').deadLetters).toBe(0);
});

test('a dead-lettered message: one warning with the depth', async () => {
  await rabbitmqService.publishDeadLetter({ event: 'document.process', jobId: 'x', version: 1 }, 'test reason');
  let depth = 0;
  for (let i = 0; i < 50 && depth === 0; i += 1) {
    depth = (await rabbitmqService.getQueueDepths()).dlq;
    if (!depth) await new Promise(r => setTimeout(r, 50));
  }
  expect(depth).toBe(1);
  const entries = parsed(await captureLogs(() => maintenance().runNow('manual'), 'info'));
  const warn = entries.filter(e => e.event === 'dlq_not_empty');
  expect(warn).toHaveLength(1);
  expect(warn[0]).toMatchObject({ level: 'warn', message: 'Dead-letter queue has messages', dlq: 1 });
  expect(entries.find(e => e.message === 'worker.maintenance.run').deadLetters).toBe(1);
});
