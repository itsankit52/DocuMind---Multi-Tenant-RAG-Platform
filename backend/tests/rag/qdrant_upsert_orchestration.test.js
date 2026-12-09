/**
 * P1-5 upsert orchestration in QdrantService.upsertPoints: batches are sent one at a time, in
 * order, through the service's own pooled transport; a failed batch stops the upsert with the
 * original error; a full re-upsert after a partial one converges to exactly one copy of each point.
 * Uses a throwaway local HTTP server (fake Qdrant) and, for real idempotency, the local Qdrant
 * container with a throwaway collection that is deleted afterwards. No database rows are touched.
 */
const http = require('http');
const crypto = require('crypto');
const env = require('../../src/config/env');
const qdrantService = require('../../src/vector/qdrant.service');

const QdrantService = qdrantService.constructor;
const ORG_A = '0190a8d2-6f6e-7c3a-9b1e-2f4d5c6b7a81';
const DOC_A = '0190a8d2-6f6e-7c3a-9b1e-2f4d5c6b7a82';
const DIM = 768;

function makePoints(n, { org = ORG_A, doc = DOC_A } = {}) {
  return Array.from({ length: n }, (_, i) => {
    const id = crypto.randomUUID();
    return {
      id,
      vector: Array.from({ length: DIM }, (_, k) => Math.fround(Math.cos(i + k / 7)) / 2),
      payload: {
        organization_id: org, document_id: doc, chunk_id: id, chunk_index: i, page_start: 1, page_end: 2,
        character_count: 900 + i, content_hash: crypto.createHash('sha256').update(String(i)).digest('hex'),
        embedding_version: 'cf-bge-base-v1', created_at: new Date(Date.UTC(2026, 11, 8)).toISOString(),
      },
    };
  });
}

/**
 * Fake Qdrant that stores upserted points by id. `fail(n, req)` decides per upsert request
 * (1-based): 'http500' → error response, 'drop' → destroy the socket, falsy → apply and 200.
 */
async function fakeQdrant({ fail = () => null, delayMs = 0 } = {}) {
  const state = { upserts: 0, inFlight: 0, maxInFlight: 0, requests: [], store: new Map() };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      try {
        if (delayMs) await new Promise(r => setTimeout(r, delayMs));
        const n = ++state.upserts;
        const action = fail(n, req);
        if (action === 'drop') { req.socket.destroy(); return; }
        state.requests.push({ method: req.method, url: req.url, bytes: Buffer.byteLength(body), points: JSON.parse(body).points });
        if (action === 'http500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: { error: 'simulated failure' } }));
          return;
        }
        for (const p of JSON.parse(body).points) state.store.set(p.id, p);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', result: { operation_id: n, status: 'completed' } }));
      } finally {
        state.inFlight -= 1;
      }
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const service = new QdrantService({ baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: '', upsertBatchMaxPoints: 100 });
  return {
    state, service,
    close: async () => { await service.close(); await new Promise(r => server.close(r)); },
  };
}

const { float32Shortest } = require('../../src/vector/upsert-batches');
// As sent: vector values in float32-shortest form (Phase 4.5 P2); the stored float32 is the same
const asSent = points => points.map(p => ({ id: p.id, vector: p.vector.map(float32Shortest), payload: p.payload }));

describe('QdrantService.upsertPoints batching (fake Qdrant)', () => {
  let fake;
  afterEach(async () => { if (fake) await fake.close(); fake = null; jest.restoreAllMocks(); });

  test('one-batch document: one request, same body shape, collection and wait=true', async () => {
    fake = await fakeQdrant();
    const points = makePoints(25);
    const res = await fake.service.upsertPoints('docs_collection_x', points);
    expect(res).toMatchObject({ status: 'ok', count: 25, batches: 1 });
    expect(fake.state.requests).toHaveLength(1);
    const [r] = fake.state.requests;
    expect(r).toMatchObject({ method: 'PUT', url: '/collections/docs_collection_x/points?wait=true' });
    expect(r.points).toEqual(asSent(points));
    expect(res.bytes).toBe(r.bytes);
    expect(res.maxBatchBytes).toBe(r.bytes);
  });

  test('multi-batch document: ordered batches, exact ids, 768-d vectors and payloads, tenant ids kept', async () => {
    fake = await fakeQdrant();
    const points = makePoints(350);
    const res = await fake.service.upsertPoints('docs_collection_x', points);
    expect(res).toMatchObject({ count: 350, batches: 4 });
    expect(fake.state.requests.map(r => r.points.length)).toEqual([100, 100, 100, 50]);
    const sent = fake.state.requests.flatMap(r => r.points);
    expect(sent).toEqual(asSent(points)); // order, ids, vectors, payload fields and types
    for (const p of sent) {
      expect(p.vector).toHaveLength(DIM);
      expect(p.payload).toMatchObject({ organization_id: ORG_A, document_id: DOC_A, chunk_id: p.id });
    }
    for (const r of fake.state.requests) expect(r.url).toBe('/collections/docs_collection_x/points?wait=true');
    expect(res.bytes).toBe(fake.state.requests.reduce((s, r) => s + r.bytes, 0));
  });

  test('batches are strictly sequential (never more than one upsert in flight)', async () => {
    fake = await fakeQdrant({ delayMs: 25 });
    await fake.service.upsertPoints('c', makePoints(500));
    expect(fake.state.upserts).toBe(5);
    expect(fake.state.maxInFlight).toBe(1);
  });

  test.each([
    ['first', 1, 0],
    ['middle', 3, 200],
    ['final', 4, 300],
  ])('failure on the %s batch: rejects with the original error, later batches are not sent', async (_label, failAt, written) => {
    fake = await fakeQdrant({ fail: n => (n === failAt ? 'http500' : null) });
    const points = makePoints(350);
    const err = await fake.service.upsertPoints('c', points).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('Qdrant API error (500): simulated failure'); // unchanged message
    expect(err.upsertBatchIndex).toBe(failAt - 1);
    expect(err.upsertPointsWritten).toBe(written);
    expect(fake.state.upserts).toBe(failAt); // stopped; nothing skipped past the failure
    expect(fake.state.store.size).toBe(written); // only the batches before the failure applied
    expect([...fake.state.store.keys()]).toEqual(points.slice(0, written).map(p => p.id));
  });

  test('a dropped connection on one batch is retried once by the existing transport, then continues', async () => {
    fake = await fakeQdrant({ fail: n => (n === 2 ? 'drop' : null) });
    const points = makePoints(300);
    const res = await fake.service.upsertPoints('c', points);
    expect(res.batches).toBe(3);
    expect(fake.state.upserts).toBe(4); // 3 batches + 1 transport retry of batch 2
    expect(fake.state.store.size).toBe(300);
  });

  test('retry after a partial upsert: re-sending every point converges to one copy of each', async () => {
    let failOnce = true;
    fake = await fakeQdrant({ fail: n => { if (n === 3 && failOnce) { failOnce = false; return 'http500'; } return null; } });
    const points = makePoints(450);
    await expect(fake.service.upsertPoints('c', points)).rejects.toThrow(/500/);
    expect(fake.state.store.size).toBe(200);
    const res = await fake.service.upsertPoints('c', points); // the job retry re-sends the same points
    expect(res.batches).toBe(5);
    expect(fake.state.store.size).toBe(450);
    expect([...fake.state.store.values()]).toEqual(asSent(points));
  });

  test('validation still rejects bad points before anything is sent', async () => {
    fake = await fakeQdrant();
    const points = makePoints(250);
    delete points[240].payload.organization_id;
    await expect(fake.service.upsertPoints('c', points)).rejects.toThrow(/organization_id/);
    expect(fake.state.upserts).toBe(0);
  });

  test('an oversized point is a permanent error; batches before it may have been written', async () => {
    fake = await fakeQdrant();
    fake.service.upsertBatchLimits = Object.freeze({ maxBytes: 20000, maxPoints: 1 });
    const points = makePoints(3);
    points[2].payload.blob = 'x'.repeat(30000);
    const err = await fake.service.upsertPoints('c', points).catch(e => e);
    expect(err).toMatchObject({ name: 'OversizedPointError', permanent: true });
    expect(fake.state.upserts).toBe(1); // point 0 sent; point 1 pending when point 2 was reached
  });
});

describe('QdrantService.upsertPoints batching (local Qdrant container)', () => {
  const collection = `${env.QDRANT_COLLECTION}_p15_${crypto.randomBytes(4).toString('hex')}`;
  const local = new QdrantService({ collectionName: collection, dimension: DIM, upsertBatchMaxPoints: 100 });

  beforeAll(async () => {
    await local.ensureCollection(collection, DIM, 'Cosine');
  });
  afterAll(async () => {
    await local._request(`/collections/${collection}`, { method: 'DELETE' }).catch(() => {});
    await local.close();
    await qdrantService.close();
  });

  const countFor = async (org, doc) => (await local._request(`/collections/${collection}/points/count`, {
    method: 'POST',
    body: JSON.stringify({ exact: true, filter: { must: [{ key: 'organization_id', match: { value: org } }, { key: 'document_id', match: { value: doc } }] } }),
  })).result.count;

  test('partial upsert then full re-upsert of the same point ids: exact count, no duplicates, values intact', async () => {
    const doc = crypto.randomUUID();
    const points = makePoints(450, { doc });
    const original = local._request.bind(local);
    let upserts = 0;
    jest.spyOn(local, '_request').mockImplementation((path, opts) => {
      if (/\/points\?wait=true$/.test(path) && ++upserts === 3) return Promise.reject(new Error('Qdrant API error (503): simulated'));
      return original(path, opts);
    });
    await expect(local.upsertPoints(collection, points)).rejects.toThrow(/503/);
    jest.restoreAllMocks();
    expect(await countFor(ORG_A, doc)).toBe(200);

    const res = await local.upsertPoints(collection, points);
    expect(res).toMatchObject({ count: 450, batches: 5 });
    expect(await countFor(ORG_A, doc)).toBe(450);
    for (const i of [0, 199, 200, 449]) {
      const p = await local.getPoint(collection, points[i].id);
      expect(p.payload).toEqual(points[i].payload);
    }
  });

  test('existing tenant-scoped deleteByDocument removes every batch, and only that document', async () => {
    const [docA, docB] = [crypto.randomUUID(), crypto.randomUUID()];
    const ORG_B = '0190a8d2-6f6e-7c3a-9b1e-2f4d5c6b7a99';
    await local.upsertPoints(collection, makePoints(230, { doc: docA }));
    await local.upsertPoints(collection, makePoints(30, { org: ORG_B, doc: docB }));
    expect(await countFor(ORG_A, docA)).toBe(230);
    // wrong tenant for the document: nothing deleted
    await local.deleteByDocument({ organizationId: ORG_B, documentId: docA, collectionName: collection });
    expect(await countFor(ORG_A, docA)).toBe(230);
    await local.deleteByDocument({ organizationId: ORG_A, documentId: docA, collectionName: collection });
    expect(await countFor(ORG_A, docA)).toBe(0);
    expect(await countFor(ORG_B, docB)).toBe(30);
  });
});
