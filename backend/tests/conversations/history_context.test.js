/**
 * Prompt history (chatService._buildConversationContext):
 *  - audit RAG-05: a question whose turn failed or was stopped (no answer) is left out, so a
 *    retried question is in the next prompt once, not twice;
 *  - audit RAG-08: one answer longer than the budget no longer drops all history.
 */
const chatService = require('../../src/conversations/chat.service');

const user = (id, content) => ({ id, role: 'user', content, metadata: null });
const answer = (id, content, replyTo) => ({ id, role: 'assistant', content, metadata: replyTo ? { replyTo } : {} });
const count = (text, needle) => text.split(needle).length - 1;

test('a failed turn, then a retry: the question appears once (the answered copy)', () => {
  const history = [
    user('u1', 'What is the leave policy?'),
    answer('a1', '24 days.', 'u1'),
    user('u2', 'And for part-time staff?'), // failed: no answer
    user('u3', 'And for part-time staff?'), // retry
    answer('a3', 'Pro rata.', 'u3'),
  ];
  const text = chatService._buildConversationContext(history, 'next');
  expect(count(text, 'And for part-time staff?')).toBe(1);
  expect(text).toContain('User: What is the leave policy?\nAssistant: 24 days.\nUser: And for part-time staff?\nAssistant: Pro rata.');
});

test('the newest question with no answer yet (stopped, or still running elsewhere) is left out', () => {
  const text = chatService._buildConversationContext([
    user('u1', 'First?'), answer('a1', 'One.', 'u1'), user('u2', 'Stopped question'),
  ], 'next');
  expect(text).toContain('First?');
  expect(text).not.toContain('Stopped question');
});

test('older answers without replyTo answer the question directly before them', () => {
  const text = chatService._buildConversationContext([
    user('u1', 'Legacy question'), answer('a1', 'Legacy answer'), user('u2', 'Unanswered'),
  ], 'next');
  expect(text).toContain('User: Legacy question\nAssistant: Legacy answer');
  expect(text).not.toContain('Unanswered');
});

test('only unanswered questions: no history block at all', () => {
  expect(chatService._buildConversationContext([user('u1', 'a'), user('u2', 'b')], 'q')).toBe('');
});

test('a newest answer over the whole budget is shortened, and its question is kept', () => {
  const long = 'z'.repeat(6000);
  const text = chatService._buildConversationContext([
    user('u1', 'Explain everything'), answer('a1', long, 'u1'),
  ], 'next');
  expect(text).toContain('User: Explain everything');
  expect(text).toContain('Assistant: zzz');
  expect(text).toContain('…');
  expect(text.length).toBeLessThan(4000 + 200);
});
