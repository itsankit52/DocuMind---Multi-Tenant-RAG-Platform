/**
 * LIVE Cloudflare Workers AI integration tests — real API, real models, real neurons.
 *
 * Skipped unless CLOUDFLARE_LIVE_TESTS=1. Needs real credentials in the shell (never .env
 * contents echoed anywhere): CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN. Uses the configured
 * CLOUDFLARE_LLM_MODEL / CLOUDFLARE_EMBEDDING_MODEL (defaults: llama-3.3-70b-instruct-fp8-fast,
 * bge-base-en-v1.5). Cost: a handful of short requests (well under 100 neurons).
 *
 *   CLOUDFLARE_LIVE_TESTS=1 CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... \
 *     npx jest -c jest.test.config.js tests/ai/cloudflare_live.test.js
 *
 * Verifies what the docs leave open: actual embedding dimension, batch output shape, the SSE
 * wire format ([DONE] terminator) and abort behaviour of the streaming endpoint.
 */

const LIVE = process.env.CLOUDFLARE_LIVE_TESTS === '1';

for (const [k, v] of Object.entries({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://unused:unused@127.0.0.1:1/documind_test',
  REDIS_URL: 'redis://127.0.0.1:1/15',
  JWT_ACCESS_SECRET: 'live-test-access-secret-0123456789abcdef',
  JWT_REFRESH_SECRET: 'live-test-refresh-secret-0123456789abcdef',
})) {
  if (!process.env[k]) process.env[k] = v;
}

const describeLive = LIVE ? describe : describe.skip;

describeLive('LIVE Cloudflare Workers AI', () => {
  jest.setTimeout(120000);

  let llm;
  let embeddings;
  let CloudflareAIClient;
  let CloudflareEmbeddingProvider;

  const CONTEXT = '[DOCUMENT SOURCE 1]\nDocument: Policy.pdf\nContent:\nThe annual leave allowance is 28 paid vacation days per calendar year.\n[END OF SOURCE 1]';
  const cosine = (a, b) => {
    let dot = 0; let na = 0; let nb = 0;
    for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    return dot / (Math.sqrt(na) * Math.sqrt(nb));
  };

  beforeAll(() => {
    if (!process.env.CLOUDFLARE_ACCOUNT_ID || !process.env.CLOUDFLARE_API_TOKEN) {
      throw new Error('CLOUDFLARE_LIVE_TESTS=1 requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN');
    }
    delete process.env.CLOUDFLARE_API_BASE_URL; // always the real endpoint
    llm = require('../../src/llm/llm.service');
    embeddings = require('../../src/embeddings/embedding.service');
    ({ CloudflareAIClient } = require('../../src/ai/cloudflare-client'));
    ({ CloudflareEmbeddingProvider } = require('../../src/ai/providers/cloudflare-embedding.provider'));
  });

  test('health check: token valid and both models available (metadata endpoint)', async () => {
    const result = await llm.client.healthCheck([llm.model, embeddings.model]);
    expect(result).toMatchObject({ status: 'healthy' });
  });

  test('embedding: actual output dimension equals CLOUDFLARE_EMBEDDING_DIMENSION', async () => {
    const vector = await embeddings.embedText('How many annual leave days do employees get?');
    console.log(`[live] ${embeddings.version} → dimension ${vector.length}`);
    expect(vector).toHaveLength(embeddings.dimension);
    expect(vector.every(Number.isFinite)).toBe(true);
  });

  test('embedding: batch request returns one vector per input, in order, semantically sensible', async () => {
    const [q, related, unrelated] = await embeddings.embedTexts([
      'How many vacation days per year?',
      'The annual leave allowance is 28 paid vacation days per calendar year.',
      'The quarterly revenue of the northern sales region grew by twelve percent.',
    ]);
    expect(cosine(q, related)).toBeGreaterThan(cosine(q, unrelated));
  });

  test('LLM: non-streaming grounded answer', async () => {
    const answer = await llm.generateAnswer({ userQuestion: 'How many annual leave days are provided?', contextText: CONTEXT });
    console.log(`[live] sync answer: ${answer.slice(0, 200)}`);
    expect(answer).toMatch(/28/);
  });

  test('LLM: streaming delivers incremental tokens and terminates with [DONE]', async () => {
    const tokens = [];
    const result = await llm.generateStream({
      userQuestion: 'How many annual leave days are provided?',
      contextText: CONTEXT,
      onToken: (t) => tokens.push(t),
    });
    console.log(`[live] stream: ${tokens.length} token events, finishReason=${result.finishReason}`);
    expect(tokens.length).toBeGreaterThan(1);
    expect(result.fullAnswer).toBe(tokens.join('').trim());
    expect(result.fullAnswer).toMatch(/28/);
    expect(['stop', 'length']).toContain(result.finishReason);
  });

  test('LLM: aborting mid-stream rejects with AbortError', async () => {
    const controller = new AbortController();
    let count = 0;
    await expect(llm.generateStream({
      userQuestion: 'Write a detailed, multi-paragraph explanation of the annual leave policy.',
      contextText: CONTEXT,
      signal: controller.signal,
      onToken: () => { if (++count === 2) controller.abort(); },
    })).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('LLM: grounding refusal when the context lacks the answer', async () => {
    const answer = await llm.generateAnswer({ userQuestion: 'What is the company stock ticker symbol on NASDAQ?', contextText: CONTEXT });
    console.log(`[live] refusal answer: ${answer.slice(0, 200)}`);
    expect(answer).toMatch(/(not found|not mentioned|not provided|do not|does not|doesn't|cannot|can't|no information|unable)/i);
  });

  test('invalid token → permanent auth error, not retried', async () => {
    const bad = new CloudflareEmbeddingProvider({ client: new CloudflareAIClient({ apiToken: 'invalid-token-for-live-test' }) });
    await expect(bad.embedText('hello')).rejects.toMatchObject({ kind: 'auth', permanent: true });
  });
});

if (!LIVE) {
  test('live Cloudflare tests skipped (set CLOUDFLARE_LIVE_TESTS=1 with real credentials to run)', () => {
    expect(LIVE).toBe(false);
  });
}
