/**
 * Performance Phase 3, Step 3.5 — repeatable retrieval evaluation (tests/fixtures/rag-eval.dataset.js).
 * Measures, per question: rank of the ground-truth chunk (Recall@1/@3/@5, MRR), citation
 * correctness (every retrieved chunk belongs to an uploaded document of the asking tenant),
 * cross-tenant leakage, duplicate chunks, and retrieval latency. Prints one EVAL line with the
 * numbers. Offline (default) the embeddings are the fake provider's hashed bag-of-words vectors,
 * so the scores are a lexical proxy; with CLOUDFLARE_LIVE_TESTS=1 the same test runs on the real
 * model. Thresholds below are regression floors, not quality claims.
 * Runs against documind_test, local MinIO/Qdrant.
 */
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const retrievalService = require('../../src/rag/retrieval.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const DocumentProcessor = require('../../src/workers/processor');
const { createTestPdf } = require('../fixtures/document.fixtures');
const { documents, questions } = require('../fixtures/rag-eval.dataset');
const h = require('../streaming/stream.helpers');

const K = env.RAG_TOP_K || 5;
let A;
let B;
const docIds = new Map(); // file -> document id (tenant A)
let report;
let bDocId;

beforeAll(async () => {
  await h.truncateAll();
  A = await h.createOrgWithUsers('eval-a', ['admin']);
  B = await h.createOrgWithUsers('eval-b', ['admin']);
  const processor = new DocumentProcessor('eval-worker');
  for (const d of documents) {
    const doc = await h.uploadAndProcess({ token: A.users.admin.token, orgId: A.orgId, processor, filename: d.file, pdf: await createTestPdf(d.pages) });
    docIds.set(d.file, doc.id);
  }
  // Tenant B holds look-alike documents with different answers: they must never surface for A.
  ({ id: bDocId } = await h.uploadAndProcess({
    token: B.users.admin.token, orgId: B.orgId, processor, filename: 'b-projects.pdf',
    pdf: await createTestPdf(['Project register. The approved budget for the Kestrel project is 77 million dollars in tenant B.',
      'Security policy. The backup retention period is seven days in tenant B.']),
  }));

  const rows = [];
  for (const item of questions) {
    const t0 = process.hrtime.bigint();
    const chunks = await retrievalService.retrieveContext({ organizationId: A.orgId, question: item.q, topK: K });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const rank = chunks.findIndex(c => c.content.includes(item.expect)) + 1; // 0 = not found
    rows.push({
      q: item.q, rank, ms, n: chunks.length,
      rightDocAtRank: rank > 0 && chunks[rank - 1].documentId === docIds.get(item.file),
      foreign: chunks.filter(c => c.organizationId !== A.orgId || ![...docIds.values()].includes(c.documentId)).length,
      leakedB: chunks.filter(c => /tenant B/.test(c.content)).length,
      duplicates: chunks.length - new Set(chunks.map(c => c.chunkId)).size,
    });
  }
  const recallAt = k => rows.filter(r => r.rank > 0 && r.rank <= k).length / rows.length;
  const sorted = rows.map(r => r.ms).sort((a, b) => a - b);
  report = {
    mode: process.env.CLOUDFLARE_LIVE_TESTS === '1' ? 'live-embeddings' : 'offline-lexical-proxy',
    questions: rows.length, k: K,
    recallAt1: +recallAt(1).toFixed(3), recallAt3: +recallAt(3).toFixed(3), recallAtK: +recallAt(K).toFixed(3),
    mrr: +(rows.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / rows.length).toFixed(3),
    citationAttributionCorrect: rows.filter(r => r.rank > 0).every(r => r.rightDocAtRank),
    foreignChunks: rows.reduce((s, r) => s + r.foreign, 0),
    crossTenantLeaks: rows.reduce((s, r) => s + r.leakedB, 0),
    duplicateChunks: rows.reduce((s, r) => s + r.duplicates, 0),
    retrievalMs: { median: +sorted[Math.floor(sorted.length / 2)].toFixed(1), max: +sorted[sorted.length - 1].toFixed(1) },
    misses: rows.filter(r => r.rank === 0 || r.rank > K).map(r => r.q),
  };

  // Phase 5.4: the same questions scoped to the ground-truth document (documentIds)
  const scoped = [];
  for (const item of questions) {
    const target = docIds.get(item.file);
    const chunks = await retrievalService.retrieveContext({ organizationId: A.orgId, question: item.q, topK: K, documentIds: [target] });
    const rank = chunks.findIndex(c => c.content.includes(item.expect)) + 1;
    scoped.push({ rank, outside: chunks.filter(c => c.documentId !== target).length });
  }
  report.scoped = {
    recallAtK: +(scoped.filter(r => r.rank > 0 && r.rank <= K).length / scoped.length).toFixed(3),
    mrr: +(scoped.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / scoped.length).toFixed(3),
    chunksOutsideScope: scoped.reduce((s, r) => s + r.outside, 0),
  };
  // Scoping A's question to B's document must return nothing (RLS + organization filter)
  report.scoped.foreignScopeHits = (await retrievalService.retrieveContext({
    organizationId: A.orgId, question: questions[0].q, topK: K, documentIds: [bDocId] })).length;
  // eslint-disable-next-line no-console
  console.log(`EVAL ${JSON.stringify(report)}`);
}, 240000);

afterAll(async () => {
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

test('no cross-tenant chunk, no foreign document, no duplicate chunk in any result', () => {
  expect(report.crossTenantLeaks).toBe(0);
  expect(report.foreignChunks).toBe(0);
  expect(report.duplicateChunks).toBe(0);
});

test('every found answer is attributed to the right document', () => {
  expect(report.citationAttributionCorrect).toBe(true);
});

test(`ground-truth chunk is within the top ${K} for at least 90 % of questions (regression floor)`, () => {
  expect(report.recallAtK).toBeGreaterThanOrEqual(0.9);
});

describe('Phase 5.4: questions scoped to selected documents', () => {
  test('only chunks of the selected documents are returned', () => {
    expect(report.scoped.chunksOutsideScope).toBe(0);
  });

  test('scoping never lowers recall or MRR compared with the whole organization', () => {
    expect(report.scoped.recallAtK).toBeGreaterThanOrEqual(report.recallAtK);
    expect(report.scoped.mrr).toBeGreaterThanOrEqual(report.mrr);
  });

  test('another organization\'s document id matches nothing', () => {
    expect(report.scoped.foreignScopeHits).toBe(0);
  });

  test('invalid scopes are rejected before any search', async () => {
    for (const bad of ['x', [1], ['not-a-uuid'], Array.from({ length: 21 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)]) {
      await expect(retrievalService.retrieveContext({ organizationId: A.orgId, question: 'budget', documentIds: bad }))
        .rejects.toMatchObject({ statusCode: 400 });
    }
  });
});
