/**
 * Phase 4.5 (P2) — compact vector encoding for Qdrant upserts.
 * Each vector component is sent as the shortest decimal that converts to the same float32.
 *  - pure: exact float32 round-trip (edge values + random bit patterns), size reduction on
 *    Workers-AI-like values, the batch byte budget still exact;
 *  - real local Qdrant (test stack): the SAME vector written with the old full-precision body and
 *    with the new compact body is stored identically and scores identically in search.
 */
const crypto = require('crypto');
const env = require('../../src/config/env');
const qdrantService = require('../../src/vector/qdrant.service');
const { float32Shortest, serializePoint, iterateUpsertBatches } = require('../../src/vector/upsert-batches');

const roundTrips = (x) => Math.fround(float32Shortest(x)) === Math.fround(x);

/** A unit 768-d vector of float32 values, like bge-base-en-v1.5 output. */
function modelLikeVector(seed = 1) {
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648 - 0.5; };
  const raw = Array.from({ length: 768 }, rnd);
  const norm = Math.hypot(...raw);
  return raw.map((x) => Math.fround(x / norm));
}

describe('float32Shortest (pure)', () => {
  test('edge values round-trip to the same float32', () => {
    const values = [0, -0, 1, -1, 0.1, 1 / 3, 1e-45, -1e-45, 1.1754943508222875e-38, 3.4028234663852886e38,
      -3.4028234663852886e38, Math.fround(0.0123456789), 123456.789, -2.5e-12];
    for (const v of values) expect(roundTrips(v)).toBe(true);
    expect(float32Shortest(0)).toBe(0);
    expect(Object.is(float32Shortest(-0), 0)).toBe(true); // -0 and 0 are the same value for search
  });

  test('100,000 random float32 bit patterns all round-trip exactly', () => {
    const buf = new Float32Array(1);
    const bits = new Uint32Array(buf.buffer);
    let checked = 0;
    let seed = 42;
    for (let i = 0; i < 100000; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      bits[0] = seed;
      const x = buf[0];
      if (!Number.isFinite(x)) continue;
      checked += 1;
      expect(Math.fround(float32Shortest(x))).toBe(x);
    }
    expect(checked).toBeGreaterThan(99000);
  });

  test('doubles that are not float32 map to the float32 Qdrant would store', () => {
    for (const v of [0.1, Math.PI, -Math.E / 100, 1e-7 / 3]) {
      expect(Math.fround(float32Shortest(v))).toBe(Math.fround(v));
    }
  });

  test('non-finite values pass through unchanged (point validation rejects them elsewhere)', () => {
    expect(Number.isNaN(float32Shortest(NaN))).toBe(true);
    expect(float32Shortest(Infinity)).toBe(Infinity);
  });

  test('a model-like 768-d point is at least 30% smaller; the batch byte count stays exact', () => {
    const vector = modelLikeVector(7);
    const payload = { organization_id: crypto.randomUUID(), document_id: crypto.randomUUID(), chunk_id: crypto.randomUUID(), embedding_version: 'm#cls' };
    const p = { id: payload.chunk_id, vector, payload };
    const before = JSON.stringify({ id: p.id, vector: p.vector, payload: p.payload }).length;
    const after = serializePoint(p).length;
    expect(after).toBeLessThan(before * 0.7);
    const [batch] = [...iterateUpsertBatches([p])];
    expect(Buffer.byteLength(batch.body, 'utf8')).toBe(batch.bytes);
    const sent = JSON.parse(batch.body).points[0].vector;
    sent.forEach((v, k) => expect(Math.fround(v)).toBe(vector[k]));
  });
});

describe('real local Qdrant: stored vectors are identical (test stack)', () => {
  const collection = `documind_test_f32_${crypto.randomBytes(4).toString('hex')}`;
  const base = env.QDRANT_URL.replace(/\/+$/, '');
  const headers = { 'Content-Type': 'application/json', ...(env.QDRANT_API_KEY ? { 'api-key': env.QDRANT_API_KEY } : {}) };
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
    const json = await res.json();
    if (!res.ok) throw new Error(`Qdrant ${method} ${path} -> ${res.status}`);
    return json.result;
  };

  beforeAll(async () => {
    if (!/test/i.test(collection)) throw new Error('refusing a non-test collection');
    await call('PUT', `/collections/${collection}`, { vectors: { size: 768, distance: 'Cosine' } });
  });

  afterAll(async () => {
    await call('DELETE', `/collections/${collection}`).catch(() => {});
    await qdrantService.close().catch(() => {});
  });

  test('old full-precision body vs new compact body: same stored vector, same search score', async () => {
    const org = crypto.randomUUID();
    const doc = crypto.randomUUID();
    const vector = modelLikeVector(11);
    const oldId = crypto.randomUUID();
    const newId = crypto.randomUUID();
    const payload = (id) => ({ organization_id: org, document_id: doc, chunk_id: id, embedding_version: 'm#cls' });

    // Old encoding: the exact body the previous code sent (full JS number precision)
    const oldBody = JSON.stringify({ points: [{ id: oldId, vector, payload: payload(oldId) }] });
    await call('PUT', `/collections/${collection}/points?wait=true`, oldBody);
    // New encoding: through the production upsert path
    const sent = await qdrantService.upsertPoints(collection, [{ id: newId, vector, payload: payload(newId) }]);
    expect(sent.bytes).toBeLessThan(Buffer.byteLength(oldBody) * 0.75);

    const points = await call('POST', `/collections/${collection}/points`, { ids: [oldId, newId], with_vector: true });
    const byId = Object.fromEntries(points.map((p) => [p.id, p.vector]));
    expect(byId[newId]).toHaveLength(768);
    expect(byId[newId]).toEqual(byId[oldId]); // bit-for-bit the same stored float32 values

    const hits = await call('POST', `/collections/${collection}/points/search`, {
      vector, limit: 2, filter: { must: [{ key: 'organization_id', match: { value: org } }] },
    });
    expect(hits).toHaveLength(2);
    expect(hits[0].score).toBe(hits[1].score);
  });
});
