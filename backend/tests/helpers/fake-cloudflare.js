/**
 * Fake Cloudflare Workers AI REST API for tests (never used by application code).
 *
 * Implements the subset DocuMind calls, with the real envelope shapes:
 *   POST /accounts/:account/ai/run/<embedding model>  { text: string|string[], pooling }
 *        → { success, errors, messages, result: { shape: [n, dim], data, pooling } }
 *   POST /accounts/:account/ai/run/<llm model>        { messages, max_tokens, temperature, stream? }
 *        → JSON { result: { response, usage } }  or  SSE  data: {"response":"…"} … data: [DONE]
 *   GET  /accounts/:account/ai/models/search?search=  → { result: [{ name, … }] }
 *
 * Embeddings are deterministic hashed bag-of-words vectors (L2-normalised), so lexically
 * related texts are close in cosine space and retrieval tests stay meaningful.
 * The default LLM answer is extractive: the context sentence sharing most content words with
 * the question, or a "do not contain" refusal when nothing matches.
 *
 * Per-test control: set `fake.llmHandler = async (req, res, body, record) => {...}` (null restores
 * the default), `fake.embeddingHandler` likewise; `fake.requests` records every call and whether
 * the client aborted it. Follow-up rewriting is a separate call with its own `fake.rewriteHandler`;
 * by default it returns the question unchanged, and it never reaches `llmHandler`.
 */

const http = require('http');

const FAKE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const FAKE_API_TOKEN = 'fake-workers-ai-token-for-tests';
const EMBEDDING_MODEL = '@cf/baai/bge-base-en-v1.5';
const LLM_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

const STOPWORDS = new Set(('the a an and or of to in on for is are was were be by with what which who whom how many much '
  + 'does do did this that these those it its from as at your you our we us there their they can could would should '
  + 'about please tell me provide provided per any all has have had not no').split(' '));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function words(text) {
  return String(text).toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 2)
    .map(w => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w));
}

function fakeEmbedding(text, dim) {
  const v = new Array(dim).fill(0);
  v[0] = 0.05; // never a zero vector
  for (const w of words(text)) {
    if (STOPWORDS.has(w)) continue;
    const h = fnv1a(w);
    v[1 + (h % (dim - 1))] += 1;
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map(x => x / norm);
}

/** Pull context + question out of the provider's RAG prompt. */
function parsePrompt(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const user = messages.filter(m => m && m.role === 'user').map(m => String(m.content)).pop() || String(body.prompt || '');
  const q = /Question:\s*([\s\S]*?)\nAnswer:\s*$/.exec(user);
  const c = /excerpts:\n---\n([\s\S]*?)\n---\n/.exec(user);
  return { question: q ? q[1].trim() : user, context: c ? c[1] : '' };
}

function extractiveAnswer(body) {
  const { question, context } = parsePrompt(body);
  const qWords = new Set(words(question).filter(w => w.length >= 3 && !STOPWORDS.has(w)));
  let best = null;
  let bestScore = 0;
  for (const raw of context.split(/\n|(?<=[.!?])\s+/)) {
    const sentence = raw.trim();
    if (!sentence || /^(\[|document:|content:|---|conversation history|prior conversation)/i.test(sentence)) continue;
    const score = new Set(words(sentence).filter(w => qWords.has(w))).size;
    if (score > bestScore) { best = sentence; bestScore = score; }
  }
  return best
    ? `According to the documents, ${best}`
    : 'The provided documents do not contain information to answer this question.';
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

const ok = (result) => ({ success: true, errors: [], messages: [], result });
const fail = (code, message) => ({ success: false, errors: [{ code, message }], messages: [], result: null });

/** Write SSE token events slowly until the client goes away or `count` is reached, then [DONE]. */
async function writeSseTokens(res, { count = 1000, delayMs = 20, text = 'x' } = {}) {
  if (!res.headersSent) {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream');
  }
  for (let i = 0; i < count; i++) {
    if (res.destroyed || res.writableEnded) return;
    res.write(`data: ${JSON.stringify({ response: text })}\n\n`);
    await sleep(delayMs);
  }
  if (!res.destroyed) res.end('data: [DONE]\n\n');
}

/** Default streaming reply: one SSE event per word, a usage event, then [DONE]. */
async function streamAnswer(res, answer, { delayMs = 0 } = {}) {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream');
  const parts = answer.match(/\S+\s*/g) || [];
  for (const part of parts) {
    if (res.destroyed) return;
    res.write(`data: ${JSON.stringify({ response: part, p: 'abc' })}\n\n`);
    if (delayMs) await sleep(delayMs);
  }
  res.write(`data: ${JSON.stringify({ response: '', usage: { prompt_tokens: 100, completion_tokens: parts.length, total_tokens: 100 + parts.length } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

/** The follow-up rewriting call (src/rag/question-rewriter.js). */
const isRewrite = (body) => Array.isArray(body.messages) && body.messages.length === 2
  && /Latest question: /.test(String(body.messages[1].content)) && /Rewrite the user's latest question/.test(String(body.messages[0].content));

async function startFakeCloudflare({ port = 0, dimension = 768 } = {}) {
  const fake = {
    requests: [],
    llmHandler: null,
    embeddingHandler: null,
    rewriteHandler: null,
    accountId: FAKE_ACCOUNT_ID,
    token: FAKE_API_TOKEN,
    models: new Set([EMBEDDING_MODEL, LLM_MODEL]),
    dimension,
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const url = new URL(req.url, 'http://fake');
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = { __invalid: true }; }
      const record = { method: req.method, path: url.pathname, query: url.search, body, aborted: false };
      fake.requests.push(record);
      res.on('close', () => { if (!res.writableEnded) record.aborted = true; });

      try {
        if (req.headers.authorization !== `Bearer ${fake.token}`) {
          return sendJson(res, 401, fail(10000, 'Authentication error'));
        }
        const prefix = `/client/v4/accounts/${fake.accountId}`;
        if (!url.pathname.startsWith(`${prefix}/`)) {
          return sendJson(res, 403, fail(10000, 'Authentication error'));
        }
        const rest = url.pathname.slice(prefix.length);

        if (req.method === 'GET' && rest === '/ai/models/search') {
          const search = url.searchParams.get('search') || '';
          const result = [...fake.models].filter(m => m.includes(search)).map(name => ({ id: `id-${fnv1a(name)}`, name, task: {} }));
          return sendJson(res, 200, ok(result));
        }

        if (req.method === 'POST' && rest.startsWith('/ai/run/')) {
          const model = decodeURIComponent(rest.slice('/ai/run/'.length));
          if (body.__invalid) return sendJson(res, 400, fail(3003, 'Request is missing headers or body'));
          if (!fake.models.has(model)) return sendJson(res, 400, fail(5007, `No such model ${model} or task`));

          if (model === EMBEDDING_MODEL) {
            if (fake.embeddingHandler) return await fake.embeddingHandler(req, res, body, record);
            const texts = typeof body.text === 'string' ? [body.text] : body.text;
            if (!Array.isArray(texts) || texts.length === 0 || texts.length > 100 || texts.some(t => typeof t !== 'string' || !t)) {
              return sendJson(res, 400, fail(5006, 'Invalid input: text'));
            }
            const data = texts.map(t => fakeEmbedding(t, fake.dimension));
            return sendJson(res, 200, ok({ shape: [data.length, fake.dimension], data, pooling: body.pooling || 'mean' }));
          }

          if (isRewrite(body)) {
            if (fake.rewriteHandler) return await fake.rewriteHandler(req, res, body, record);
            const same = String(body.messages[1].content).split('Latest question: ').pop();
            return sendJson(res, 200, ok({ response: same, usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } }));
          }
          if (fake.llmHandler) return await fake.llmHandler(req, res, body, record);
          const answer = extractiveAnswer(body);
          if (body.stream) return await streamAnswer(res, answer);
          return sendJson(res, 200, ok({ response: answer, usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }));
        }

        return sendJson(res, 404, fail(7000, 'No route for that URI'));
      } catch {
        if (!res.writableEnded) res.destroy();
      }
    });
  });

  await new Promise(r => server.listen(port, '127.0.0.1', r));
  fake.url = `http://127.0.0.1:${server.address().port}/client/v4`;
  fake.close = () => new Promise(r => { server.closeAllConnections(); server.close(r); });
  return fake;
}

module.exports = {
  startFakeCloudflare,
  writeSseTokens,
  streamAnswer,
  fakeEmbedding,
  extractiveAnswer,
  isRewrite,
  sleep,
  FAKE_ACCOUNT_ID,
  FAKE_API_TOKEN,
  EMBEDDING_MODEL,
  LLM_MODEL,
};
