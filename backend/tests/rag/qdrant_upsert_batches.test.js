/**
 * P1-5 batch builder (src/vector/upsert-batches.js): pure tests, no network or database.
 * Every batch body must parse back to exactly the input points, in order, and its byte size must
 * be the exact UTF-8 length of the body and within the budget.
 */
const crypto = require('crypto');
const {
  iterateUpsertBatches, resolveBatchLimits, ENVELOPE_BYTES, serializePoint, float32Shortest,
  DEFAULT_MAX_BATCH_BYTES, DEFAULT_MAX_BATCH_POINTS, MAX_MAX_BATCH_BYTES, MAX_MAX_BATCH_POINTS,
} = require('../../src/vector/upsert-batches');

const ORG = '0190a8d2-6f6e-7c3a-9b1e-2f4d5c6b7a81';
const DOC = '0190a8d2-6f6e-7c3a-9b1e-2f4d5c6b7a82';

function point(i, { dim = 8, extra = {} } = {}) {
  const id = crypto.randomUUID();
  return {
    id,
    vector: Array.from({ length: dim }, (_, k) => Math.fround(Math.sin(i * 31 + k)) / 3),
    payload: { organization_id: ORG, document_id: DOC, chunk_id: id, chunk_index: i, ...extra },
  };
}
const pointBytes = p => Buffer.byteLength(serializePoint(p), 'utf8');
/** A point as it is sent: same shape, each vector value in float32-shortest form (Phase 4.5 P2). */
const asSent = p => ({ id: p.id, vector: p.vector.map(float32Shortest), payload: p.payload });
const all = (points, limits) => [...iterateUpsertBatches(points, limits)];

/** Every invariant of a batch split, checked against the input. */
function expectFaithful(points, batches, { maxBytes, maxPoints }) {
  const seen = [];
  let expectedFirst = 0;
  for (const b of batches) {
    expect(Buffer.byteLength(b.body, 'utf8')).toBe(b.bytes); // exact, not estimated
    expect(b.bytes).toBeLessThanOrEqual(maxBytes);
    expect(b.count).toBeGreaterThan(0);
    expect(b.count).toBeLessThanOrEqual(maxPoints);
    expect(b.firstIndex).toBe(expectedFirst);
    const parsed = JSON.parse(b.body);
    expect(Object.keys(parsed)).toEqual(['points']);
    expect(parsed.points).toHaveLength(b.count);
    seen.push(...parsed.points);
    expectedFirst += b.count;
  }
  // No missing, duplicated or reordered points; structure, ids, vectors and payloads unchanged
  expect(seen).toEqual(points.map(asSent));
  // The invariant that matters: Qdrant stores float32, and the stored values are unchanged
  seen.forEach((p, i) => p.vector.forEach((v, k) => expect(Math.fround(v)).toBe(Math.fround(points[i].vector[k]))));
  expect(new Set(seen.map(p => p.id)).size).toBe(points.length);
}

describe('resolveBatchLimits', () => {
  test('defaults: 4 MiB and 256 points', () => {
    expect(resolveBatchLimits()).toEqual({ maxBytes: 4 * 1024 * 1024, maxPoints: 256 });
    expect(DEFAULT_MAX_BATCH_BYTES).toBe(4194304);
    expect(DEFAULT_MAX_BATCH_POINTS).toBe(256);
  });

  test.each([
    [{ maxBytes: 0 }], [{ maxBytes: -1 }], [{ maxBytes: 1023 }], [{ maxBytes: 1.5e6 + 0.5 }],
    [{ maxBytes: MAX_MAX_BATCH_BYTES + 1 }], [{ maxBytes: '4194304' }], [{ maxBytes: NaN }], [{ maxBytes: null }],
    [{ maxPoints: 0 }], [{ maxPoints: -5 }], [{ maxPoints: 2.5 }], [{ maxPoints: MAX_MAX_BATCH_POINTS + 1 }],
    [{ maxPoints: '256' }], [{ maxPoints: Infinity }],
  ])('invalid configuration %p is rejected, not clamped', (limits) => {
    expect(() => resolveBatchLimits(limits)).toThrow(RangeError);
    expect(() => all([point(0)], limits)).toThrow(RangeError);
  });

  test('a service constructed with an invalid limit fails at construction', () => {
    const QdrantService = require('../../src/vector/qdrant.service').constructor;
    expect(() => new QdrantService({ upsertBatchMaxBytes: 10 })).toThrow(RangeError);
    expect(() => new QdrantService({ upsertBatchMaxPoints: 0 })).toThrow(RangeError);
    expect(new QdrantService({ upsertBatchMaxPoints: 7 }).upsertBatchLimits).toEqual({ maxBytes: DEFAULT_MAX_BATCH_BYTES, maxPoints: 7 });
  });
});

describe('iterateUpsertBatches', () => {
  test('empty input: no batches', () => {
    expect(all([])).toEqual([]);
  });

  test('one point: one batch, same body shape as the former single request (compact vector)', () => {
    const p = point(0, { dim: 768 });
    const [b, ...rest] = all([p]);
    expect(rest).toEqual([]);
    expect(b.body).toBe(JSON.stringify({ points: [asSent(p)] }));
    expect(b.count).toBe(1);
  });

  test('points fitting one batch: one body, equal to JSON.stringify of all points as sent', () => {
    const points = Array.from({ length: 25 }, (_, i) => point(i, { dim: 768 }));
    const batches = all(points);
    expect(batches).toHaveLength(1);
    expect(batches[0].body).toBe(JSON.stringify({ points: points.map(asSent) }));
    expectFaithful(points, batches, resolveBatchLimits());
  });

  test('points requiring multiple batches (byte-bound)', () => {
    const points = Array.from({ length: 600 }, (_, i) => point(i, { dim: 768 }));
    const limits = resolveBatchLimits({ maxBytes: 1024 * 1024, maxPoints: 10000 });
    const batches = all(points, limits);
    expect(batches.length).toBeGreaterThan(5);
    expectFaithful(points, batches, limits);
    // byte-bound: every batch but the last could not take its successor
    for (let i = 0; i < batches.length - 1; i++) {
      expect(batches[i].bytes + 1 + pointBytes(points[batches[i + 1].firstIndex])).toBeGreaterThan(limits.maxBytes);
    }
  });

  test('exact size boundary: a batch of exactly maxBytes is allowed; one byte less splits it', () => {
    // dim 24: three points stay above the 1 KiB floor with the compact float32 encoding (P2)
    const points = [point(0, { dim: 24 }), point(1, { dim: 24 }), point(2, { dim: 24 })];
    const exact = ENVELOPE_BYTES + points.reduce((s, p) => s + pointBytes(p), 0) + (points.length - 1);
    expect(exact).toBeGreaterThanOrEqual(1024);
    const fits = all(points, { maxBytes: exact });
    expect(fits).toHaveLength(1);
    expect(fits[0].bytes).toBe(exact);
    const split = all(points, { maxBytes: exact - 1 });
    expect(split.map(b => b.count)).toEqual([2, 1]);
    expectFaithful(points, split, { maxBytes: exact - 1, maxPoints: 256 });
  });

  test('a single point larger than the budget is a permanent error naming the point', () => {
    const big = point(0, { dim: 768 }); // ~17 KB
    let caught;
    try { all([big], { maxBytes: 4096 }); } catch (err) { caught = err; }
    expect(caught).toMatchObject({ name: 'OversizedPointError', permanent: true });
    expect(caught.message).toContain(big.id);
    // Raised as soon as the oversized point is reached, before the pending batch is flushed:
    // completed batches before it are yielded, the pending one and everything after are not.
    const [a, b] = [point(1), point(2)];
    const it = iterateUpsertBatches([a, b, big], { maxBytes: 4096, maxPoints: 1 });
    expect(JSON.parse(it.next().value.body).points[0].id).toBe(a.id);
    expect(() => it.next()).toThrow(/above the 4096-byte/);
  });

  test('variable payload sizes: byte-bound, never count-bound', () => {
    const points = Array.from({ length: 300 }, (_, i) => point(i, { dim: 16, extra: { note: 'x'.repeat((i * 37) % 900) } }));
    const limits = resolveBatchLimits({ maxBytes: 8192, maxPoints: 10000 });
    const batches = all(points, limits);
    expectFaithful(points, batches, limits);
    expect(new Set(batches.map(b => b.count)).size).toBeGreaterThan(1); // counts vary with sizes
  });

  test('variable vector lengths and number formats (no assumed per-point size)', () => {
    const points = Array.from({ length: 200 }, (_, i) => {
      const p = point(i, { dim: 1 + (i % 50) });
      p.vector = p.vector.map((v, k) => (k % 3 === 0 ? 0 : k % 3 === 1 ? v : v * 1e-7));
      return p;
    });
    const limits = resolveBatchLimits({ maxBytes: 4096, maxPoints: 10000 });
    expectFaithful(points, all(points, limits), limits);
  });

  test('Unicode payload values are measured in UTF-8 bytes, not characters', () => {
    const text = 'नमस्ते 世界 😀 café';
    const points = Array.from({ length: 120 }, (_, i) => point(i, { extra: { title: text.repeat(1 + (i % 5)) } }));
    const limits = resolveBatchLimits({ maxBytes: 4096, maxPoints: 10000 });
    const batches = all(points, limits);
    expectFaithful(points, batches, limits);
    expect(batches.some(b => b.body.length < b.bytes)).toBe(true); // UTF-16 length would undercount
    expect(JSON.parse(batches[0].body).points[0].payload.title).toBe(text);
  });

  test('JSON escaping overhead (quotes, backslashes, control characters) is counted', () => {
    const nasty = '"quoted" \\back\\slash\\ \n\t\u0001 </script>';
    const points = Array.from({ length: 150 }, (_, i) => point(i, { extra: { raw: nasty.repeat(1 + (i % 7)) } }));
    const limits = resolveBatchLimits({ maxBytes: 3000, maxPoints: 10000 });
    const batches = all(points, limits);
    expectFaithful(points, batches, limits);
    for (const b of batches) expect(b.bytes).toBeGreaterThan(ENVELOPE_BYTES + b.count * nasty.length);
  });

  test('maximum point count per batch', () => {
    const points = Array.from({ length: 1000 }, (_, i) => point(i, { dim: 2 }));
    const limits = resolveBatchLimits({ maxBytes: MAX_MAX_BATCH_BYTES, maxPoints: 256 });
    const batches = all(points, limits);
    expect(batches.map(b => b.count)).toEqual([256, 256, 256, 232]);
    expectFaithful(points, batches, limits);
  });

  test('variable point counts: 1..N points, every split faithful', () => {
    for (const n of [1, 2, 3, 7, 64, 255, 256, 257, 511, 513]) {
      const points = Array.from({ length: n }, (_, i) => point(i, { dim: 4 }));
      const limits = resolveBatchLimits({ maxBytes: 16384, maxPoints: 64 });
      expectFaithful(points, all(points, limits), limits);
    }
  });

  test('order and uniqueness across a 5,000-point, 768-dimension document (default limits)', () => {
    const points = Array.from({ length: 5000 }, (_, i) => point(i, { dim: 768 }));
    const limits = resolveBatchLimits();
    const batches = all(points, limits);
    expectFaithful(points, batches, limits);
    expect(batches.length).toBeGreaterThanOrEqual(Math.ceil(5000 / 256));
    expect(Math.max(...batches.map(b => b.bytes))).toBeLessThanOrEqual(4 * 1024 * 1024);
  });

  test('lazy: a batch is built only when requested', () => {
    let reads = 0;
    const points = Array.from({ length: 10 }, (_, i) => point(i));
    const watched = points.map(p => new Proxy(p, { get: (t, k) => { if (k === 'vector') reads += 1; return t[k]; } }));
    const it = iterateUpsertBatches(watched, { maxPoints: 2 });
    expect(reads).toBe(0);
    it.next();
    expect(reads).toBe(3); // the 2 points of batch 1, plus the first point of batch 2 (serialized once, carried over)
  });
});
