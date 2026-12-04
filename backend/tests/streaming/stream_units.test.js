/**
 * Step 10 — Streaming unit tests (no database required)
 *
 *   1. Workers AI SSE incremental parser (split events, multiple events per chunk, CRLF, malformed)
 *   2. llmService.generateStream over real HTTP against a fake Cloudflare Workers AI API:
 *      network-level chunk splits, [DONE] handling, in-stream errors, premature EOF, idle
 *      timeout, abort, HTTP errors, OpenAI-style deltas
 *   3. SSE helper formatting (safe multi-line encoding, heartbeat, event-name validation)
 *   4. SseSession lifecycle (single terminal event, timeout, disconnect, registry cleanup)
 */

const { EventEmitter } = require('events');
const llmService = require('../../src/llm/llm.service');
const sseHelper = require('../../src/sse/sse.helper');
const { SseSession, streamRegistry, ABORT_CODES } = require('../../src/sse/sse-session');
const { startFakeCloudflare, writeSseTokens } = require('../helpers/fake-cloudflare');
const { sleep, waitFor } = require('./stream-utils');

jest.setTimeout(30000);

// ─────────────────────────────────────────────────────────────────────────────
describe('1. Workers AI SSE incremental parser', () => {
  const collect = () => {
    const items = [];
    return { items, onData: (d) => items.push(d) };
  };

  it('parses one event per chunk', () => {
    const { items, onData } = collect();
    const buffer = llmService.parseSseChunk('', 'data: {"response":"Hello "}\n\n', onData);
    expect(buffer).toBe('');
    expect(items).toEqual(['{"response":"Hello "}']);
  });

  it('reconstructs one event split across two network chunks', () => {
    const { items, onData } = collect();
    let buffer = llmService.parseSseChunk('', 'data: {"response":"Hel', onData);
    expect(items).toEqual([]);
    buffer = llmService.parseSseChunk(buffer, 'lo"}\n\n', onData);
    expect(buffer).toBe('');
    expect(items).toEqual(['{"response":"Hello"}']);
  });

  it('processes multiple events arriving in one chunk, including the [DONE] terminator', () => {
    const { items, onData } = collect();
    llmService.parseSseChunk('', 'data: {"response":"Hello"}\n\ndata: {"response":" world"}\n\ndata: [DONE]\n\n', onData);
    expect(items).toEqual(['{"response":"Hello"}', '{"response":" world"}', '[DONE]']);
  });

  it('handles CRLF line endings, including a CRLF split across chunks', () => {
    const { items, onData } = collect();
    let buffer = llmService.parseSseChunk('', 'data: {"response":"a"}\r', onData);
    buffer = llmService.parseSseChunk(buffer, '\n\r\ndata: {"response":"b"}\r\n\r\n', onData);
    expect(items).toEqual(['{"response":"a"}', '{"response":"b"}']);
    expect(buffer).toBe('');
  });

  it('keeps an incomplete trailing event and ignores comment/event lines', () => {
    const { items, onData } = collect();
    const buffer = llmService.parseSseChunk('', ': keep-alive\n\nevent: message\ndata: {"response":"a"}\n\ndata: {"resp', onData);
    expect(items).toEqual(['{"response":"a"}']);
    expect(buffer).toBe('data: {"resp');
  });

  it('propagates errors thrown by the data callback (not swallowed)', () => {
    expect(() => llmService.parseSseChunk('', 'data: x\n\n', () => {
      throw new Error('callback failure');
    })).toThrow('callback failure');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('2. llmService.generateStream against a fake Workers AI HTTP server', () => {
  let fake;
  const original = { baseUrl: llmService.client.baseUrl, idle: llmService.streamIdleTimeoutMs };

  beforeAll(async () => {
    fake = await startFakeCloudflare();
    llmService.client.baseUrl = fake.url;
  });
  afterAll(async () => {
    llmService.client.baseUrl = original.baseUrl;
    llmService.streamIdleTimeoutMs = original.idle;
    await fake.close();
  });
  beforeEach(() => {
    fake.llmHandler = null;
    llmService.streamIdleTimeoutMs = original.idle;
  });

  const sse = (res) => { res.statusCode = 200; res.setHeader('Content-Type', 'text/event-stream'); };

  const run = (opts = {}) => {
    const tokens = [];
    const promise = llmService.generateStream({
      userQuestion: 'q',
      contextText: 'ctx',
      onToken: (t) => tokens.push(t),
      ...opts,
    });
    return { tokens, promise };
  };

  it('requests stream:true and reassembles events split at arbitrary byte boundaries', async () => {
    fake.llmHandler = async (req, res) => {
      sse(res);
      const wire = 'data: {"response":"Hel' + '|' + 'lo"}\n\ndata: {"response":" wor' + '|'
        + 'ld"}\n' + '|' + '\ndata: {"response":"!"}\n\ndata: {"response":"","usage":{"completion_tokens":3}}\n\ndata: [DO' + '|' + 'NE]\n\n';
      for (const part of wire.split('|')) {
        res.write(part);
        await sleep(15); // force separate network chunks
      }
      res.end();
    };
    const { tokens, promise } = run();
    const result = await promise;
    const body = fake.requests[fake.requests.length - 1].body;
    expect(body.stream).toBe(true);
    expect(body.messages.map(m => m.role)).toEqual(['system', 'user']);
    expect(tokens.join('')).toBe('Hello world!');
    expect(result).toEqual({ fullAnswer: 'Hello world!', finishReason: 'stop' });
  });

  it('handles a final [DONE] without a trailing blank line and maps max_tokens usage to length', async () => {
    fake.llmHandler = async (req, res, body) => {
      sse(res);
      res.end(`data: {"response":"cut"}\n\ndata: {"response":"","usage":{"completion_tokens":${body.max_tokens}}}\n\ndata: [DONE]`);
    };
    await expect(run().promise).resolves.toEqual({ fullAnswer: 'cut', finishReason: 'length' });
  });

  it('accepts OpenAI-style delta events and finish_reason', async () => {
    fake.llmHandler = async (req, res) => {
      sse(res);
      res.end('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n');
    };
    await expect(run().promise).resolves.toEqual({ fullAnswer: 'Hi', finishReason: 'length' });
  });

  it('skips malformed events without forwarding them', async () => {
    fake.llmHandler = async (req, res) => {
      sse(res);
      res.end('data: {not json}\n\ndata: {"response":"ok"}\n\ndata: [DONE]\n\n');
    };
    const { tokens, promise } = run();
    await expect(promise).resolves.toEqual({ fullAnswer: 'ok', finishReason: 'stop' });
    expect(tokens).toEqual(['ok']);
  });

  it('rejects when the provider reports an error inside the stream', async () => {
    fake.llmHandler = async (req, res) => {
      sse(res);
      res.end('data: {"response":"partial"}\n\ndata: {"error":"model runner crashed"}\n\n');
    };
    const { tokens, promise } = run();
    await expect(promise).rejects.toThrow(/Cloudflare Workers AI stream error/);
    expect(tokens).toEqual(['partial']);
  });

  it('rejects when the stream ends before [DONE] (truncated upstream)', async () => {
    fake.llmHandler = async (req, res) => { sse(res); res.end('data: {"response":"half"}\n\n'); };
    await expect(run().promise).rejects.toThrow(/ended before generation completed/);
  });

  it('rejects on non-2xx HTTP status with a classified error (no raw body forwarded)', async () => {
    fake.llmHandler = async (req, res) => {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: false, errors: [{ code: 5004, message: 'Invalid input' }] }));
    };
    await expect(run().promise).rejects.toMatchObject({ name: 'CloudflareAIError', kind: 'invalid_request', status: 400 });
  });

  it('rejects when the upstream connection drops mid-stream', async () => {
    fake.llmHandler = async (req, res) => {
      sse(res);
      res.write('data: {"response":"a"}\n\n');
      await sleep(20);
      res.destroy();
    };
    await expect(run().promise).rejects.toThrow();
  });

  it('fails a stream that goes idle (no events) for longer than the idle timeout', async () => {
    llmService.streamIdleTimeoutMs = 150;
    fake.llmHandler = async (req, res) => { sse(res); res.write('data: {"response":"a"}\n\n'); /* then silence */ };
    await expect(run().promise).rejects.toMatchObject({ kind: 'timeout' });
    const record = fake.requests[fake.requests.length - 1];
    expect(await waitFor(() => record.aborted, 3000)).toBe(true);
  });

  it('aborts the upstream HTTP request when the signal fires mid-stream', async () => {
    fake.llmHandler = async (req, res) => writeSseTokens(res, { delayMs: 20 });
    const controller = new AbortController();
    const { tokens, promise } = run({
      signal: controller.signal,
      onToken: (t) => { tokens.push(t); if (tokens.length === 3) controller.abort(); },
    });
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    const record = fake.requests[fake.requests.length - 1];
    expect(await waitFor(() => record.aborted, 3000)).toBe(true);
  });

  it('rejects with AbortError when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const before = fake.requests.length;
    await expect(run({ signal: controller.signal }).promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(fake.requests.length).toBe(before);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
function mockResponse() {
  const res = new EventEmitter();
  res.headers = {};
  res.written = '';
  res.writableEnded = false;
  res.destroyed = false;
  res.writable = true;
  res.statusCode = 200;
  res.status = (c) => { res.statusCode = c; return res; };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.flushHeaders = () => {};
  res.write = (d) => { res.written += d; return true; };
  res.end = () => { res.writableEnded = true; res.emit('finish'); res.emit('close'); };
  return res;
}

describe('3. SSE helper', () => {
  it('formats events as event/data frames with JSON payloads', () => {
    const res = mockResponse();
    sseHelper.sendSseEvent(res, 'token', { text: 'sample' });
    expect(res.written).toBe('event: token\ndata: {"text":"sample"}\n\n');
  });

  it('encodes multi-line and frame-like text safely inside a single data line', () => {
    const res = mockResponse();
    sseHelper.sendSseEvent(res, 'token', { text: 'line1\n\nevent: done\ndata: {}' });
    const frames = res.written.split('\n\n').filter(Boolean);
    expect(frames).toHaveLength(1);
    expect(res.written.split('\n').filter(l => l.startsWith('event:'))).toEqual(['event: token']);
  });

  it('JSON-encodes string payloads too', () => {
    const res = mockResponse();
    sseHelper.sendSseEvent(res, 'token', 'a\nb');
    expect(res.written).toBe('event: token\ndata: "a\\nb"\n\n');
  });

  it('rejects invalid event names', () => {
    expect(() => sseHelper.sendSseEvent(mockResponse(), 'done\ndata: x', {})).toThrow();
  });

  it('formats heartbeat comments and sets anti-buffering headers', () => {
    const res = mockResponse();
    sseHelper.initSseStream(res);
    sseHelper.sendSseHeartbeat(res);
    expect(res.written).toBe(': heartbeat\n\n');
    expect(res.headers['content-type']).toBe('text/event-stream');
    expect(res.headers['cache-control']).toContain('no-cache');
    expect(res.headers['connection']).toBe('keep-alive');
    expect(res.headers['x-accel-buffering']).toBe('no');
  });

  it('does not write after the response ended', () => {
    const res = mockResponse();
    res.end();
    expect(sseHelper.sendSseEvent(res, 'token', { text: 'x' })).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('4. SseSession lifecycle', () => {
  const newSession = (opts = {}) => {
    const res = mockResponse();
    const req = { socket: { destroyed: false } };
    const session = new SseSession(req, res, { heartbeatIntervalMs: 20, timeoutMs: 10000, ...opts });
    session.start();
    return { res, session };
  };

  it('emits exactly one terminal event and ignores anything after it', () => {
    const { res, session } = newSession();
    session.emit('start', {});
    session.emit('done', { finishReason: 'stop' });
    session.emit('token', { text: 'late' });
    session.emit('error', { code: 'X' });
    session.emit('done', {});
    const events = res.written.split('\n').filter(l => l.startsWith('event:'));
    expect(events).toEqual(['event: start', 'event: done']);
    expect(res.writableEnded).toBe(true);
  });

  it('sends heartbeats while open and stops them after close', async () => {
    const { res, session } = newSession({ heartbeatIntervalMs: 10 });
    await sleep(60);
    expect(res.written).toContain(': heartbeat');
    session.end();
    const snapshot = res.written;
    await sleep(40);
    expect(res.written).toBe(snapshot);
  });

  it('aborts with STREAM_TIMEOUT and forces a safe error if the service stays silent', async () => {
    const { res, session } = newSession({ timeoutMs: 20, graceMs: 20 });
    await sleep(100);
    expect(session.signal.aborted).toBe(true);
    expect(session.signal.reason.code).toBe(ABORT_CODES.STREAM_TIMEOUT);
    expect(res.written).toContain('event: error');
    expect(res.written).toContain('STREAM_TIMEOUT');
    expect(res.writableEnded).toBe(true);
  });

  it('aborts with CLIENT_DISCONNECTED when the socket closes early and writes nothing more', () => {
    const { res, session } = newSession();
    res.emit('close'); // socket closed while response not ended
    expect(session.signal.aborted).toBe(true);
    expect(session.signal.reason.code).toBe(ABORT_CODES.CLIENT_DISCONNECTED);
    expect(session.emit('token', { text: 'x' })).toBe(false);
    expect(streamRegistry.activeCount()).toBe(0);
  });

  it('registry tracks active sessions and aborts them on shutdown', () => {
    const { session } = newSession();
    expect(streamRegistry.activeCount()).toBe(1);
    streamRegistry.beginShutdown();
    expect(streamRegistry.isShuttingDown()).toBe(true);
    expect(session.signal.reason.code).toBe(ABORT_CODES.SERVER_SHUTTING_DOWN);
    session.end();
    expect(streamRegistry.activeCount()).toBe(0);
    streamRegistry._reset();
  });

  it('keeps independent state per session (no shared buffers/controllers)', () => {
    const a = newSession();
    const b = newSession();
    a.session.abort(ABORT_CODES.CLIENT_DISCONNECTED);
    expect(a.session.signal.aborted).toBe(true);
    expect(b.session.signal.aborted).toBe(false);
    a.session.end();
    b.session.end();
  });
});
