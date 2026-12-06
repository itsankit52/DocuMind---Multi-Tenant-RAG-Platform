/**
 * Qdrant connection pool: requests reuse pooled keep-alive connections, a connection closed by the
 * server is retried once (unchanged behaviour), tenant filters are unchanged, and close() cleans up.
 * Uses a throwaway local HTTP server and the local Qdrant container; no database rows are touched.
 */

const http = require('http');
const dc = require('diagnostics_channel');
const env = require('../../src/config/env');
const qdrantService = require('../../src/vector/qdrant.service');

const QdrantService = qdrantService.constructor;
const ORG = '0190a8d2-6f6e-7c3a-9b1e-2f4d5c6b7a81';

function countConnections() {
  const counter = { n: 0 };
  const onConnect = () => { counter.n += 1; };
  dc.subscribe('undici:client:connected', onConnect);
  counter.stop = () => dc.unsubscribe('undici:client:connected', onConnect);
  return counter;
}

/** Local fake Qdrant: `handler(req, body, count)` decides each response. */
async function fakeQdrant(handler) {
  let count = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { count += 1; handler(req, res, body, count); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)), get count() { return count; } };
}

const ok = (res, json) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(json)); };

describe('Qdrant connection pool', () => {
  afterEach(() => jest.restoreAllMocks());

  test('every request goes through the service pool', async () => {
    const spy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, text: async () => '{}' });
    await qdrantService.healthCheck();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1].dispatcher).toBe(qdrantService.dispatcher);
  });

  test('sequential requests reuse one connection (local Qdrant)', async () => {
    const svc = new QdrantService({ baseUrl: env.QDRANT_URL, apiKey: env.QDRANT_API_KEY || '' });
    const conns = countConnections();
    try {
      for (let i = 0; i < 4; i += 1) {
        expect((await svc.healthCheck()).status).toBe('healthy');
        await new Promise((r) => setTimeout(r, 300));
      }
      expect(conns.n).toBe(1);
    } finally {
      conns.stop();
      await svc.close();
    }
  });

  test('a connection the server drops is retried once, and errors are unchanged', async () => {
    const server = await fakeQdrant((req, res, body, n) => {
      if (n === 1) { req.socket.destroy(); return; }
      ok(res, { title: 'qdrant' });
    });
    const svc = new QdrantService({ baseUrl: server.url, apiKey: '' });
    try {
      expect((await svc.healthCheck()).status).toBe('healthy');
      expect(server.count).toBe(2);
    } finally {
      await svc.close();
      await server.close();
    }

    const down = await fakeQdrant((req) => req.socket.destroy());
    const svc2 = new QdrantService({ baseUrl: down.url, apiKey: '' });
    try {
      await expect(svc2._request('/collections/x', { method: 'GET' })).rejects.toThrow(/^Qdrant connection error: /);
      expect(down.count).toBe(2);
    } finally {
      await svc2.close();
      await down.close();
    }
  });

  test('searches still carry the mandatory organization filter and the API key header', async () => {
    let seen;
    const server = await fakeQdrant((req, res, body) => { seen = { headers: req.headers, body: JSON.parse(body) }; ok(res, { result: [] }); });
    const svc = new QdrantService({ baseUrl: server.url, apiKey: 'test-key-not-real' });
    try {
      await svc.searchPoints('documind_chunks', { vector: [0.1, 0.2], organizationId: ORG, limit: 3 });
      expect(seen.headers['api-key']).toBe('test-key-not-real');
      expect(JSON.stringify(seen.body.filter)).toContain(ORG);
      expect(seen.body.filter.must).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'organization_id', match: { value: ORG } })]));
    } finally {
      await svc.close();
      await server.close();
    }
  });

  test('close() shuts the pool and is safe to call twice', async () => {
    const svc = new QdrantService({ baseUrl: env.QDRANT_URL, apiKey: env.QDRANT_API_KEY || '' });
    await svc.healthCheck();
    await svc.close();
    expect(svc.dispatcher.closed).toBe(true);
    await expect(svc.close()).resolves.toBeUndefined();
  });
});
