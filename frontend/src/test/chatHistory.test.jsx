/** Phase 6: a long conversation opens with its newest messages; earlier ones load on request. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { streamChatMessage } from '../api/sse';
import { HISTORY_PAGE } from '../hooks/useChat';
import { conversationApi } from './apiMock';
import { deferred, mockSignedIn, renderApp, resetApiMocks } from './utils';

vi.mock('../api/endpoints', () => import('./apiMock'));
vi.mock('../api/sse', async (importOriginal) => ({ ...(await importOriginal()), streamChatMessage: vi.fn() }));

const msg = (n) => ({ id: `m${n}`, role: n % 2 ? 'user' : 'assistant', content: `Text ${n}`, created_at: '2026-09-20T10:00:00Z', citations: [] });
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
const conversation = { id: 'c1', title: 'Long chat' };
const shown = () => screen.getAllByText(/^Text \d+$/).map(e => Number(e.textContent.slice(5)));
const button = () => screen.findByRole('button', { name: 'Show earlier messages' });

beforeEach(() => {
  resetApiMocks();
  streamChatMessage.mockReset();
  mockSignedIn();
  conversationApi.list.mockResolvedValue({ conversations: [{ ...conversation, updated_at: '2026-09-20T10:00:00Z' }, { id: 'c2', title: 'Short chat', updated_at: '2026-09-20T10:00:00Z' }] });
  conversationApi.get.mockImplementation((id, { before } = {}) => Promise.resolve(
    id === 'c2' ? { conversation: { id: 'c2', title: 'Short chat' }, messages: [{ ...msg(1), id: 's1', content: 'Short one' }], hasMore: false }
      : before === 'm5' ? { conversation, messages: range(1, 4), hasMore: false }
        : { conversation, messages: range(5, 8), hasMore: true }));
});

describe('Long conversations', () => {
  it('asks for the newest page, then puts earlier messages in front', async () => {
    renderApp('/chat/c1');
    const more = await button();
    expect(shown()).toEqual([5, 6, 7, 8]);
    expect(conversationApi.get).toHaveBeenCalledWith('c1', expect.objectContaining({ limit: HISTORY_PAGE }));
    await userEvent.setup().click(more);
    await waitFor(() => expect(shown()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(conversationApi.get).toHaveBeenLastCalledWith('c1', expect.objectContaining({ limit: HISTORY_PAGE, before: 'm5' }));
    expect(screen.queryByRole('button', { name: 'Show earlier messages' })).not.toBeInTheDocument();
  });

  it('shows no button when everything is loaded, or when an older API sends no hasMore', async () => {
    conversationApi.get.mockResolvedValue({ conversation, messages: range(1, 3) });
    renderApp('/chat/c1');
    await screen.findByText('Text 3');
    expect(screen.queryByRole('button', { name: 'Show earlier messages' })).not.toBeInTheDocument();
  });

  it('keeps the messages and offers the button again after a failure', async () => {
    renderApp('/chat/c1');
    const user = userEvent.setup();
    const more = await button();
    conversationApi.get.mockRejectedValueOnce(new Error('Network error'));
    await user.click(more);
    expect(await screen.findByText('Couldn’t load earlier messages.')).toBeInTheDocument();
    expect(shown()).toEqual([5, 6, 7, 8]);
    await user.click(await button());
    await waitFor(() => expect(shown()).toHaveLength(8));
    expect(screen.queryByText('Couldn’t load earlier messages.')).not.toBeInTheDocument();
  });

  it('drops an earlier page that arrives after another conversation was opened', async () => {
    renderApp('/chat/c1');
    const user = userEvent.setup();
    const more = await button();
    const late = deferred();
    conversationApi.get.mockReturnValueOnce(late.promise);
    await user.click(more);
    await user.click(screen.getByRole('link', { name: /Short chat/ }));
    await screen.findByText('Short one');
    await act(async () => { late.resolve({ conversation, messages: range(1, 4), hasMore: false }); });
    expect(screen.queryByText('Text 1')).not.toBeInTheDocument();
  });

  it('keeps the reader in place when earlier messages appear, and still follows a sent question', async () => {
    // jsdom has no layout: every message counts as 100px
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function height() { return this.querySelectorAll('article').length * 100; });
    streamChatMessage.mockImplementation(async ({ onEvent }) => { onEvent({ event: 'start', data: { userMessageId: 'su' } }); onEvent({ event: 'done', data: { messageId: 'sa' } }); });
    renderApp('/chat/c1');
    const user = userEvent.setup();
    const more = await button();
    const list = document.querySelector('.message-list');
    expect(list.scrollTop).toBe(400); // opened at the bottom
    list.scrollTop = 30;
    await user.click(more);
    await waitFor(() => expect(shown()).toHaveLength(8));
    expect(list.scrollTop).toBe(430); // 4 messages of 100px were added above
    await user.type(screen.getByLabelText('Ask a question'), 'Next{Enter}');
    await waitFor(() => expect(list.scrollTop).toBe(1000));
  });
});
