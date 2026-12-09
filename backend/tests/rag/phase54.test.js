/**
 * Phase 5.4 — RAG: per-question document scope (documentIds) at the API boundary, and
 * de-duplicated context. Retrieval quality with a scope is measured in rag_eval.test.js.
 * Real API, PostgreSQL (documind_test) and Redis DB 15.
 */
const supertest = require('supertest');
const app = require('../../src/app');
const { pool } = require('../../src/db');
const contextService = require('../../src/rag/context.service');
const { getRedisClient } = require('../../src/middleware/rate-limiter');
const h = require('../streaming/stream.helpers');

let org;
const send = (method, url, body) => supertest(app)[method](url)
  .set('Authorization', `Bearer ${org.users.member.token}`).set('X-Organization-Id', org.orgId).send(body);

async function clearLimits() {
  const redis = getRedisClient();
  if (!redis.isOpen) await redis.connect();
  const keys = [];
  for await (const k of redis.scanIterator({ MATCH: 'ratelimit:*', COUNT: 100 })) keys.push(...[].concat(k));
  if (keys.length) await redis.del(keys);
}

beforeAll(async () => {
  await h.truncateAll();
  org = await h.createOrgWithUsers('p54', ['admin', 'member']);
});
beforeEach(clearLimits);
afterAll(async () => {
  await clearLimits();
  await h.truncateAll();
  await pool.end();
});

describe('context de-duplication', () => {
  const chunk = (id, content, score) => ({ chunkId: id, documentId: `d-${id}`, documentName: `${id}.pdf`, chunkIndex: 0, content, score });

  test('identical passages (ignoring case and spacing) are sent once; the best-scoring copy is kept', () => {
    const { contextText, sources } = contextService.buildContext([
      chunk('a', 'The budget is 40 million.', 0.9),
      chunk('b', 'the  budget is\n40 million.', 0.8),
      chunk('c', 'Retention is 30 days.', 0.7),
    ]);
    expect(sources.map(s => [s.chunkId, s.sourceNumber])).toEqual([['a', 1], ['c', 2]]);
    expect(contextText).toContain('[DOCUMENT SOURCE 2]');
    expect(contextText).not.toContain('[DOCUMENT SOURCE 3]');
  });
});

describe('documentIds at the API boundary', () => {
  const bad = [['not-a-uuid'], 'x', [42]];

  test('POST /api/rag/query rejects an invalid scope with 400', async () => {
    for (const documentIds of bad) {
      const res = await send('post', '/api/rag/query', { question: 'What is the budget?', documentIds });
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/documentIds/);
    }
  });

  test('chat (plain and streaming) rejects an invalid scope before storing the message', async () => {
    const conv = await send('post', '/api/conversations', { title: 'scope' });
    expect(conv.status).toBe(201);
    const id = conv.body.data.conversation.id;
    for (const path of [`/api/conversations/${id}/messages`, `/api/conversations/${id}/messages/stream`]) {
      const res = await send('post', path, { content: 'What is the budget?', documentIds: ['nope'] });
      expect(res.status).toBe(400);
    }
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1', [id]);
    expect(rows[0].n).toBe(0);
  });

  test('a valid scope with no matching documents gets the no-context answer, not an error', async () => {
    const res = await send('post', '/api/rag/query', {
      question: 'What is the budget?', documentIds: ['00000000-0000-4000-8000-000000000001'],
    });
    expect([200, 503]).toContain(res.status); // 503 only if the embedding provider is unavailable
    if (res.status === 200) expect(res.body.data.sources).toEqual([]);
  });
});
