/**
 * Performance Phase 3, Step 3.8 — streaming render cost. While an answer streams, only the
 * streaming message may re-parse Markdown; earlier messages in the conversation must not be
 * re-rendered on every token. Markdown parses are counted through a react-markdown stub.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { streamChatMessage } from '../api/sse';
import { conversationApi } from './apiMock';
import { mockSignedIn, renderApp, resetApiMocks } from './utils';

const parses = { count: 0 };
vi.mock('react-markdown', () => ({
  default: ({ children }) => { parses.count += 1; return <p>{children}</p>; },
}));
vi.mock('../api/endpoints', () => import('./apiMock'));
vi.mock('../api/sse', async (importOriginal) => ({ ...(await importOriginal()), streamChatMessage: vi.fn() }));

const HISTORY_TURNS = 20; // 20 user + 20 assistant messages already in the conversation
const TOKENS = 40;
const tick = () => new Promise(r => setTimeout(r, 0)); // one network chunk per macrotask

beforeEach(() => {
  resetApiMocks();
  streamChatMessage.mockReset();
  mockSignedIn();
  const messages = [];
  for (let i = 0; i < HISTORY_TURNS; i++) {
    messages.push({ id: `u${i}`, role: 'user', content: `Question ${i}`, created_at: '2026-09-20T10:00:00Z', citations: [] });
    messages.push({ id: `a${i}`, role: 'assistant', content: `Answer **${i}**`, created_at: '2026-09-20T10:00:05Z', citations: [] });
  }
  conversationApi.list.mockResolvedValue({ conversations: [{ id: 'c1', title: 'Long chat', updated_at: '2026-09-20T10:00:00Z' }] });
  conversationApi.get.mockResolvedValue({ conversation: { id: 'c1', title: 'Long chat' }, messages });
});

describe('streaming render cost', () => {
  it(`re-parses only the streaming message per token (${HISTORY_TURNS} earlier answers)`, async () => {
    let finish;
    streamChatMessage.mockImplementation(async ({ onEvent }) => {
      onEvent({ event: 'start', data: { userMessageId: 'su', conversationId: 'c1' } });
      await tick();
      const before = parses.count;
      const t0 = performance.now();
      for (let i = 0; i < TOKENS; i++) { onEvent({ event: 'token', data: { text: `w${i} ` } }); await tick(); }
      finish = { parses: parses.count - before, ms: performance.now() - t0 };
      onEvent({ event: 'done', data: { messageId: 'sa', conversationId: 'c1', finishReason: 'stop' } });
    });

    renderApp('/chat/c1');
    const box = await screen.findByLabelText('Ask a question');
    await waitFor(() => expect(box).toBeEnabled());
    await screen.findByText('Question 19');
    const user = userEvent.setup();
    await user.type(box, 'New question{Enter}');
    await waitFor(() => expect(finish).toBeDefined());
    expect((await screen.findAllByText(new RegExp(`w${TOKENS - 1}`))).length).toBeGreaterThan(0);

    // eslint-disable-next-line no-console
    console.log(`P38 ${JSON.stringify({ historyMessages: HISTORY_TURNS * 2, tokens: TOKENS, markdownParsesDuringStream: finish.parses, perToken: +(finish.parses / TOKENS).toFixed(2), streamMs: +finish.ms.toFixed(1) })}`);
    expect(finish.parses).toBeLessThanOrEqual(TOKENS * 2);
  });
});
