/**
 * Audit RAG-01: the fixed "the documents do not contain it" sentences are recognised exactly
 * (so they are stored without citations); ordinary answers never are.
 */
const ragService = require('../../src/rag/rag.service');
const { EMPTY_ANSWER, DEFAULT_RAG_SYSTEM_PROMPT } = require('../../src/ai/providers/cloudflare-llm.provider');

test('the system prompt asks for the exact no-answer sentence', () => {
  expect(DEFAULT_RAG_SYSTEM_PROMPT).toContain(`"${EMPTY_ANSWER}"`);
});

test.each([
  EMPTY_ANSWER,
  `  "${EMPTY_ANSWER}"  `,
  EMPTY_ANSWER.toUpperCase(),
  EMPTY_ANSWER.replace(/\.$/, ''),
  EMPTY_ANSWER.replace(/ /g, '\n'),
  ragService.NO_CONTEXT_ANSWER,
])('no-answer: %j', (text) => {
  expect(ragService.isNoAnswer(text)).toBe(true);
});

test.each([
  'Parking is not provided to contractors.',
  `${EMPTY_ANSWER} However, page 3 mentions a related rule.`,
  'The policy is not found in section 2 but in section 4: 24 days.',
  '',
  null,
])('a real answer is not a no-answer: %j', (text) => {
  expect(ragService.isNoAnswer(text)).toBe(false);
});
