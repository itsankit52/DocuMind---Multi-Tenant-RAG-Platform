/** Phase 5: the Qdrant connection is opened with a chat and kept open only while chats are used. */
const http = require('http');
const express = require('express');
const request = require('supertest');
const qdrantService = require('../../src/vector/qdrant.service');
const sharedWarmer = require('../../src/vector/qdrant-warmer');

const { QdrantWarmer } = sharedWarmer;
const QdrantService = qdrantService.constructor;
const MINUTE = 60000;

describe('keep-alive lifecycle', () => {
  let service;
  let warmer;
  const pings = () => service._request.mock.calls.length;

  beforeEach(() => {
    jest.useFakeTimers({ now: 1700000000000 });
    service = { lastResponseAt: 0, _request: jest.fn(async () => { service.lastResponseAt = Date.now(); }) };
    warmer = new QdrantWarmer(service);
  });
  afterEach(() => { warmer.stop(); jest.useRealTimers(); });

  test('opening a chat sends one health request at once, never a search', () => {
    warmer.activity();
    warmer.activity();
    expect(pings()).toBe(1);
    expect(service._request).toHaveBeenCalledWith('/healthz', { method: 'GET', signal: expect.any(AbortSignal) });
  });

  test('one request a minute, ending 10 minutes after the last activity', async () => {
    warmer.activity();
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(pings()).toBe(6); // the first one, then minutes 1-5
    warmer.activity();
    await jest.advanceTimersByTimeAsync(10 * MINUTE);
    expect(pings()).toBe(16);
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(60 * MINUTE);
    expect(pings()).toBe(16);

    warmer.activity(); // a later chat starts it again
    expect(pings()).toBe(17);
  });

  test('searches postpone the next request', async () => {
    warmer.activity();
    for (let i = 0; i < 8; i += 1) {
      await jest.advanceTimersByTimeAsync(MINUTE / 2);
      service.lastResponseAt = Date.now();
    }
    expect(pings()).toBe(1);
    await jest.advanceTimersByTimeAsync(MINUTE);
    expect(pings()).toBe(2);
  });

  test('warm() opens a quiet connection once and starts no keep-alive', async () => {
    warmer.warm();
    warmer.warm();
    await jest.advanceTimersByTimeAsync(1000);
    warmer.warm();
    expect(pings()).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(pings()).toBe(1);
  });

  test('failures never throw, are not hammered, and recover', async () => {
    service._request.mockRejectedValue(new Error('Qdrant connection error: down'));
    for (let i = 0; i < 20; i += 1) { warmer.activity(); await jest.advanceTimersByTimeAsync(1000); }
    expect(pings()).toBe(1);
    await jest.advanceTimersByTimeAsync(MINUTE);
    expect(pings()).toBe(2);
    service._request.mockResolvedValue({});
    await jest.advanceTimersByTimeAsync(30 * MINUTE);
    expect(pings()).toBeLessThanOrEqual(11);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('a request that hangs is never joined by a second one', async () => {
    service._request.mockReturnValue(new Promise(() => {}));
    warmer.activity();
    await jest.advanceTimersByTimeAsync(3 * MINUTE);
    warmer.activity();
    warmer.warm();
    expect(pings()).toBe(1);
  });

  test('stop() cancels the timer and the running request for good', async () => {
    warmer.activity();
    await jest.advanceTimersByTimeAsync(1000);
    expect(jest.getTimerCount()).toBe(1);
    warmer.stop();
    expect(jest.getTimerCount()).toBe(0);
    warmer.activity();
    warmer.warm();
    expect(pings()).toBe(1);

    service.lastResponseAt = 0;
    const other = new QdrantWarmer(service);
    service._request.mockImplementation((_path, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    }));
    other.activity();
    other.stop();
    await jest.advanceTimersByTimeAsync(MINUTE);
    expect(service._request.mock.calls.at(-1)[1].signal.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('with a real connection', () => {
  let server;
  let service;
  let connections = 0;
  const paths = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      paths.push(req.url);
      req.resume().on('end', () => { res.setHeader('Content-Type', 'application/json'); res.end('{"result":[]}'); });
    }).on('connection', () => { connections += 1; });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    service = new QdrantService({ baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: '' });
  });
  afterAll(async () => { await service.close(); await new Promise(r => server.close(r)); });

  test('the search after a warm-up uses the connection it opened', async () => {
    const warmer = new QdrantWarmer(service);
    warmer.activity();
    while (!service.lastResponseAt) await new Promise(r => setTimeout(r, 10));
    await service.searchPoints('c', { vector: [0.1], organizationId: '0190a8d2-6f6e-7c3a-9b1e-2f4d5c6b7a81', limit: 1 });
    warmer.stop();
    expect(paths).toEqual(['/healthz', '/collections/c/points/search']);
    expect(connections).toBe(1);
  });
});

describe('chat routes', () => {
  const ID = '0190a8d2-6f6e-7c3a-9b1e-2f4d5c6b7a81';
  let role;
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: ID }; req.tenantId = ID; res.locals.tenantId = ID; res.locals.userRole = role; next(); });
  app.use('/c', require('../../src/conversations/conversation.controller'));
  app.use((err, _req, res, _next) => { res.status(err.statusCode || 500).end(); });

  let warm;
  let activity;
  beforeEach(() => {
    role = 'viewer';
    warm = jest.spyOn(sharedWarmer, 'warm').mockImplementation(() => {});
    activity = jest.spyOn(sharedWarmer, 'activity').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => require('../../src/db').pool.end());

  test.each([
    ['get', `/c/${ID}`], ['get', `/c/${ID}/messages`], ['post', '/c'],
    ['post', `/c/${ID}/messages`], ['post', `/c/${ID}/messages/stream`],
  ])('%s %s counts as chat activity', async (method, url) => {
    await request(app)[method](url).send(method === 'post' ? {} : undefined);
    expect(activity).toHaveBeenCalledTimes(1);
  });

  test('the list only warms the connection, and a refused request does nothing', async () => {
    await request(app).get('/c');
    expect(warm).toHaveBeenCalledTimes(1);
    expect(activity).not.toHaveBeenCalled();
    role = 'outsider';
    expect((await request(app).get(`/c/${ID}`)).status).toBe(403);
    expect(activity).not.toHaveBeenCalled();
  });
});
