/**
 * Audit RAG-07: Workers AI cost controls.
 *  - concurrent chat streams per user are capped (429 TOO_MANY_STREAMS);
 *  - optional daily question budget per organization (429 AI_DAILY_LIMIT), refunded for
 *    refused requests;
 *  - the provider's "daily allocation exhausted" error has its own code (AI_QUOTA_EXHAUSTED).
 * Real PostgreSQL (documind_test), Qdrant, MinIO, Redis DB 15; fake Workers AI server.
 */
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const minioService = require('../../src/storage/minio.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const qdrantService = require('../../src/vector/qdrant.service');
const embeddingService = require('../../src/embeddings/embedding.service');
const llmService = require('../../src/llm/llm.service');
const DocumentProcessor = require('../../src/workers/processor');
const usageGuard = require('../../src/ai/usage-guard');
const { getRedisClient } = require('../../src/middleware/rate-limiter');
const { streamRegistry } = require('../../src/sse/sse-session');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('./stream.helpers');

jest.setTimeout(90000);

let fake;
let org;
let conv;
const originalBaseUrl = llmService.client.baseUrl;
const originalEnv = {
  CHAT_MAX_CONCURRENT_STREAMS: env.CHAT_MAX_CONCURRENT_STREAMS,
  AI_DAILY_ORG_QUESTION_LIMIT: env.AI_DAILY_ORG_QUESTION_LIMIT,
};
const QUOTA_BODY = { success: false, errors: [{ code: 3036, message: 'daily free allocation exceeded' }], messages: [], result: null };

const as = () => h.requestWithAuth(org.users.admin.token, org.orgId);
const stream = (content) => as().post(`/api/conversations/${conv}/messages/stream`).buffer(true).parse(h.sseParser).send({ content });
const budgetUsed = async () => Number(await getRedisClient().get(usageGuard.budgetKey(org.orgId))) || 0;

beforeAll(async () => {
  await minioService.ensureBucketExists();
  await rabbitmqService.connect();
  await qdrantService.ensureCollection(env.QDRANT_COLLECTION, embeddingService.dimension, 'Cosine', { embeddingVersion: embeddingService.version });
  await h.truncateAll();
  org = await h.createOrgWithUsers('ai-guard', ['admin']);
  await h.uploadAndProcess({
    token: org.users.admin.token, orgId: org.orgId, processor: new DocumentProcessor('test-ai-guard'), filename: 'g.pdf',
    pdf: await createTestPdf(['Guard policy.', 'The guard code is GUARD-777.']),
  });
  conv = (await as().post('/api/conversations').send({})).body.data.conversation.id;
  fake = await h.startFakeCloudflare();
  llmService.client.baseUrl = fake.url;
});

beforeEach(async () => {
  const redis = getRedisClient();
  if (!redis.isOpen) await redis.connect();
  const keys = [...await redis.keys('ratelimit:*'), ...await redis.keys('ai-budget:*')];
  if (keys.length) await redis.del(keys);
});

afterEach(() => {
  jest.restoreAllMocks();
  Object.assign(env, originalEnv);
  fake.llmHandler = null;
  streamRegistry._reset();
});

afterAll(async () => {
  llmService.client.baseUrl = originalBaseUrl;
  await fake.close();
  try { await rabbitmqService.close(); } catch (_) {}
  try { await pool.end(); } catch (_) {}
});

test('a user over the concurrent stream cap gets 429 TOO_MANY_STREAMS; the slot is freed afterwards', async () => {
  env.CHAT_MAX_CONCURRENT_STREAMS = 1;
  let release;
  const held = new Promise(r => { release = r; });
  fake.llmHandler = async (req, res) => { await held; res.statusCode = 200; res.setHeader('Content-Type', 'text/event-stream'); res.end('data: {"response":"ok"}\n\ndata: [DONE]\n\n'); };

  const first = stream('What is the guard code?');
  const firstDone = first.then(r => r);
  await h.waitFor(() => fake.requests.some(r => r.body && r.body.stream));
  const second = await as().post(`/api/conversations/${conv}/messages/stream`).send({ content: 'Again?' });
  expect(second.status).toBe(429);
  expect(second.body.code).toBe('TOO_MANY_STREAMS');

  release();
  expect((await firstDone).status).toBe(200);
  expect(usageGuard._openStreams.size).toBe(0);
  fake.llmHandler = null;
  expect((await stream('Third?')).status).toBe(200);
  expect(usageGuard._openStreams.size).toBe(0);
});

test('the daily organization budget stops questions with 429 AI_DAILY_LIMIT on every AI route', async () => {
  env.AI_DAILY_ORG_QUESTION_LIMIT = 2;
  expect((await stream('Q1 guard code?')).status).toBe(200);
  expect((await as().post('/api/rag/query').send({ question: 'Q2 guard code?' })).status).toBe(200);
  expect(await budgetUsed()).toBe(2);

  const streamed = await as().post(`/api/conversations/${conv}/messages/stream`).send({ content: 'Q3?' });
  expect(streamed.status).toBe(429);
  expect(streamed.body.code).toBe('AI_DAILY_LIMIT');
  const rag = await as().post('/api/rag/query').send({ question: 'Q3?' });
  expect(rag.status).toBe(429);
  expect(rag.body.code).toBe('AI_DAILY_LIMIT');
  const sync = await as().post(`/api/conversations/${conv}/messages`).send({ content: 'Q3?' });
  expect(sync.status).toBe(429);
  expect(sync.body.code).toBe('AI_DAILY_LIMIT');
  expect(await budgetUsed()).toBe(2); // refused questions do not count
});

test('requests refused before AI work and idempotent replays give the unit back', async () => {
  env.AI_DAILY_ORG_QUESTION_LIMIT = 5;
  const bad = await as().post('/api/conversations/00000000-0000-4000-8000-000000000000/messages/stream').send({ content: 'x' });
  expect(bad.status).toBe(404);
  expect(await budgetUsed()).toBe(0);

  const key = 'ai-guard-replay-1';
  const first = await as().post(`/api/conversations/${conv}/messages`).set('Idempotency-Key', key).send({ content: 'Guard code?' });
  expect(first.status).toBe(201);
  const replay = await as().post(`/api/conversations/${conv}/messages`).set('Idempotency-Key', key).send({ content: 'Guard code?' });
  expect(replay.status).toBe(200);
  expect(await budgetUsed()).toBe(1);
});

test('budget 0 (default) never counts', async () => {
  env.AI_DAILY_ORG_QUESTION_LIMIT = 0;
  expect((await as().post('/api/rag/query').send({ question: 'Guard code?' })).status).toBe(200);
  expect(await budgetUsed()).toBe(0);
});

test('the provider daily-allocation error is AI_QUOTA_EXHAUSTED (sync 503, RAG 503, stream error event)', async () => {
  fake.llmHandler = async (req, res) => { res.statusCode = 429; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(QUOTA_BODY)); };

  const rag = await as().post('/api/rag/query').send({ question: 'Guard code?' });
  expect(rag.status).toBe(503);
  expect(rag.body.code).toBe('AI_QUOTA_EXHAUSTED');
  expect(rag.body.message).toBe(usageGuard.QUOTA_MESSAGE);

  const sync = await as().post(`/api/conversations/${conv}/messages`).send({ content: 'Guard code?' });
  expect(sync.status).toBe(503);
  expect(sync.body.code).toBe('AI_QUOTA_EXHAUSTED');

  const res = await stream('Guard code?');
  const events = h.parseSseEvents(res.body);
  const last = events[events.length - 1];
  expect(last.event).toBe('error');
  expect(last.data).toEqual({ code: 'AI_QUOTA_EXHAUSTED', message: usageGuard.QUOTA_MESSAGE });
  expect(JSON.stringify(events)).not.toContain('3036');
});
