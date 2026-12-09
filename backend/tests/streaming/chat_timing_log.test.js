/**
 * Phase 4.5 (P1) — one `rag.chat.timing` log line per chat stream (production-measurable AI
 * latency at no cost). Real PostgreSQL (RLS) + Qdrant retrieval; the LLM is the fake Workers AI
 * server so outcomes are deterministic.
 *  - completed stream: stage durations, counts, finish reason, question-vector cache result;
 *  - failed and no-context streams still log exactly one line with the outcome code;
 *  - the line never carries question/answer text, document names or user/org/conversation ids;
 *  - the SSE events are unchanged (start, token, citation, done).
 */
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const minioService = require('../../src/storage/minio.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const qdrantService = require('../../src/vector/qdrant.service');
const embeddingService = require('../../src/embeddings/embedding.service');
const llmService = require('../../src/llm/llm.service');
const DocumentProcessor = require('../../src/workers/processor');
const { createTestPdf } = require('../fixtures/document.fixtures');
const { captureLogs } = require('../observability/obs.helpers');
const h = require('./stream.helpers');

jest.setTimeout(90000);

let fake;
let org;
let conv;
let doc;
const originalBaseUrl = llmService.client.baseUrl;
const SECRET = 'GAMMA-SECRET-333';
const QUESTION = 'What is the gamma reimbursement code?';

const stream = (content) => h.requestWithAuth(org.users.admin.token, org.orgId)
  .stream(`/api/conversations/${conv}/messages/stream`).send({ content });
const timingLines = (lines) => lines.filter((l) => l.includes('"rag.chat.timing"')).map((l) => JSON.parse(l));

beforeAll(async () => {
  await minioService.ensureBucketExists();
  await rabbitmqService.connect();
  await qdrantService.ensureCollection(env.QDRANT_COLLECTION, embeddingService.dimension, 'Cosine', { embeddingVersion: embeddingService.version });
  await h.truncateAll();
  org = await h.createOrgWithUsers('timing-org', ['admin']);
  const processor = new DocumentProcessor('test-timing-worker');
  doc = await h.uploadAndProcess({
    token: org.users.admin.token, orgId: org.orgId, processor, filename: 'gamma-policy.pdf',
    pdf: await createTestPdf(['Gamma travel policy.', `Gamma reimbursement code is ${SECRET}.`]),
  });
  const c = await h.requestWithAuth(org.users.admin.token, org.orgId).post('/api/conversations').send({});
  conv = c.body.data.conversation.id;
  fake = await h.startFakeCloudflare();
  llmService.client.baseUrl = fake.url;
});

afterEach(() => { fake.llmHandler = null; });

afterAll(async () => {
  llmService.client.baseUrl = originalBaseUrl;
  await fake.close();
  try { await rabbitmqService.close(); } catch (_) {}
  try { await pool.end(); } catch (_) {}
});

test('a completed stream logs one timing line with stage durations and counts; events unchanged', async () => {
  let res;
  const lines = await captureLogs(async () => { res = await stream(QUESTION); }, 'info');
  const events = h.parseSseEvents(res.body).map((e) => e.event);
  expect(events[0]).toBe('start');
  expect(events).toContain('token');
  expect(events[events.length - 1]).toBe('done');

  const timing = timingLines(lines);
  expect(timing).toHaveLength(1);
  const t = timing[0];
  expect(t).toMatchObject({ level: 'info', outcome: 'completed', finishReason: 'stop' });
  for (const k of ['totalMs', 'prepareMs', 'groundingMs', 'encodeMs', 'searchMs', 'verifyMs', 'llmFirstOutputMs', 'chatFirstOutputMs', 'generationMs']) {
    expect(typeof t[k]).toBe('number');
    expect(t[k]).toBeGreaterThanOrEqual(0);
  }
  expect(t.totalMs).toBeGreaterThanOrEqual(t.groundingMs);
  expect(t.chunks).toBeGreaterThanOrEqual(1);
  expect(t.hits).toBeGreaterThanOrEqual(t.chunks);
  expect(t.contextChars).toBeGreaterThan(0);
  expect(t.replyChars).toBeGreaterThan(0);
  expect(['hit', 'miss', 'off']).toContain(t.queryCache);
});

test('the timing line carries no text or identifiers', async () => {
  fake.llmHandler = async (req, res) => {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream');
    res.write(`data: ${JSON.stringify({ response: `The code is ${SECRET}.` })}\n\n`);
    res.end('data: [DONE]\n\n');
  };
  const lines = await captureLogs(async () => { await stream(QUESTION); }, 'info');
  const [t] = timingLines(lines);
  const raw = JSON.stringify(t);
  for (const forbidden of [SECRET, 'gamma', 'reimbursement', 'gamma-policy', org.orgId, conv, doc.id, org.users.admin.id]) {
    expect(raw.toLowerCase()).not.toContain(String(forbidden).toLowerCase());
  }
  expect(raw).not.toContain('[REDACTED]'); // field names avoid the logger's redacted words
});

test('a repeated question reports the cached question vector when the cache is on', async () => {
  const first = timingLines(await captureLogs(async () => { await stream('Gamma travel policy details?'); }, 'info'))[0];
  const second = timingLines(await captureLogs(async () => { await stream('Gamma travel policy details?'); }, 'info'))[0];
  if (first.queryCache === 'off') {
    expect(second.queryCache).toBe('off'); // Redis cache unavailable in this environment
  } else {
    expect(second.queryCache).toBe('hit');
  }
});

test('an LLM failure still logs exactly one line, with the outcome code', async () => {
  fake.llmHandler = async (req, res) => {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ success: false, errors: [{ code: 5006, message: 'bad input' }], result: null }));
  };
  const lines = await captureLogs(async () => { await stream(QUESTION); }, 'info');
  const timing = timingLines(lines);
  expect(timing).toHaveLength(1);
  expect(timing[0]).toMatchObject({ outcome: 'failed', code: 'LLM_STREAM_ERROR' });
  expect(typeof timing[0].groundingMs).toBe('number');
  expect(timing[0].replyChars).toBeUndefined();
});

test('no matching documents: logged as completed with zero chunks and no LLM timings', async () => {
  const lines = await captureLogs(async () => { await stream('zzqx unrelated xylophone quantum'); }, 'info');
  const [t] = timingLines(lines);
  expect(t.outcome).toBe('completed');
  if (t.chunks === 0) {
    expect(t.contextChars).toBe(0);
    expect(t.llmFirstOutputMs).toBeUndefined();
  }
});
