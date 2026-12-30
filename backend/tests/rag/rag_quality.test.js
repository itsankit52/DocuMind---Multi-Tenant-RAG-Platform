/**
 * RAG quality evaluation (tests/fixtures/rag-quality.dataset.js), scored in two parts:
 *   search   is every needed passage retrieved, and how high does it rank?
 *   answers  is the answer correct, and are unanswerable questions declined?
 *
 * Default (npm test, CI): search only, on the fake provider's word-overlap embeddings. Those
 * numbers say nothing about real quality; the tests check the dataset and the scoring.
 *   CLOUDFLARE_LIVE_TESTS=1    real embedding model (about 100 neurons)
 *   RAG_QUALITY_ANSWERS=1      also generate and score all answers (about 2,000-4,000 neurons,
 *                              taken from the same daily allowance as the live site)
 *   RAG_QUALITY_OUT=<file>     write the full report as JSON
 * Runs against documind_test and the local MinIO/Qdrant.
 */
const fs = require('fs');
const { pool } = require('../../src/db');
const env = require('../../src/config/env');
const retrievalService = require('../../src/rag/retrieval.service');
const ragService = require('../../src/rag/rag.service');
const { rewriteFollowup } = require('../../src/rag/question-rewriter');
const chatService = require('../../src/conversations/chat.service');
const llmService = require('../../src/llm/llm.service');
const embeddingService = require('../../src/embeddings/embedding.service');
const rabbitmqService = require('../../src/queue/rabbitmq.service');
const DocumentProcessor = require('../../src/workers/processor');
const { createTestPdf } = require('../fixtures/document.fixtures');
const { documents, questions } = require('../fixtures/rag-quality.dataset');
const h = require('../streaming/stream.helpers');

const LIVE = process.env.CLOUDFLARE_LIVE_TESTS === '1';
const ANSWERS = process.env.RAG_QUALITY_ANSWERS === '1';
const K = env.RAG_TOP_K || 5;
const DEEP_K = 20; // what a reranker would get to choose from
const CONCURRENCY = 4;
const TYPES = ['direct', 'identifier', 'followup', 'newtopic', 'multi'];
// A refusal in other words. The app only recognises its fixed sentence (ragService.isNoAnswer).
const DECLINED_RE = /\b(do(es)? not|don't|doesn't|did not|is not|isn't|are not|no)\b[^.]{0,80}\b(contain|mention|provide|specif|include|state|list|information|cover|describe|found)/i;

const round = (n, d = 3) => (n === null ? null : +n.toFixed(d));
const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
const share = (rows, test) => round(mean(rows.map(r => (test(r) ? 1 : 0))));

/** Break long page text into lines so it fits a PDF page. */
const wrapLines = (text) => text.replace(/(.{1,88})(\s+|$)/g, '$1\n').trim();

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

/** Rank and score of each needed passage in `chunks` (rank 0 = not retrieved). */
function locate(evidence, chunks) {
  return evidence.map(([file, phrase]) => {
    const i = chunks.findIndex(c => c.documentName === file && c.content.includes(phrase));
    return { rank: i + 1, score: i < 0 ? null : chunks[i].score };
  });
}

const worstRank = (found) => (found.some(f => f.rank === 0) ? 0 : Math.max(...found.map(f => f.rank)));
const within = (k) => (r) => r.rank > 0 && r.rank <= k;

function scoreAnswer(item, answer) {
  const noAnswer = ragService.isNoAnswer(answer);
  if (item.type === 'unanswerable') {
    return { noAnswer, declined: noAnswer || DECLINED_RE.test(answer) };
  }
  return { noAnswer, correct: !noAnswer && item.answer.every(re => re.test(answer)) };
}

function searchSummary(rows) {
  return {
    questions: rows.length,
    recallAt1: share(rows.filter(r => r.needed === 1), within(1)),
    recallAtK: share(rows, within(K)),
    recallAt20: share(rows, within(DEEP_K)),
    mrr: round(mean(rows.map(r => (r.rank ? 1 / r.rank : 0)))),
  };
}

/** What a relevance cutoff would keep and drop, from the measured scores. */
function thresholdSweep(rows) {
  const answerable = rows.filter(r => r.type !== 'unanswerable' && within(K)(r));
  const unanswerable = rows.filter(r => r.type === 'unanswerable');
  return Array.from({ length: 11 }, (_, i) => round(0.4 + i * 0.04, 2)).map(t => ({
    threshold: t,
    answerableKept: share(answerable, r => r.lowestNeededScore >= t),
    unanswerableEmpty: share(unanswerable, r => r.topScore < t),
    chunksPerQuestion: round(mean(rows.map(r => r.scoresTopK.filter(s => s >= t).length)), 1),
  }));
}

const usage = { llmCalls: 0, promptTokens: 0, completionTokens: 0 };
let storedChunks;
let report;

beforeAll(async () => {
  await h.truncateAll();
  const org = await h.createOrgWithUsers('rag-quality', ['admin']);
  const { orgId } = org;
  const processor = new DocumentProcessor('rag-quality-worker');
  await mapLimit(documents, 3, async (d) => h.uploadAndProcess({
    token: org.users.admin.token, orgId, processor, filename: d.file, pdf: await createTestPdf(d.pages.map(wrapLines)),
  }));
  ({ rows: storedChunks } = await pool.query(
    `SELECT d.original_name AS "documentName", c.content FROM document_chunks c JOIN documents d ON d.id = c.document_id
      WHERE d.organization_id = $1`, [orgId],
  ));

  const run = llmService.client.run.bind(llmService.client);
  const spy = jest.spyOn(llmService.client, 'run').mockImplementation(async (...args) => {
    const result = await run(...args);
    usage.llmCalls += 1;
    usage.promptTokens += Number(result.usage && result.usage.prompt_tokens) || 0;
    usage.completionTokens += Number(result.usage && result.usage.completion_tokens) || 0;
    return result;
  });

  const search = (question) => retrievalService.retrieveContext({ organizationId: orgId, question, topK: DEEP_K });
  const rows = await mapLimit(questions, CONCURRENCY, async (item) => {
    const evidence = item.evidence || [];
    const history = (item.history || []).flatMap(([q, a], i) => [
      { id: `q${i}`, role: 'user', content: q },
      { id: `a${i}`, role: 'assistant', content: a, metadata: { replyTo: `q${i}` } },
    ]);
    const conversationContext = chatService._buildConversationContext(history, item.q);
    const stats = {};
    const searched = await rewriteFollowup({ question: item.q, conversationContext, stats }); // as the app does
    const chunks = await search(searched);
    const found = locate(evidence, chunks);
    const row = {
      type: item.type,
      q: item.q,
      needed: evidence.length,
      rank: evidence.length ? worstRank(found) : null,
      lowestNeededScore: evidence.length && found.every(f => f.rank) ? Math.min(...found.map(f => f.score)) : null,
      topScore: chunks.length ? chunks[0].score : 0,
      scoresTopK: chunks.slice(0, K).map(c => c.score),
    };
    if (history.length) Object.assign(row, { searched, rewrite: stats.rewrite, rewriteMs: stats.rewriteMs });
    if (item.standalone) row.standaloneRank = worstRank(locate(evidence, await search(item.standalone)));
    if (ANSWERS) {
      const { answer } = await ragService.answerQuestion({
        organizationId: orgId, question: item.q, conversationContext,
      });
      Object.assign(row, { answer }, scoreAnswer(item, answer));
    }
    return row;
  });
  spy.mockRestore();

  const answerable = rows.filter(r => r.type !== 'unanswerable');
  const unanswerable = rows.filter(r => r.type === 'unanswerable');
  const followups = rows.filter(r => r.type === 'followup');
  report = {
    createdAt: new Date().toISOString(),
    mode: LIVE ? 'live' : 'offline-word-overlap',
    settings: {
      embedding: embeddingService.version, llm: llmService.model, topK: K,
      scoreThreshold: env.RAG_SCORE_THRESHOLD, rewriteFollowups: env.RAG_REWRITE_FOLLOWUPS, chunkSize: env.CHUNK_SIZE, chunkOverlap: env.CHUNK_OVERLAP, chunks: storedChunks.length,
    },
    search: {
      all: searchSummary(answerable),
      ...Object.fromEntries(TYPES.map(t => [t, searchSummary(rows.filter(r => r.type === t))])),
      followupWrittenInFull: searchSummary(followups.map(r => ({ ...r, rank: r.standaloneRank }))),
    },
    thresholds: thresholdSweep(rows),
    ...(ANSWERS ? {
      answers: {
        correct: share(answerable, r => r.correct),
        byType: Object.fromEntries(TYPES.map(t => [t, share(rows.filter(r => r.type === t), r => r.correct)])),
        wronglyDeclined: share(answerable, r => r.noAnswer),
        unanswerableDeclined: share(unanswerable, r => r.declined),
        unanswerableExactSentence: share(unanswerable, r => r.noAnswer),
      },
      usage,
    } : {}),
    rows,
  };
  if (process.env.RAG_QUALITY_OUT) fs.writeFileSync(process.env.RAG_QUALITY_OUT, `${JSON.stringify(report, null, 2)}\n`);
  const { rows: _rows, ...summary } = report;
  // eslint-disable-next-line no-console
  console.log(`RAG_QUALITY ${JSON.stringify(summary)}`);
}, 600000);

afterAll(async () => {
  await h.truncateAll();
  await rabbitmqService.close().catch(() => {});
  await pool.end();
});

test('dataset: 45 questions, and every needed passage is intact in a stored chunk', () => {
  expect(questions).toHaveLength(45);
  const missing = questions.flatMap(q => (q.evidence || []).filter(([file, phrase]) =>
    !storedChunks.some(c => c.documentName === file && c.content.includes(phrase))));
  expect(missing).toEqual([]);
});

test('dataset: large enough that the top results are a real selection', () => {
  expect(storedChunks.length).toBeGreaterThanOrEqual(DEEP_K);
});

test('scoring: answers and refusals are recognised', () => {
  const cap = questions.find(q => q.q.includes('VA-2045'));
  const unknown = questions.find(q => q.type === 'unanswerable');
  expect(scoreAnswer(cap, 'It is capped at 320,000 euros.').correct).toBe(true);
  expect(scoreAnswer(cap, 'It is capped at 400,000 euros.').correct).toBe(false);
  expect(scoreAnswer(unknown, 'The provided documents do not contain enough information to answer this question.')).toEqual({ noAnswer: true, declined: true });
  expect(scoreAnswer(unknown, 'The excerpts do not mention VA-2051.')).toEqual({ noAnswer: false, declined: true });
  expect(scoreAnswer(unknown, 'The cap is 250,000 euros.')).toEqual({ noAnswer: false, declined: false });
});

test('search was scored for every answerable question', () => {
  expect(report.search.all.questions).toBe(36);
  expect(report.search.all.recallAt20).toBeGreaterThanOrEqual(report.search.all.recallAtK);
});
