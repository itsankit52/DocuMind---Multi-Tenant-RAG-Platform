/**
 * Performance Phase 3, Step 3.4 — retrieval asks Qdrant for ids and scores only (with_payload:
 * false). Pins that results, scores, citations and tenant isolation are unchanged: content and
 * metadata come from the PostgreSQL cross-check under RLS, never from the Qdrant payload.
 * Runs against documind_test, local MinIO/Qdrant and the fake Cloudflare provider.
 */
const { pool } = require('../../src/db');
const qdrantService = require('../../src/vector/qdrant.service');
const retrievalService = require('../../src/rag/retrieval.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const DocumentProcessor = require('../../src/workers/processor');
const { createTestPdf } = require('../fixtures/document.fixtures');
const h = require('../streaming/stream.helpers');

let A;
let B;
let docA;

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('p34-a', ['admin']);
  B = await h.createOrgWithUsers('p34-b', ['admin']);
  const processor = new DocumentProcessor('p34-worker');
  docA = await h.uploadAndProcess({
    token: A.users.admin.token, orgId: A.orgId, processor, filename: 'kestrel.pdf',
    pdf: await createTestPdf(['The approved budget for the Kestrel project is 4.2 million dollars.', 'Kestrel launches in March.']),
  });
  await h.uploadAndProcess({
    token: B.users.admin.token, orgId: B.orgId, processor, filename: 'other.pdf',
    pdf: await createTestPdf(['The approved budget for the Kestrel project is 9.9 million dollars in tenant B.']),
  });
});

afterEach(() => { jest.restoreAllMocks(); });

afterAll(async () => {
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

/** Capture the JSON bodies sent to Qdrant's search endpoint. */
function captureSearchBodies() {
  const bodies = [];
  const real = qdrantService._request.bind(qdrantService);
  jest.spyOn(qdrantService, '_request').mockImplementation(async (url, opts = {}) => {
    const res = await real(url, opts);
    if (/\/points\/search$/.test(url)) bodies.push({ body: JSON.parse(opts.body), hits: res.result });
    return res;
  });
  return bodies;
}

test('the search request asks for no payload and no vectors; Qdrant returns ids and scores only', async () => {
  const bodies = captureSearchBodies();
  const chunks = await retrievalService.retrieveContext({ organizationId: A.orgId, question: 'What is the Kestrel budget?' });
  expect(bodies).toHaveLength(1);
  expect(bodies[0].body).toMatchObject({ with_payload: false, with_vector: false });
  expect(bodies[0].body.filter.must).toEqual(expect.arrayContaining([{ key: 'organization_id', match: { value: A.orgId } }]));
  expect(bodies[0].hits.length).toBeGreaterThan(0);
  for (const hit of bodies[0].hits) {
    expect(Object.keys(hit).sort()).toEqual(expect.arrayContaining(['id', 'score']));
    expect(hit.payload == null || Object.keys(hit.payload).length === 0).toBe(true);
  }
  expect(chunks.length).toBeGreaterThan(0);
});

test('results still carry content, document metadata and scores from PostgreSQL, tenant A only', async () => {
  const chunks = await retrievalService.retrieveContext({ organizationId: A.orgId, question: 'What is the Kestrel budget?' });
  expect(chunks.length).toBeGreaterThan(0);
  for (const c of chunks) {
    expect(c.documentId).toBe(docA.id);
    expect(typeof c.content).toBe('string');
    expect(c.content.length).toBeGreaterThan(0);
    expect(typeof c.score).toBe('number');
    expect(c.score).toBeGreaterThanOrEqual(0);
    expect(c.content).not.toMatch(/tenant B/);
  }
  const { rows } = await pool.query('SELECT id FROM document_chunks WHERE document_id = $1', [docA.id]);
  const ids = new Set(rows.map(r => r.id));
  for (const c of chunks) expect(ids.has(c.chunkId)).toBe(true);
});

test('tenant B never receives tenant A chunks', async () => {
  const chunks = await retrievalService.retrieveContext({ organizationId: B.orgId, question: 'What is the Kestrel budget?' });
  expect(chunks.length).toBeGreaterThan(0);
  for (const c of chunks) {
    expect(c.documentId).not.toBe(docA.id);
    expect(c.content).toMatch(/tenant B/);
  }
});
