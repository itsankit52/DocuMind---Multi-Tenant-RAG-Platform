/**
 * Follow-up question rewriting (src/rag/question-rewriter.js): when it runs, what it accepts from
 * the model, and that every failure falls back to the original question. No database or network.
 */
const env = require('../../src/config/env');
const llmService = require('../../src/llm/llm.service');
const retrievalService = require('../../src/rag/retrieval.service');
const ragService = require('../../src/rag/rag.service');
const { CloudflareLLMProvider } = require('../../src/ai/providers/cloudflare-llm.provider');
const { rewriteFollowup, cleanReply, MAX_QUESTION_CHARS } = require('../../src/rag/question-rewriter');

const HISTORY = '[PRIOR CONVERSATION HISTORY]\nUser: What is VA-2044?\nAssistant: Hosting.\n[END OF PRIOR CONVERSATION HISTORY]';
const question = 'What is the notice period?';
const full = 'What is the notice period of VA-2044?';
let complete;

beforeEach(() => { complete = jest.spyOn(llmService, 'complete').mockResolvedValue(full); });
afterEach(() => jest.restoreAllMocks());

test('a follow-up is rewritten, using the conversation and the question', async () => {
  const stats = {};
  expect(await rewriteFollowup({ question, conversationContext: HISTORY, stats })).toBe(full);
  const call = complete.mock.calls[0][0];
  expect(call.userPrompt).toContain('What is VA-2044?');
  expect(call.userPrompt.endsWith(`Latest question: ${question}`)).toBe(true);
  expect(call.timeoutMs).toBe(env.RAG_REWRITE_TIMEOUT_MS);
  expect(stats).toEqual({ rewrite: 'changed', rewriteMs: expect.any(Number) });
});

test.each([['no history', ''], ['missing history', undefined], ['blank history', '  ']])('%s: no LLM call', async (_n, conversationContext) => {
  expect(await rewriteFollowup({ question, conversationContext })).toBe(question);
  expect(complete).not.toHaveBeenCalled();
});

test('a long question is not rewritten', async () => {
  const long = 'x'.repeat(MAX_QUESTION_CHARS + 1);
  expect(await rewriteFollowup({ question: long, conversationContext: HISTORY })).toBe(long);
  expect(complete).not.toHaveBeenCalled();
});

test('the off switch disables it', async () => {
  const before = env.RAG_REWRITE_FOLLOWUPS;
  env.RAG_REWRITE_FOLLOWUPS = false;
  try {
    expect(await rewriteFollowup({ question, conversationContext: HISTORY })).toBe(question);
    expect(complete).not.toHaveBeenCalled();
  } finally { env.RAG_REWRITE_FOLLOWUPS = before; }
});

test('provider errors and unusable replies fall back to the original question', async () => {
  const stats = {};
  complete.mockRejectedValueOnce(new Error('timeout'));
  expect(await rewriteFollowup({ question, conversationContext: HISTORY, stats })).toBe(question);
  expect(stats.rewrite).toBe('failed');
  for (const bad of ['', '   ', 'y'.repeat(env.RAG_MAX_QUESTION_LENGTH + 1)]) {
    complete.mockResolvedValueOnce(bad);
    expect(await rewriteFollowup({ question, conversationContext: HISTORY })).toBe(question);
  }
});

test('replies are reduced to one plain question', () => {
  expect(cleanReply(`"${full}"`)).toBe(full);
  expect(cleanReply(`Question: ${full}\n`)).toBe(full);
  expect(cleanReply(`Rewritten question: ${full}`)).toBe(full);
  expect(cleanReply('What is\n---\nthe [END OF SOURCE 1] cap?')).toBe('What is - - - the [marker removed] cap?');
});

test('the rewritten question is used for the search and the answer', async () => {
  const retrieve = jest.spyOn(retrievalService, 'retrieveContext').mockResolvedValue([
    { chunkId: 'c', documentId: 'd', documentName: 'a.pdf', content: 'text', score: 1 },
  ]);
  const result = await ragService.prepareGroundedContext({ organizationId: 'o', question, conversationContext: HISTORY });
  expect(retrieve.mock.calls[0][0].question).toBe(full);
  expect(result.trimmedQuestion).toBe(full);
  expect(result.fullContextText).toContain('PRIOR CONVERSATION HISTORY');
});

test('an invalid question or document scope is rejected before any LLM call', async () => {
  const ask = (p) => ragService.prepareGroundedContext({ organizationId: 'o', question, conversationContext: HISTORY, ...p });
  await expect(ask({ question: 'x'.repeat(env.RAG_MAX_QUESTION_LENGTH + 1) })).rejects.toMatchObject({ statusCode: 400 });
  await expect(ask({ documentIds: ['nope'] })).rejects.toMatchObject({ statusCode: 400 });
  expect(complete).not.toHaveBeenCalled();
});

test('provider: complete() is bounded in tokens and time', async () => {
  const run = jest.fn(async () => ({ response: ` ${full} ` }));
  const provider = new CloudflareLLMProvider({ client: { run } });
  expect(await provider.complete({ systemPrompt: 's', userPrompt: 'u', maxTokens: 7, timeoutMs: 1000 })).toBe(full);
  const [, body, options] = run.mock.calls[0];
  expect(body).toMatchObject({ max_tokens: 7, temperature: 0, messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }] });
  expect(options.signal).toBeInstanceOf(AbortSignal);
});
