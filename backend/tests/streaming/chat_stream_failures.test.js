/**
 * Step 10 — Streaming failure paths, cancellation and concurrency
 *
 * Real PostgreSQL (RLS), embeddings + Qdrant retrieval; the generation model is a per-suite
 * fake Cloudflare Workers AI server (SSE) so chunking, failures, slowness and aborts are
 * deterministic.
 *
 * Covers: split network chunks end-to-end, event order, LLM/Qdrant/embedding/PostgreSQL
 * failures, persistence failure, client disconnect + upstream abort, timeout, max response
 * size, graceful shutdown, heartbeat, concurrent cross-tenant stream isolation, no leakage.
 */

const http = require('http');
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const app = require('../../src/app');
const minioService = require('../../src/storage/minio.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const qdrantService = require('../../src/vector/qdrant.service');
const embeddingService = require('../../src/embeddings/embedding.service');
const llmService = require('../../src/llm/llm.service');
const chunkRepo = require('../../src/repositories/chunk.repository');
const citationRepo = require('../../src/repositories/citation.repository');
const DocumentProcessor = require('../../src/workers/processor');
const { streamRegistry } = require('../../src/sse/sse-session');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('./stream.helpers');
const { isRewrite } = require('../helpers/fake-cloudflare');

jest.setTimeout(90000);

let fake;
let orgA, orgB;
let docA, docB;
let convA, convB;
const originalBaseUrl = llmService.client.baseUrl;
const originalEnv = {
  CHAT_STREAM_TIMEOUT_MS: env.CHAT_STREAM_TIMEOUT_MS,
  MAX_STREAMED_RESPONSE_CHARS: env.MAX_STREAMED_RESPONSE_CHARS,
  SSE_HEARTBEAT_INTERVAL_MS: env.SSE_HEARTBEAT_INTERVAL_MS,
};

const streamA = (content, conv = convA) =>
  h.requestWithAuth(orgA.users.admin.token, orgA.orgId)
    .stream(`/api/conversations/${conv}/messages/stream`).send({ content });

const lastRequest = () => fake.requests[fake.requests.length - 1];
const sseHead = (res) => { res.statusCode = 200; res.setHeader('Content-Type', 'text/event-stream'); };
const answer = async (res, text) => {
  sseHead(res);
  res.write(`data: ${JSON.stringify({ response: text })}\n\n`);
  res.end('data: [DONE]\n\n');
};

beforeAll(async () => {
  await minioService.ensureBucketExists();
  await rabbitmqService.connect();
  await qdrantService.ensureCollection(env.QDRANT_COLLECTION, embeddingService.dimension, 'Cosine', { embeddingVersion: embeddingService.version });
  await h.truncateAll();

  orgA = await h.createOrgWithUsers('fail-org-a', ['admin']);
  orgB = await h.createOrgWithUsers('fail-org-b', ['admin']);
  const processor = new DocumentProcessor('test-stream-fail-worker');

  docA = await h.uploadAndProcess({
    token: orgA.users.admin.token, orgId: orgA.orgId, processor, filename: 'alpha.pdf',
    pdf: await createTestPdf(['Alpha travel policy.', 'Travel reimbursement code is ALPHA-SECRET-111.']),
  });
  docB = await h.uploadAndProcess({
    token: orgB.users.admin.token, orgId: orgB.orgId, processor, filename: 'beta.pdf',
    pdf: await createTestPdf(['Beta travel policy.', 'Travel reimbursement code is BETA-SECRET-222.']),
  });

  const ca = await h.requestWithAuth(orgA.users.admin.token, orgA.orgId).post('/api/conversations').send({});
  const cb = await h.requestWithAuth(orgB.users.admin.token, orgB.orgId).post('/api/conversations').send({});
  convA = ca.body.data.conversation.id;
  convB = cb.body.data.conversation.id;

  fake = await h.startFakeCloudflare();
  llmService.client.baseUrl = fake.url;
});

beforeEach(async () => {
  await h.resetChatRateLimit(orgA.orgId, orgA.users.admin.id);
  await h.resetChatRateLimit(orgB.orgId, orgB.users.admin.id);
});

afterEach(() => {
  jest.restoreAllMocks();
  Object.assign(env, originalEnv);
  fake.llmHandler = null;
  llmService.client.baseUrl = fake.url;
  streamRegistry._reset();
});

afterAll(async () => {
  llmService.client.baseUrl = originalBaseUrl;
  await fake.close();
  try { await rabbitmqService.close(); } catch (_) {}
  try { await pool.end(); } catch (_) {}
});

/** Assert a failed stream: start, token*, exactly one error last, no done, nothing persisted. */
async function expectFailedStream(res, code) {
  expect(res.status).toBe(200);
  const events = h.parseSseEvents(res.body);
  expect(events[0].event).toBe('start');
  const last = events[events.length - 1];
  expect(last).toEqual({ event: 'error', data: { code, message: expect.any(String) } });
  expect(events.filter(e => e.event === 'error')).toHaveLength(1);
  expect(events.some(e => e.event === 'done')).toBe(false);
  expect(events.slice(1, -1).every(e => e.event === 'token')).toBe(true);
  expect(await h.assistantMessagesFor(events[0].data.userMessageId)).toHaveLength(0);
  return events;
}

// ─────────────────────────────────────────────────────────────────────────────
describe('1. Split network chunks end-to-end and event order', () => {
  it('reassembles split/merged SSE events into tokens and persists the exact streamed text', async () => {
    fake.llmHandler = async (req, res) => {
      sseHead(res);
      const parts = ['data: {"response":"Reimbursement ', 'code"}\n\ndata: {"response":" is"}\n\n',
        'data: not json\n\ndata: {"response":" ALPHA-SECRET-111."}\n\ndata: [DO', 'NE]\n\n'];
      for (const p of parts) { res.write(p); await h.sleep(15); }
      res.end();
    };
    const res = await streamA('What is the travel reimbursement code?');
    const events = h.parseSseEvents(res.body);
    const names = events.map(e => e.event);

    // START TOKEN* CITATION* DONE — exactly one done, last, nothing after
    expect(names[0]).toBe('start');
    expect(names[names.length - 1]).toBe('done');
    expect(names.filter(n => n === 'done')).toHaveLength(1);
    const firstCitation = names.indexOf('citation');
    expect(firstCitation).toBeGreaterThan(0);
    expect(names.slice(1, firstCitation).every(n => n === 'token')).toBe(true);
    expect(names.slice(firstCitation, -1).every(n => n === 'citation')).toBe(true);

    const text = events.filter(e => e.event === 'token').map(e => e.data.text).join('');
    expect(text).toBe('Reimbursement code is ALPHA-SECRET-111.');

    const done = events[events.length - 1].data;
    const [assistant] = await h.assistantMessagesFor(events[0].data.userMessageId);
    expect(assistant.id).toBe(done.messageId);
    expect(assistant.content).toBe(text);
    const { rows: cits } = await pool.query('SELECT * FROM citations WHERE message_id = $1', [assistant.id]);
    expect(cits.length).toBe(events.filter(e => e.event === 'citation').length);
    expect(cits.every(c => c.document_id === docA.id)).toBe(true);
  });

  it('a cited chunk deleted during generation (document reprocessed) is skipped; the answer is still saved', async () => {
    // Retrieval verified the chunk, then it disappeared before persistence (reprocess replaces
    // chunks): simulated by handing generation chunk ids that do not exist in document_chunks.
    const original = chunkRepo.findChunksWithDocumentByIds.bind(chunkRepo);
    jest.spyOn(chunkRepo, 'findChunksWithDocumentByIds').mockImplementation(async (...args) =>
      (await original(...args)).map(row => ({ ...row, chunk_id: require('crypto').randomUUID() })));
    fake.llmHandler = async (req, res) => answer(res, 'Reimbursement code is ALPHA-SECRET-111.');

    const res = await streamA('What is the travel reimbursement code?');
    const events = h.parseSseEvents(res.body);
    expect(events[events.length - 1].event).toBe('done');
    expect(events.some(e => e.event === 'error')).toBe(false);
    expect(events.some(e => e.event === 'citation')).toBe(false);

    const [assistant] = await h.assistantMessagesFor(events[0].data.userMessageId);
    expect(assistant.content).toBe('Reimbursement code is ALPHA-SECRET-111.');
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM citations WHERE message_id = $1', [assistant.id]);
    expect(rows[0].n).toBe(0);
  });

  it('sends heartbeat comments during slow generation', async () => {
    env.SSE_HEARTBEAT_INTERVAL_MS = 30;
    fake.llmHandler = async (req, res) => { await h.sleep(200); await answer(res, 'ok'); };
    const res = await streamA('What is the travel reimbursement code?');
    expect(res.body).toContain(': heartbeat\n\n');
    expect(h.parseSseEvents(res.body).pop().event).toBe('done');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('2. Upstream failures produce one safe error event and persist nothing', () => {
  const SECRET_DETAIL = 'internal-test-detail';

  it('provider HTTP error → LLM_STREAM_ERROR (raw error not forwarded)', async () => {
    fake.llmHandler = async (req, res) => {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: false, errors: [{ code: 1000, message: SECRET_DETAIL }] }));
    };
    const res = await streamA('What is the travel reimbursement code?');
    await expectFailedStream(res, 'LLM_STREAM_ERROR');
    expect(res.body).not.toContain(SECRET_DETAIL);
  });

  it('provider error mid-stream → START, TOKEN*, ERROR (no DONE)', async () => {
    fake.llmHandler = async (req, res) => {
      sseHead(res);
      res.write('data: {"response":"Partial"}\n\n');
      await h.sleep(20);
      res.end(`data: {"error":"${SECRET_DETAIL}"}\n\n`);
    };
    const res = await streamA('What is the travel reimbursement code?');
    const events = await expectFailedStream(res, 'LLM_STREAM_ERROR');
    expect(events.some(e => e.event === 'token')).toBe(true);
    expect(res.body).not.toContain(SECRET_DETAIL);
  });

  it('provider unreachable → LLM_STREAM_ERROR without internal URL', async () => {
    llmService.client.baseUrl = 'http://127.0.0.1:1';
    const res = await streamA('What is the travel reimbursement code?');
    await expectFailedStream(res, 'LLM_STREAM_ERROR');
    expect(res.body).not.toContain('127.0.0.1');
  });

  it('Qdrant failure → RETRIEVAL_ERROR', async () => {
    jest.spyOn(qdrantService, 'searchPoints').mockRejectedValue(new Error(`qdrant ${env.QDRANT_URL} ${SECRET_DETAIL}`));
    const res = await streamA('What is the travel reimbursement code?');
    await expectFailedStream(res, 'RETRIEVAL_ERROR');
    expect(res.body).not.toContain(SECRET_DETAIL);
    expect(res.body).not.toContain(env.QDRANT_URL);
  });

  it('Embedding failure → RETRIEVAL_ERROR', async () => {
    jest.spyOn(embeddingService, 'embedText').mockRejectedValue(new Error(SECRET_DETAIL));
    const res = await streamA('What is the travel reimbursement code?');
    await expectFailedStream(res, 'RETRIEVAL_ERROR');
    expect(res.body).not.toContain(SECRET_DETAIL);
  });

  it('PostgreSQL failure during RLS verification → RETRIEVAL_ERROR', async () => {
    jest.spyOn(chunkRepo, 'findChunksWithDocumentByIds').mockRejectedValue(new Error(`relation error ${SECRET_DETAIL}`));
    const res = await streamA('What is the travel reimbursement code?');
    await expectFailedStream(res, 'RETRIEVAL_ERROR');
    expect(res.body).not.toContain(SECRET_DETAIL);
  });

  it('PostgreSQL failure while persisting citations → PERSISTENCE_ERROR, assistant message rolled back', async () => {
    fake.llmHandler = async (req, res) => answer(res, 'The code is ALPHA-SECRET-111.');
    jest.spyOn(citationRepo, 'createCitations').mockRejectedValue(new Error(`insert failed ${SECRET_DETAIL}`));
    const res = await streamA('What is the travel reimbursement code?');
    const events = await expectFailedStream(res, 'PERSISTENCE_ERROR');
    expect(events.some(e => e.event === 'citation')).toBe(false);
    expect(res.body).not.toContain(SECRET_DETAIL);
    await h.waitFor(async () => (await h.auditActions(convA)).some(a => a.action === 'CHAT_STREAM_FAILED'
      && a.metadata.userMessageId === events[0].data.userMessageId));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('3. Cancellation, timeout, size limit and shutdown', () => {
  it('client disconnect aborts the upstream LLM request and persists nothing', async () => {
    const server = app.listen(0);
    const port = server.address().port;
    fake.llmHandler = async (req, res) => h.writeSseTokens(res, { delayMs: 25, text: 'y' });
    const requestsBefore = fake.requests.length;

    try {
      const userMessageId = await new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        const req = http.request({
          host: '127.0.0.1', port, method: 'POST',
          path: `/api/conversations/${convA}/messages/stream`,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${orgA.users.admin.token}`,
            'X-Organization-Id': orgA.orgId,
          },
        }, (res) => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            raw += chunk;
            if (!settled && raw.includes('event: token')) {
              settled = true;
              clearTimeout(timer);
              const start = h.parseSseEvents(raw.slice(0, raw.indexOf('\n\n') + 2))[0];
              req.destroy(); // client goes away mid-generation
              resolve(start.data.userMessageId);
            }
          });
        });
        req.on('error', () => {});
        req.end(JSON.stringify({ content: 'What is the travel reimbursement code?' }));
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          req.destroy();
          reject(new Error('no token received'));
        }, 20000);
      });

      // This conversation has history, so a follow-up rewriting call comes first
      const record = fake.requests.slice(requestsBefore).find(r => !isRewrite(r.body));
      expect(await h.waitFor(() => record.aborted, 5000)).toBe(true);
      expect(await h.waitFor(() => streamRegistry.activeCount() === 0, 5000)).toBe(true);
      expect(await h.waitFor(async () => (await h.auditActions(convA))
        .some(a => a.action === 'CHAT_STREAM_CANCELLED' && a.metadata.userMessageId === userMessageId))).toBe(true);
      expect(await h.assistantMessagesFor(userMessageId)).toHaveLength(0);
    } finally {
      server.closeAllConnections();
      await new Promise(r => server.close(r));
    }
  });

  it('timeout aborts the upstream LLM request, sends STREAM_TIMEOUT and persists nothing', async () => {
    env.CHAT_STREAM_TIMEOUT_MS = 400;
    fake.llmHandler = async (req, res) => h.writeSseTokens(res, { delayMs: 50 });
    const res = await streamA('What is the travel reimbursement code?');
    const events = await expectFailedStream(res, 'STREAM_TIMEOUT');
    expect(await h.waitFor(() => lastRequest().aborted, 3000)).toBe(true);
    expect(await h.waitFor(async () => (await h.auditActions(convA)).some(a => a.action === 'CHAT_STREAM_FAILED'
      && a.metadata.code === 'STREAM_TIMEOUT' && a.metadata.userMessageId === events[0].data.userMessageId))).toBe(true);
  });

  it('timeout also bounds a hung retrieval stage', async () => {
    env.CHAT_STREAM_TIMEOUT_MS = 300;
    jest.spyOn(embeddingService, 'embedText').mockImplementation(() => new Promise(() => {}));
    const res = await streamA('What is the travel reimbursement code?');
    await expectFailedStream(res, 'STREAM_TIMEOUT');
  });

  it('exceeding MAX_STREAMED_RESPONSE_CHARS stops generation without persisting a truncated answer', async () => {
    env.MAX_STREAMED_RESPONSE_CHARS = 20;
    fake.llmHandler = async (req, res) => h.writeSseTokens(res, { delayMs: 10, text: 'abcd' });
    const res = await streamA('What is the travel reimbursement code?');
    const events = await expectFailedStream(res, 'RESPONSE_TOO_LARGE');
    const streamed = events.filter(e => e.event === 'token').map(e => e.data.text).join('');
    expect(streamed.length).toBeLessThanOrEqual(20);
    expect(await h.waitFor(() => lastRequest().aborted, 3000)).toBe(true);
  });

  it('graceful shutdown aborts active streams and rejects new ones with 503', async () => {
    fake.llmHandler = async (req, res) => h.writeSseTokens(res, { delayMs: 25 });
    const pending = streamA('What is the travel reimbursement code?');
    const inflight = new Promise(r => pending.then(r));
    await h.waitFor(() => streamRegistry.activeCount() === 1 && fake.requests.length > 0 && !lastRequest().aborted, 20000);
    await h.sleep(100);
    streamRegistry.beginShutdown();
    const res = await inflight;
    await expectFailedStream(res, 'SERVER_SHUTTING_DOWN');
    expect(await h.waitFor(() => lastRequest().aborted, 3000)).toBe(true);

    const rejected = await h.requestWithAuth(orgA.users.admin.token, orgA.orgId)
      .post(`/api/conversations/${convA}/messages/stream`).send({ content: 'new stream' });
    expect(rejected.status).toBe(503);
    expect(rejected.headers['content-type']).toContain('application/json');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('4. Concurrent streams stay isolated per request and per tenant', () => {
  it('interleaved Org A and Org B streams never cross tokens, citations or context', async () => {
    const searchSpy = jest.spyOn(qdrantService, 'searchPoints');
    // Fake model echoes whichever tenant secret is present in ITS prompt, char by char
    fake.llmHandler = async (req, res, body) => {
      const prompt = body.messages.map(m => m.content).join('\n');
      const secret = (prompt.match(/(ALPHA|BETA)-SECRET-\d+/) || ['NONE'])[0];
      sseHead(res);
      for (const ch of secret) {
        res.write(`data: ${JSON.stringify({ response: ch })}\n\n`);
        await h.sleep(15);
      }
      res.end('data: [DONE]\n\n');
    };

    const [resA, resB, resA2] = await Promise.all([
      streamA('What is the travel reimbursement code?'),
      h.requestWithAuth(orgB.users.admin.token, orgB.orgId)
        .stream(`/api/conversations/${convB}/messages/stream`)
        .send({ content: 'What is the travel reimbursement code?', organizationId: orgA.orgId }),
      streamA('Tell me the travel reimbursement code.'),
    ]);

    for (const r of [resA, resB, resA2]) {
      expect(h.parseSseEvents(r.body).pop()).toMatchObject({ event: 'done', data: { finishReason: 'stop' } });
    }
    const textOf = (r) => h.parseSseEvents(r.body).filter(e => e.event === 'token').map(e => e.data.text).join('');
    expect(textOf(resA)).toBe('ALPHA-SECRET-111');
    expect(textOf(resA2)).toBe('ALPHA-SECRET-111');
    expect(textOf(resB)).toBe('BETA-SECRET-222');
    expect(resB.body).not.toContain('ALPHA');
    expect(resA.body).not.toContain('BETA');

    const citationsOf = (r) => h.parseSseEvents(r.body).filter(e => e.event === 'citation').map(e => e.data.documentId);
    expect(citationsOf(resA).every(id => id === docA.id)).toBe(true);
    expect(citationsOf(resB).every(id => id === docB.id)).toBe(true);
    expect(citationsOf(resB).length).toBeGreaterThan(0);

    // Qdrant tenant filter used the authenticated tenant, not the spoofed body organizationId
    const orgFilters = searchSpy.mock.calls.map(c => c[1].organizationId).sort();
    expect(orgFilters).toEqual([orgA.orgId, orgA.orgId, orgB.orgId].sort());

  });
});
