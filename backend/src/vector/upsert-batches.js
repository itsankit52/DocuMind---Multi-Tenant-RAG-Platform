/**
 * Bounded Qdrant upsert batches (Performance Phase 2, P1-5).
 *
 * A document's points used to go to Qdrant in one PUT whose JSON body grows with the chunk count
 * (~17 KB per 768-dimension point, so tens of MB near MAX_CHUNKS_PER_DOCUMENT), above Qdrant's
 * default request limit (service.max_request_size_mb = 32). This module splits the points into
 * request bodies bounded by the ACTUAL serialized size in bytes, with a point-count cap on top.
 *
 * - Each point is serialized exactly once, as `{"id","vector","payload"}` in that key order (the
 *   shape the single request used).
 * - Phase 4.5 (P2): each vector component is written as the shortest decimal that converts to the
 *   same float32. Qdrant stores vectors as float32, so the stored values are identical, but the
 *   body is about a third smaller: Workers AI returns float32 values printed with ~17.6 digits.
 * - Body size = envelope `{"points":[` + `]}` + point JSON bytes (UTF-8, after JSON escaping)
 *   + one comma between points. Computed exactly, not estimated from the point count.
 * - Batches are produced lazily (generator), so only one batch body is held in memory at a time.
 * - Input order is preserved; every point appears in exactly one batch.
 * - A single point that cannot fit the byte budget on its own is a permanent error (the same
 *   input always fails), raised when that point is reached.
 */

/**
 * Shortest decimal that converts back to the same float32 as `x` (Math.fround). Non-finite values
 * are returned unchanged (rejected by point validation before serialization).
 */
function float32Shortest(x) {
  if (!Number.isFinite(x)) return x;
  const f = Math.fround(x);
  if (f === 0) return 0;
  for (let p = 6; p < 9; p++) {
    const candidate = Number(f.toPrecision(p));
    if (Math.fround(candidate) === f) return candidate;
  }
  return Number(f.toPrecision(9)); // 9 significant digits always round-trip a float32
}

/** One point as request JSON: `{"id","vector","payload"}`, vector in float32-shortest form. */
function serializePoint(p) {
  const v = p.vector; // read once (points may be lazy/proxied)
  const vector = Array.isArray(v) || ArrayBuffer.isView(v) ? Array.from(v, float32Shortest) : v;
  return JSON.stringify({ id: p.id, vector, payload: p.payload });
}

const BODY_PREFIX = '{"points":[';
const BODY_SUFFIX = ']}';
const ENVELOPE_BYTES = Buffer.byteLength(BODY_PREFIX) + Buffer.byteLength(BODY_SUFFIX); // 13

// Default budget: 4 MiB per request, 8x below Qdrant's default 32 MB server limit, leaving
// headroom for any proxy in front of a managed cluster whose own limit cannot be read from here.
const DEFAULT_MAX_BATCH_BYTES = 4 * 1024 * 1024;
// About 250 typical 768-dimension points fit 4 MiB; the count cap also bounds per-request work
// for unusually small points.
const DEFAULT_MAX_BATCH_POINTS = 256;

const MIN_MAX_BATCH_BYTES = 1024;
const MAX_MAX_BATCH_BYTES = 16 * 1024 * 1024; // keep at least 2x headroom below 32 MB
const MAX_MAX_BATCH_POINTS = 10000;

/**
 * Validate and normalise the limits. Undefined values take the defaults; anything else must be an
 * integer in range, otherwise a RangeError is thrown (never silently clamped).
 * @param {{ maxBytes?: number, maxPoints?: number }} [limits]
 */
function resolveBatchLimits({ maxBytes, maxPoints } = {}) {
  const bytes = maxBytes === undefined ? DEFAULT_MAX_BATCH_BYTES : maxBytes;
  const points = maxPoints === undefined ? DEFAULT_MAX_BATCH_POINTS : maxPoints;
  if (!Number.isInteger(bytes) || bytes < MIN_MAX_BATCH_BYTES || bytes > MAX_MAX_BATCH_BYTES) {
    throw new RangeError(`Qdrant upsert batch byte budget must be an integer from ${MIN_MAX_BATCH_BYTES} to ${MAX_MAX_BATCH_BYTES} bytes.`);
  }
  if (!Number.isInteger(points) || points < 1 || points > MAX_MAX_BATCH_POINTS) {
    throw new RangeError(`Qdrant upsert batch point limit must be an integer from 1 to ${MAX_MAX_BATCH_POINTS}.`);
  }
  return Object.freeze({ maxBytes: bytes, maxPoints: points });
}

function oversizedPointError(point, size, maxBytes) {
  const err = new Error(
    `Qdrant point ${point.id} serializes to ${size + ENVELOPE_BYTES} bytes as a request, above the ${maxBytes}-byte upsert batch budget.`,
  );
  err.name = 'OversizedPointError';
  err.permanent = true;
  return err;
}

/**
 * Yield request batches in input order: `{ body, bytes, count, firstIndex }`, where `bytes` is
 * the exact UTF-8 length of `body`.
 * @param {Array<{id: string, vector: number[], payload: object}>} points
 * @param {{ maxBytes?: number, maxPoints?: number }} [limits]
 */
function* iterateUpsertBatches(points, limits) {
  const { maxBytes, maxPoints } = resolveBatchLimits(limits);
  let parts = [];
  let bytes = ENVELOPE_BYTES;
  let firstIndex = 0;

  const flush = () => {
    const batch = { body: BODY_PREFIX + parts.join(',') + BODY_SUFFIX, bytes, count: parts.length, firstIndex };
    parts = [];
    bytes = ENVELOPE_BYTES;
    return batch;
  };

  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const json = serializePoint(p);
    const size = Buffer.byteLength(json, 'utf8');
    if (ENVELOPE_BYTES + size > maxBytes) throw oversizedPointError(p, size, maxBytes);

    if (parts.length > 0 && (parts.length >= maxPoints || bytes + 1 + size > maxBytes)) {
      yield flush();
    }
    if (parts.length === 0) firstIndex = i;
    bytes += (parts.length > 0 ? 1 : 0) + size;
    parts.push(json);
  }
  if (parts.length > 0) yield flush();
}

module.exports = {
  iterateUpsertBatches,
  serializePoint,
  float32Shortest,
  resolveBatchLimits,
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_MAX_BATCH_POINTS,
  MIN_MAX_BATCH_BYTES,
  MAX_MAX_BATCH_BYTES,
  MAX_MAX_BATCH_POINTS,
  ENVELOPE_BYTES,
};
