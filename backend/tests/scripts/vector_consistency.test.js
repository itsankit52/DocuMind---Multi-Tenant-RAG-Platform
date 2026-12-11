/**
 * Audit DOC-05: scripts/check-vector-consistency.js compares id SETS, not counts — equal counts
 * with vectors keyed by the wrong chunk ids (a reprocess whose commit was lost) are reported.
 * Runs against the local test Qdrant.
 */
const crypto = require('crypto');
const env = require('../../src/config/env');
const qdrant = require('../../src/vector/qdrant.service');
const embeddingService = require('../../src/embeddings/embedding.service');
const { pointIdsOf, compareIds, parseArgs } = require('../../scripts/check-vector-consistency');

const org = crypto.randomUUID();
const otherOrg = crypto.randomUUID();
const doc = crypto.randomUUID();
const version = embeddingService.version;
const vector = () => Array.from({ length: embeddingService.dimension }, () => Math.random());
const point = (id, extra = {}) => ({
  id,
  vector: vector(),
  payload: { organization_id: org, document_id: doc, chunk_id: id, embedding_version: version, ...extra },
});

beforeAll(async () => {
  await qdrant.ensureCollection(env.QDRANT_COLLECTION, embeddingService.dimension, 'Cosine', { embeddingVersion: version });
});
afterAll(async () => {
  for (const organizationId of [org, otherOrg]) {
    await qdrant.deleteByDocument({ organizationId, documentId: doc, collectionName: env.QDRANT_COLLECTION });
  }
});

test('compareIds: equal counts but different ids is a mismatch', () => {
  expect(compareIds(['a', 'b'], ['a', 'b'])).toEqual({ missing: 0, extra: 0 });
  expect(compareIds(['a', 'b'], ['a', 'c'])).toEqual({ missing: 1, extra: 1 });
  expect(compareIds(['a', 'b'], [])).toEqual({ missing: 2, extra: 0 });
});

test('pointIdsOf pages through every point of the document, scoped to tenant and version', async () => {
  const ids = Array.from({ length: 1205 }, () => crypto.randomUUID());
  await qdrant.upsertPoints(env.QDRANT_COLLECTION, ids.map(id => point(id)));
  await qdrant.upsertPoints(env.QDRANT_COLLECTION, [
    point(crypto.randomUUID(), { organization_id: otherOrg }), // another tenant
    point(crypto.randomUUID(), { embedding_version: 'old-model' }), // another version
  ]);
  const found = await pointIdsOf(qdrant, env.QDRANT_COLLECTION, org, doc, version);
  expect(found.slice().sort()).toEqual(ids.slice().sort());
  expect(compareIds(ids, found)).toEqual({ missing: 0, extra: 0 });
});

test('arguments are validated', () => {
  expect(parseArgs([])).toEqual({ limit: 1000 });
  expect(() => parseArgs(['--org', 'x'])).toThrow(/organization id/);
  expect(() => parseArgs(['--bogus'])).toThrow(/Unknown argument/);
});
