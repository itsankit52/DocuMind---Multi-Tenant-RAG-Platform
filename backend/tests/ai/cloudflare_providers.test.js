/**
 * Cloudflare Workers AI client + providers — unit tests (no database, no real Cloudflare).
 *
 * Runs against an in-process fake of the Workers AI REST API over real HTTP:
 *   1. Embedding provider: request shape, batching/order, dimension + response validation
 *   2. Client error handling: auth, quota, rate limit retry, 5xx retry bound, Retry-After,
 *      timeout, network failure, malformed JSON, unknown model, missing configuration
 *   3. LLM provider (non-streaming): request shape, answer extraction
 *   4. Health check: metadata endpoint only, caching, missing model, bad token
 *   5. Provider interface + production env validation
 * Streaming generation is covered in tests/streaming/stream_units.test.js.
 *
 * Standalone: npx jest -c jest.test.config.js tests/ai
 */

// env.js validates at require time; supply inert placeholders when run standalone
for (const [k, v] of Object.entries({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://unused:unused@127.0.0.1:1/documind_test',
  REDIS_URL: 'redis://127.0.0.1:1/15',
  JWT_ACCESS_SECRET: 'unit-test-access-secret-0123456789abcdef',
  JWT_REFRESH_SECRET: 'unit-test-refresh-secret-0123456789abcdef',
})) {
  if (!process.env[k]) process.env[k] = v;
}

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CloudflareAIClient, CloudflareAIError } = require('../../src/ai/cloudflare-client');
const { CloudflareEmbeddingProvider } = require('../../src/ai/providers/cloudflare-embedding.provider');
const { CloudflareLLMProvider } = require('../../src/ai/providers/cloudflare-llm.provider');
const { assertLLMProvider, assertEmbeddingProvider } = require('../../src/ai/interfaces');
const {
  startFakeCloudflare, fakeEmbedding, FAKE_ACCOUNT_ID, FAKE_API_TOKEN, EMBEDDING_MODEL, LLM_MODEL,
} = require('../helpers/fake-cloudflare');

jest.setTimeout(20000);

let fake;
beforeAll(async () => { fake = await startFakeCloudflare(); });
afterAll(async () => { await fake.close(); });
beforeEach(() => {
  fake.requests.length = 0;
  fake.llmHandler = null;
  fake.embeddingHandler = null;
  fake.dimension = 768;
});

const clientConfig = (overrides = {}) => ({
  baseUrl: fake.url,
  accountId: FAKE_ACCOUNT_ID,
  apiToken: FAKE_API_TOKEN,
  timeoutMs: 2000,
  maxRetries: 2,
  retryBaseDelayMs: 1,
  retryMaxDelayMs: 20,
  healthCacheTtlMs: 60000,
  ...overrides,
});
const newEmbedder = (overrides = {}, cfg = {}) => new CloudflareEmbeddingProvider({
  model: EMBEDDING_MODEL, dimension: 768, pooling: 'cls', batchSize: 50, maxTextLength: 2000,
  client: new CloudflareAIClient(clientConfig(cfg)), ...overrides,
});
const newLLM = (overrides = {}, cfg = {}) => new CloudflareLLMProvider({
  model: LLM_MODEL, maxTokens: 64, streamIdleTimeoutMs: 1000,
  client: new CloudflareAIClient(clientConfig(cfg)), ...overrides,
});
const runCalls = () => fake.requests.filter(r => r.path.includes('/ai/run/'));
const envelopeError = (status, code, message, headers = {}) => async (req, res) => {
  res.statusCode = status;
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ success: false, errors: [{ code, message }], messages: [], result: null }));
};

// ─────────────────────────────────────────────────────────────────────────────
describe('1. Embedding provider', () => {
  it('embeds one text with the configured model, pooling and bearer token', async () => {
    const vector = await newEmbedder().embedText('  Annual leave policy  ');
    expect(vector).toHaveLength(768);
    expect(vector).toEqual(fakeEmbedding('Annual leave policy', 768));
    const [call] = runCalls();
    expect(call.method).toBe('POST');
    expect(call.path).toBe(`/client/v4/accounts/${FAKE_ACCOUNT_ID}/ai/run/${EMBEDDING_MODEL}`);
    expect(call.body).toEqual({ text: ['Annual leave policy'], pooling: 'cls' });
  });

  it('exposes a version string that identifies model + pooling', () => {
    expect(newEmbedder().version).toBe(`${EMBEDDING_MODEL}#cls`);
    expect(newEmbedder({ pooling: 'mean' }).version).toBe(`${EMBEDDING_MODEL}#mean`);
  });

  it('batches large inputs (≤ batchSize per request) and preserves input order', async () => {
    const texts = Array.from({ length: 120 }, (_, i) => `chunk number ${i} about topic ${i % 7}`);
    const vectors = await newEmbedder().embedTexts(texts, { concurrency: 2 });
    expect(vectors).toHaveLength(120);
    vectors.forEach((v, i) => expect(v).toEqual(fakeEmbedding(texts[i], 768)));
    expect(runCalls().map(c => c.body.text.length).sort((a, b) => a - b)).toEqual([20, 50, 50]);
  });

  it('validates every input before sending any request', async () => {
    await expect(newEmbedder().embedTexts(['ok', '   '])).rejects.toThrow(/cannot be empty/);
    await expect(newEmbedder().embedText('x'.repeat(2001))).rejects.toThrow(/exceeds maximum allowed size/);
    await expect(newEmbedder().embedText(null)).rejects.toThrow(/must not be null/);
    expect(runCalls()).toHaveLength(0);
    expect(await newEmbedder().embedTexts([])).toEqual([]);
  });

  it('rejects vectors whose dimension differs from the configured dimension', async () => {
    fake.dimension = 384;
    await expect(newEmbedder().embedText('hello')).rejects.toThrow(/dimension mismatch: expected 768, received 384/);
  });

  it('rejects a response with the wrong number of vectors or non-numeric values', async () => {
    fake.embeddingHandler = async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: true, errors: [], messages: [], result: { shape: [1, 768], data: [fakeEmbedding('a', 768)] } }));
    };
    await expect(newEmbedder().embedTexts(['a', 'b'])).rejects.toMatchObject({ kind: 'malformed' });

    fake.embeddingHandler = async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: true, result: { data: [new Array(768).fill('x')] } }));
    };
    await expect(newEmbedder().embedText('a')).rejects.toThrow(/non-numeric/);
  });

  it('rejects invalid provider configuration at construction', () => {
    expect(() => newEmbedder({ pooling: 'max' })).toThrow(/POOLING/);
    expect(() => newEmbedder({ batchSize: 101 })).toThrow(/BATCH_SIZE/);
    expect(() => newEmbedder({ model: 'local-embed-model' })).toThrow(/Invalid Cloudflare Workers AI model identifier/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('2. Client error handling and retries', () => {
  it('401: authentication failure is permanent, not retried, and never echoes the token', async () => {
    const err = await newEmbedder({}, { apiToken: 'wrong-token-value' }).embedText('a').catch(e => e);
    expect(err).toBeInstanceOf(CloudflareAIError);
    expect(err).toMatchObject({ kind: 'auth', status: 401, retryable: false, permanent: true });
    expect(err.message).not.toContain('wrong-token-value');
    expect(JSON.stringify(err)).not.toContain('wrong-token-value');
    expect(runCalls()).toHaveLength(1);
  });

  it('429 capacity (3040) is retried with backoff and then succeeds', async () => {
    let calls = 0;
    fake.embeddingHandler = async (req, res, body) => {
      calls++;
      if (calls <= 2) return envelopeError(429, 3040, 'Capacity temporarily exceeded, please try again.')(req, res);
      fake.embeddingHandler = null;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: true, errors: [], messages: [], result: { shape: [1, 768], data: [fakeEmbedding(body.text[0], 768)] } }));
    };
    await expect(newEmbedder().embedText('retry me')).resolves.toHaveLength(768);
    expect(calls).toBe(3);
  });

  it('429 daily free allocation exhausted (3036) is permanent and not retried', async () => {
    fake.embeddingHandler = envelopeError(429, 3036, 'You have used up your daily free allocation of 10,000 neurons.');
    await expect(newEmbedder().embedText('a')).rejects.toMatchObject({ kind: 'quota', code: 3036, permanent: true });
    expect(runCalls()).toHaveLength(1);
  });

  it('5xx is retried at most maxRetries times (bounded, no loop)', async () => {
    fake.embeddingHandler = envelopeError(503, 0, 'upstream unavailable');
    await expect(newEmbedder({}, { maxRetries: 2 }).embedText('a')).rejects.toMatchObject({ kind: 'upstream', status: 503 });
    expect(runCalls()).toHaveLength(3);
  });

  it('does not wait out a Retry-After longer than the max backoff', async () => {
    fake.embeddingHandler = envelopeError(429, 0, 'slow down', { 'Retry-After': '120' });
    await expect(newEmbedder().embedText('a')).rejects.toMatchObject({ kind: 'rate_limit' });
    expect(runCalls()).toHaveLength(1);
  });

  it('times out a request that never answers and retries it within the bound', async () => {
    fake.embeddingHandler = async () => { /* never respond */ };
    const started = Date.now();
    await expect(newEmbedder({}, { timeoutMs: 150, maxRetries: 1 }).embedText('a')).rejects.toMatchObject({ kind: 'timeout' });
    expect(runCalls()).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('reports network failures without leaking the base URL or token', async () => {
    const err = await newEmbedder({}, { baseUrl: 'http://127.0.0.1:1/client/v4', maxRetries: 1 }).embedText('a').catch(e => e);
    expect(err).toMatchObject({ kind: 'network', retryable: true });
    expect(err.message).not.toContain(FAKE_API_TOKEN);
    expect(err.message).not.toContain('127.0.0.1');
  });

  it('classifies a malformed (non-JSON) 200 body and does not retry it', async () => {
    fake.embeddingHandler = async (req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<html>oops</html>'); };
    await expect(newEmbedder().embedText('a')).rejects.toMatchObject({ kind: 'malformed', permanent: true });
    expect(runCalls()).toHaveLength(1);
  });

  it('classifies an unknown model (5007) as model_unavailable', async () => {
    fake.models.delete(EMBEDDING_MODEL);
    try {
      await expect(newEmbedder().embedText('a')).rejects.toMatchObject({ kind: 'model_unavailable', code: 5007 });
    } finally {
      fake.models.add(EMBEDDING_MODEL);
    }
  });

  it('classifies 413 as payload_too_large (permanent)', async () => {
    fake.embeddingHandler = envelopeError(413, 3006, 'Request is too large');
    await expect(newEmbedder().embedText('a')).rejects.toMatchObject({ kind: 'payload_too_large', permanent: true });
  });

  it('refuses to call the API without credentials (config error, no request)', async () => {
    await expect(newEmbedder({}, { accountId: '' }).embedText('a')).rejects.toMatchObject({ kind: 'config' });
    await expect(newEmbedder({}, { apiToken: '' }).embedText('a')).rejects.toMatchObject({ kind: 'config' });
    await expect(newEmbedder({}, { accountId: 'not-hex' }).embedText('a')).rejects.toMatchObject({ kind: 'config' });
    expect(fake.requests).toHaveLength(0);
  });

  it('keeps the API token out of enumerable client properties', () => {
    const client = new CloudflareAIClient(clientConfig());
    expect(Object.keys(client)).not.toContain('apiToken');
    expect(JSON.stringify(client)).not.toContain(FAKE_API_TOKEN);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('3. LLM provider (non-streaming)', () => {
  it('sends system + user messages with max_tokens and returns the generated text', async () => {
    const llm = newLLM();
    const answer = await llm.generateAnswer({
      userQuestion: 'How many annual leave days?',
      contextText: 'The annual leave allowance is 28 days.',
    });
    expect(answer).toMatch(/28 days/);
    const [call] = runCalls();
    expect(call.path).toContain(`/ai/run/${LLM_MODEL}`);
    expect(call.body.stream).toBeUndefined();
    expect(call.body.max_tokens).toBe(64);
    expect(call.body.temperature).toBe(0);
    expect(call.body.messages[0]).toEqual({ role: 'system', content: llm.defaultSystemPrompt });
    expect(call.body.messages[1].role).toBe('user');
    expect(call.body.messages[1].content).toContain('Question: How many annual leave days?');
  });

  it('returns the safe fallback for an empty answer and rejects a missing question', async () => {
    fake.llmHandler = async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: true, errors: [], messages: [], result: { response: '   ' } }));
    };
    await expect(newLLM().generateAnswer({ userQuestion: 'q', contextText: 'c' })).resolves.toMatch(/do not contain enough information/);
    await expect(newLLM().generateAnswer({ userQuestion: '  ', contextText: 'c' })).rejects.toThrow(/User question is required/);
  });

  it('rejects a result without generated text as malformed', async () => {
    fake.llmHandler = async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: true, errors: [], messages: [], result: { unexpected: true } }));
    };
    await expect(newLLM().generateAnswer({ userQuestion: 'q', contextText: 'c' })).rejects.toMatchObject({ kind: 'malformed' });
  });

  it('accepts OpenAI-compatible choices[] results', async () => {
    fake.llmHandler = async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: true, result: { choices: [{ message: { content: 'From choices' } }] } }));
    };
    await expect(newLLM().generateAnswer({ userQuestion: 'q', contextText: 'c' })).resolves.toBe('From choices');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('4. Health check (metadata only, no inference)', () => {
  it('is healthy when the token works and every model is listed; result is cached', async () => {
    const client = new CloudflareAIClient(clientConfig());
    await expect(client.healthCheck([LLM_MODEL, EMBEDDING_MODEL])).resolves.toMatchObject({ status: 'healthy' });
    const firstCount = fake.requests.length;
    expect(fake.requests.every(r => r.method === 'GET' && r.path.endsWith('/ai/models/search'))).toBe(true);
    await client.healthCheck([EMBEDDING_MODEL, LLM_MODEL]);
    expect(fake.requests).toHaveLength(firstCount); // served from cache
    expect(runCalls()).toHaveLength(0); // never spends neurons
  });

  it('is unhealthy when a model is not available to the account', async () => {
    const client = new CloudflareAIClient(clientConfig());
    const result = await client.healthCheck(['@cf/meta/does-not-exist']);
    expect(result.status).toBe('unhealthy');
    expect(result.error).toMatch(/not available/);
  });

  it('is unhealthy (not thrown) on an invalid token', async () => {
    const client = new CloudflareAIClient(clientConfig({ apiToken: 'bad' }));
    await expect(client.healthCheck([LLM_MODEL])).resolves.toMatchObject({ status: 'unhealthy' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('5. Interfaces and environment validation', () => {
  it('provider contract checks report missing methods', () => {
    expect(() => assertLLMProvider({ generateAnswer() {} })).toThrow(/generateStream, healthCheck/);
    expect(() => assertEmbeddingProvider({})).toThrow(/embedText/);
    expect(assertLLMProvider(newLLM())).toBeTruthy();
    expect(assertEmbeddingProvider(newEmbedder())).toBeTruthy();
  });

  // Hermetic: outside NODE_ENV=test env.js loads ./.env, so run from an empty directory and
  // require env.js by absolute path — a developer's backend/.env must not satisfy the checks.
  const ENV_MODULE = path.join(__dirname, '..', '..', 'src', 'config', 'env');
  const EMPTY_CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'documind-env-'));
  afterAll(() => fs.rmSync(EMPTY_CWD, { recursive: true, force: true }));
  const loadEnv = (extra) => spawnSync(process.execPath, ['-e', `require(${JSON.stringify(ENV_MODULE)})`], {
    cwd: EMPTY_CWD,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://u:p@127.0.0.1:1/documind_test',
      REDIS_URL: 'redis://127.0.0.1:1/15',
      JWT_ACCESS_SECRET: 'x'.repeat(40),
      JWT_REFRESH_SECRET: 'y'.repeat(40),
      ...extra,
    },
    encoding: 'utf8',
  });

  it('production requires Cloudflare credentials', () => {
    const r = loadEnv({ NODE_ENV: 'production', COOKIE_SECRET: 'c'.repeat(40), MINIO_ACCESS_KEY: 'k', MINIO_SECRET_KEY: 's', RABBITMQ_URL: 'amqps://u:p@mq/v' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/CLOUDFLARE_ACCOUNT_ID is required in production/);
    expect(r.stderr).toMatch(/CLOUDFLARE_API_TOKEN is required in production/);
  });

  it('rejects malformed Cloudflare settings and chunk sizes above the embedding input limit', () => {
    expect(loadEnv({ CLOUDFLARE_ACCOUNT_ID: 'abc' }).status).toBe(1);
    expect(loadEnv({ CLOUDFLARE_LLM_MODEL: 'llama3.2:1b' }).status).toBe(1);
    expect(loadEnv({ CLOUDFLARE_EMBEDDING_BATCH_SIZE: '500' }).status).toBe(1);
    expect(loadEnv({ CHUNK_SIZE: '3000', CHUNK_OVERLAP: '100' }).status).toBe(1);
    expect(loadEnv({ QDRANT_COLLECTION: 'same', QDRANT_LEGACY_COLLECTION: 'same' }).status).toBe(1);
    expect(loadEnv({}).status).toBe(0);
  });

  it('no Ollama configuration remains in the environment schema', () => {
    const r = spawnSync(process.execPath, ['-e', "process.stdout.write(JSON.stringify(Object.keys(require('./src/config/env'))))"], {
      cwd: path.join(__dirname, '..', '..'),
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'test', DATABASE_URL: 'postgres://u:p@h/documind_test', REDIS_URL: 'redis://h/15', JWT_ACCESS_SECRET: 'x'.repeat(40), JWT_REFRESH_SECRET: 'y'.repeat(40) },
      encoding: 'utf8',
    });
    const keys = JSON.parse(r.stdout);
    expect(keys.filter(k => /OLLAMA/i.test(k))).toEqual([]);
    expect(keys).toEqual(expect.arrayContaining(['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_LLM_MODEL', 'CLOUDFLARE_EMBEDDING_MODEL', 'CLOUDFLARE_EMBEDDING_DIMENSION']));
  });
});

