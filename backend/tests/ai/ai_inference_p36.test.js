/**
 * Performance Phase 3, Step 3.6 — AI inference and SSE.
 *  - Workers AI calls share one keep-alive pool (connection reused after an idle gap even when the
 *    server sends no Keep-Alive hint, like api.cloudflare.com).
 *  - Non-streaming generation has one overall deadline across retries.
 *  - First-token and pre-stream stage metrics are recorded with bounded labels only, and the SSE
 *    event sequence is unchanged.
 * Fake servers only; the chat test runs against documind_test, local MinIO/Qdrant/RabbitMQ.
 */
const http = require('http');
const env = require('../../src/config/env');
const { CloudflareAIClient } = require('../../src/ai/cloudflare-client');
const { CloudflareLLMProvider } = require('../../src/ai/providers/cloudflare-llm.provider');
const { CloudflareEmbeddingProvider } = require('../../src/ai/providers/cloudflare-embedding.provider');
const { register } = require('../../src/observability/metrics');
const { pool } = require('../../src/db');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const DocumentProcessor = require('../../src/workers/processor');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

jest.setTimeout(120000);
const ACCOUNT = '0123456789abcdef0123456789abcdef';

/** Local server: Connection: keep-alive with NO timeout hint (keepAliveTimeout 0). */
async function plainServer(handler) {
  const state = { connections: 0, requests: 0 };
  const server = http.createServer((req, res) => { state.requests++; handler(req, res); });
  server.keepAliveTimeout = 0;
  server.on('connection', () => { state.connections++; });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}/client/v4`;
  const close = () => new Promise(r => { server.closeAllConnections(); server.close(r); });
  return { state, baseUrl, close };
}

const okEmbedding = (req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    const texts = [].concat(JSON.parse(raw).text);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, result: { shape: [texts.length, 768], data: texts.map(() => Array(768).fill(0.01)) } }));
  });
};

describe('3.6 keep-alive pool for Workers AI', () => {
  test('embedding and LLM clients share one pool; it is passed to fetch', () => {
    const a = new CloudflareAIClient({ accountId: ACCOUNT, apiToken: 't' });
    const b = new CloudflareAIClient({ accountId: ACCOUNT, apiToken: 't' });
    expect(a.dispatcher).toBeDefined();
    expect(a.dispatcher).toBe(b.dispatcher);
    expect(Object.keys(a)).not.toContain('apiToken'); // token still not enumerable
  });

  test('a call after a 5 s idle gap reuses the connection although the server sends no Keep-Alive hint', async () => {
    const srv = await plainServer(okEmbedding);
    try {
      const provider = new CloudflareEmbeddingProvider({ clientConfig: { baseUrl: srv.baseUrl, accountId: ACCOUNT, apiToken: 't' } });
      await provider.embedTexts(['first']);
      await h.sleep(5000); // fetch's default pool drops idle sockets after ~4 s
      await provider.embedTexts(['second']);
      expect(srv.state.requests).toBe(2);
      expect(srv.state.connections).toBe(1);
    } finally { await srv.close(); }
  });
});

describe('3.6 overall deadline for non-streaming generation', () => {
  const saved = env.CLOUDFLARE_LLM_SYNC_DEADLINE_MS;
  afterEach(() => { env.CLOUDFLARE_LLM_SYNC_DEADLINE_MS = saved; });

  test('default is 90 s', () => { expect(saved).toBe(90000); });

  test('a provider that keeps failing with retryable errors is cut off at the deadline, not after all retries', async () => {
    const srv = await plainServer((req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, errors: [{ code: 3040, message: 'busy' }] }));
    });
    try {
      env.CLOUDFLARE_LLM_SYNC_DEADLINE_MS = 700;
      // Fixed jitter: with random delays the five retries sometimes all finished before the deadline
      jest.spyOn(Math, 'random').mockReturnValue(0.9);
      const llm = new CloudflareLLMProvider({ clientConfig: {
        baseUrl: srv.baseUrl, accountId: ACCOUNT, apiToken: 't', maxRetries: 5, retryBaseDelayMs: 400, retryMaxDelayMs: 400, timeoutMs: 60000,
      } });
      const t0 = Date.now();
      await expect(llm.generateAnswer({ userQuestion: 'q', contextText: 'c' })).rejects.toThrow(/abort/i);
      const ms = Date.now() - t0;
      expect(ms).toBeLessThan(1500); // 5 retries × 360 ms backoff would otherwise run longer
    } finally { jest.restoreAllMocks(); await srv.close(); }
  });

  test('a hung provider is cut off at the deadline (per-attempt timeout is 60 s)', async () => {
    const srv = await plainServer(() => { /* never answers */ });
    try {
      env.CLOUDFLARE_LLM_SYNC_DEADLINE_MS = 500;
      const llm = new CloudflareLLMProvider({ clientConfig: { baseUrl: srv.baseUrl, accountId: ACCOUNT, apiToken: 't', timeoutMs: 60000 } });
      const t0 = Date.now();
      await expect(llm.generateAnswer({ userQuestion: 'q', contextText: 'c' })).rejects.toThrow();
      expect(Date.now() - t0).toBeLessThan(1500);
    } finally { await srv.close(); }
  });

  test('0 disables the overall deadline (no signal passed)', async () => {
    env.CLOUDFLARE_LLM_SYNC_DEADLINE_MS = 0;
    const llm = new CloudflareLLMProvider({ clientConfig: { accountId: ACCOUNT, apiToken: 't' } });
    const spy = jest.spyOn(llm.client, 'run').mockResolvedValue({ response: 'ok' });
    await expect(llm.generateAnswer({ userQuestion: 'q', contextText: 'c' })).resolves.toBe('ok');
    expect(spy.mock.calls[0][2].signal).toBeUndefined();
  });
});

describe('3.6 first-token metrics on the chat stream', () => {
  let org;
  let conv;
  beforeAll(async () => {
    await h.truncateAll();
    org = await h.createOrgWithUsers('p36-org', ['admin']);
    await h.uploadAndProcess({
      token: org.users.admin.token, orgId: org.orgId, filename: 'p36.pdf', processor: new DocumentProcessor('p36-worker'),
      pdf: await createTestPdf(['Annual Leave: employees receive exactly 28 days of paid annual leave per year.']),
    });
    conv = (await h.requestWithAuth(org.users.admin.token, org.orgId).post('/api/conversations').send({ title: 'p36' })).body.data.conversation.id;
  });
  afterAll(async () => {
    await h.truncateAll();
    try { await rabbitmqService.close(); } catch (_) { /* ignore */ }
    try { await pool.end(); } catch (_) { /* ignore */ }
  });

  const countOf = async (name, labels = {}) => {
    const metric = (await register.getMetricsAsJSON()).find(m => m.name === name);
    const v = metric && metric.values.find(x => x.metricName === `${name}_count`
      && Object.entries(labels).every(([k, val]) => x.labels[k] === val));
    return v ? v.value : 0;
  };

  test('a streamed answer records TTFT, LLM TTFT, stage durations and finish reason; events unchanged', async () => {
    const before = {
      chat: await countOf('chat_time_to_first_token_seconds', { context: 'found' }),
      llm: await countOf('llm_time_to_first_token_seconds'),
      prep: await countOf('chat_stream_stage_duration_seconds', { stage: 'prepare' }),
      ground: await countOf('chat_stream_stage_duration_seconds', { stage: 'grounding' }),
    };
    const res = await h.requestWithAuth(org.users.admin.token, org.orgId)
      .stream(`/api/conversations/${conv}/messages/stream`).send({ content: 'How many days of paid annual leave?' });
    expect(res.status).toBe(200);
    const names = h.parseSseEvents(res.body).map(e => e.event);
    expect(names[0]).toBe('start');
    expect(names[names.length - 1]).toBe('done');
    expect(names.includes('error')).toBe(false);

    expect(await countOf('chat_time_to_first_token_seconds', { context: 'found' })).toBe(before.chat + 1);
    expect(await countOf('llm_time_to_first_token_seconds')).toBe(before.llm + 1);
    expect(await countOf('chat_stream_stage_duration_seconds', { stage: 'prepare' })).toBe(before.prep + 1);
    expect(await countOf('chat_stream_stage_duration_seconds', { stage: 'grounding' })).toBe(before.ground + 1);

    const text = await register.metrics();
    expect(text).toMatch(/llm_finish_total\{mode="stream",reason="(stop|length)"\} [1-9]/);
    // No identifiers in the new series
    for (const line of text.split('\n').filter(l => /time_to_first_token|chat_stream_stage|llm_finish/.test(l) && !l.startsWith('#'))) {
      expect(line).not.toMatch(new RegExp(`${org.orgId}|${conv}`));
    }
  });
});
