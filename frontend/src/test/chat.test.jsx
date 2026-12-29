import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError, toApiError } from '../api/client';
import { streamChatMessage } from '../api/sse';
import { conversationApi, documentApi } from './apiMock';
import { answerConfirm, deferred, mockSignedIn, renderApp, resetApiMocks } from './utils';

vi.mock('../api/endpoints', () => import('./apiMock'));
vi.mock('../api/sse', async (importOriginal) => ({
  ...(await importOriginal()),
  streamChatMessage: vi.fn(),
}));

/** The composer is disabled while history loads; wait until a user could type. */
async function readyComposer() {
  const box = await screen.findByLabelText('Ask a question');
  await waitFor(() => expect(box).toBeEnabled());
  return box;
}

const conv = (id, title, updated = '2026-09-20T10:00:00Z') => ({ id, title, updated_at: updated });
const CONVS = [conv('c1', 'Leave policy'), conv('c2', 'Insurance questions')];

const history = (id) => ({
  conversation: conv(id, id === 'c1' ? 'Leave policy' : 'Insurance questions'),
  messages: id === 'c1' ? [
    { id: 'm1', role: 'user', content: 'What is the leave policy?', created_at: '2026-09-20T10:00:00Z', citations: [] },
    { id: 'm2', role: 'assistant', content: 'Employees get **24 days**.', created_at: '2026-09-20T10:00:05Z',
      citations: [{ id: 'ct1', documentName: 'hr-policy.pdf', page: 3, chunkIndex: 1, relevanceScore: 0.82 }] },
  ] : [],
});

beforeEach(() => {
  resetApiMocks();
  streamChatMessage.mockReset();
  mockSignedIn();
  conversationApi.list.mockResolvedValue({ conversations: CONVS });
  conversationApi.get.mockImplementation((id) => Promise.resolve(history(id)));
});

describe('Conversation sidebar', () => {
  it('lists conversations from the backend and highlights the active one', async () => {
    renderApp('/chat/c1');
    const active = await screen.findByRole('link', { name: /Leave policy/ });
    expect(active).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: /Insurance questions/ })).not.toHaveAttribute('aria-current');
  });

  it('shows an empty state with no conversations', async () => {
    conversationApi.list.mockResolvedValue({ conversations: [] });
    renderApp('/chat');
    expect(await screen.findByText('No conversations yet')).toBeInTheDocument();
  });

  it('New opens a blank conversation without creating an empty one (audit FE-15)', async () => {
    renderApp('/chat/c1');
    const user = userEvent.setup();
    await screen.findByText('What is the leave policy?');
    await user.click(screen.getByRole('button', { name: 'New' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'New conversation' })).toBeInTheDocument();
    expect(screen.queryByText('What is the leave policy?')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'New' }));
    expect(conversationApi.create).not.toHaveBeenCalled();
    expect(await readyComposer()).toBeInTheDocument();
  });

  it('selecting a conversation loads its messages', async () => {
    renderApp('/chat/c2');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('link', { name: /Leave policy/ }));
    expect(await screen.findByText('What is the leave policy?')).toBeInTheDocument();
    expect(conversationApi.get).toHaveBeenLastCalledWith('c1', expect.anything());
  });

  it('renames a conversation', async () => {
    conversationApi.rename.mockResolvedValue({ conversation: conv('c1', 'Annual leave') });
    renderApp('/chat/c1');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Rename Leave policy' }));
    const input = screen.getByLabelText('Conversation title');
    await user.clear(input);
    await user.type(input, 'Annual leave{Enter}');
    expect(conversationApi.rename).toHaveBeenCalledWith('c1', 'Annual leave');
    expect(await screen.findByRole('link', { name: /Annual leave/ })).toBeInTheDocument();
  });

  it('deletes the active conversation and leaves it', async () => {
    conversationApi.remove.mockResolvedValue({});
    renderApp('/chat/c1');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Delete Leave policy' }));
    await answerConfirm(user, 'Delete');
    expect(conversationApi.remove).toHaveBeenCalledWith('c1');
    await waitFor(() => expect(screen.queryByRole('link', { name: /Leave policy/ })).not.toBeInTheDocument());
    // react-router commits navigation inside a transition, so wait for it instead of asserting synchronously
    expect(await screen.findByRole('heading', { name: 'New conversation' })).toBeInTheDocument();
  });

  it('shows "not found" for a conversation the backend refuses (e.g. another organization)', async () => {
    conversationApi.get.mockRejectedValue(toApiError(404, 'Conversation not found.'));
    renderApp('/chat/foreign-id');
    expect(await screen.findByText('Conversation not found')).toBeInTheDocument();
    expect(screen.queryByLabelText('Ask a question')).not.toBeInTheDocument();
  });
});

describe('Chat', () => {
  it('loads persisted messages with rendered markdown and citations', async () => {
    renderApp('/chat/c1');
    expect(await screen.findByText('What is the leave policy?')).toBeInTheDocument();
    expect(screen.getByText('24 days').tagName).toBe('STRONG');
    const sources = screen.getByLabelText('Sources consulted');
    expect(within(sources).getByText('hr-policy.pdf')).toBeInTheDocument();
    expect(within(sources).getByText(/Page 3 · Section 2 · 82% match/)).toBeInTheDocument();
  });

  it('streams tokens incrementally, then shows citations and re-enables input', async () => {
    const gate = deferred();
    streamChatMessage.mockImplementation(async ({ onEvent }) => {
      onEvent({ event: 'start', data: { conversationId: 'c2', userMessageId: 'u9' } });
      onEvent({ event: 'token', data: { text: 'Health' } });
      onEvent({ event: 'token', data: { text: ' cover' } });
      await gate.promise;
      onEvent({ event: 'token', data: { text: 'age is included.' } });
      onEvent({ event: 'citation', data: { id: 'ct9', documentName: 'benefits.pdf', page: 1, chunkIndex: 0 } });
      const done = { event: 'done', data: { conversationId: 'c2', messageId: 'a9', finishReason: 'stop' } };
      onEvent(done);
      return done;
    });
    renderApp('/chat/c2');
    const user = userEvent.setup();
    await user.type(await readyComposer(), 'Is health insurance included?{Enter}');

    // partial answer is visible before the stream completes
    expect(await screen.findByText('Health cover')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop generating' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Sources consulted')).not.toBeInTheDocument();

    gate.resolve();
    expect(await screen.findByText('Health coverage is included.')).toBeInTheDocument();
    expect(within(screen.getByLabelText('Sources consulted')).getByText('benefits.pdf')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
    expect(streamChatMessage).toHaveBeenCalledTimes(1);
    expect(streamChatMessage.mock.calls[0][0]).toMatchObject({ conversationId: 'c2', content: 'Is health insurance included?' });
  });

  it('sending scrolls to the new message even after the user scrolled up; the server id swap does not (audit FE-13)', async () => {
    const gate = deferred();
    streamChatMessage.mockImplementation(async ({ onEvent }) => {
      await gate.promise;
      onEvent({ event: 'start', data: { conversationId: 'c1', userMessageId: 'u9' } });
      onEvent({ event: 'token', data: { text: 'More text.' } });
      const done = { event: 'done', data: { conversationId: 'c1', messageId: 'a9', finishReason: 'stop' } };
      onEvent(done);
      return done;
    });
    const { container } = renderApp('/chat/c1');
    const box = await readyComposer();
    const list = container.querySelector('.message-list');
    // jsdom has no layout: a 1000 px tall list in a 200 px window, scrolled to the top
    Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => 1000 });
    Object.defineProperty(list, 'clientHeight', { configurable: true, get: () => 200 });
    list.scrollTop = 0;
    list.dispatchEvent(new Event('scroll'));

    const user = userEvent.setup();
    await user.type(box, 'And sick leave?{Enter}');
    await screen.findByText('And sick leave?');
    await waitFor(() => expect(list.scrollTop).toBe(1000));

    // the reader scrolls up while the answer streams; the stream start (temp id -> server id) must not pull them down
    list.scrollTop = 0;
    list.dispatchEvent(new Event('scroll'));
    gate.resolve();
    expect(await screen.findByText('More text.')).toBeInTheDocument();
    expect(list.scrollTop).toBe(0);
  });

  // Audit RAG-04: an answer that hit the token limit says so, live and after a reload
  it('marks an answer that reached the length limit', async () => {
    streamChatMessage.mockImplementation(async ({ onEvent }) => {
      onEvent({ event: 'start', data: { conversationId: 'c2', userMessageId: 'u9' } });
      onEvent({ event: 'token', data: { text: 'The first three steps are' } });
      const done = { event: 'done', data: { conversationId: 'c2', messageId: 'a9', finishReason: 'length' } };
      onEvent(done);
      return done;
    });
    renderApp('/chat/c2');
    const user = userEvent.setup();
    await user.type(await readyComposer(), 'List every step{Enter}');
    expect(await screen.findByText(/reached the length limit/)).toBeInTheDocument();
  });

  it('marks a cut answer from history, and not a complete one', async () => {
    conversationApi.get.mockResolvedValue({
      conversation: conv('c1', 'Leave policy'),
      messages: [
        { id: 'm1', role: 'user', content: 'Q1', created_at: '2026-09-20T10:00:00Z', citations: [] },
        { id: 'm2', role: 'assistant', content: 'Cut answer', created_at: '2026-09-20T10:00:05Z', citations: [], metadata: { finishReason: 'length' } },
        { id: 'm3', role: 'user', content: 'Q2', created_at: '2026-09-20T10:01:00Z', citations: [] },
        { id: 'm4', role: 'assistant', content: 'Whole answer', created_at: '2026-09-20T10:01:05Z', citations: [], metadata: { finishReason: 'stop' } },
      ],
    });
    renderApp('/chat/c1');
    expect(await screen.findByText('Whole answer')).toBeInTheDocument();
    expect(screen.getAllByText(/reached the length limit/)).toHaveLength(1);
  });

  it('announces a finished answer once instead of making every streamed token a live update', async () => {
    const gate = deferred();
    streamChatMessage.mockImplementation(async ({ onEvent }) => {
      onEvent({ event: 'start', data: { conversationId: 'c2', userMessageId: 'u9' } });
      onEvent({ event: 'token', data: { text: 'Partial' } });
      await gate.promise;
      onEvent({ event: 'token', data: { text: ' answer.' } });
      const done = { event: 'done', data: { conversationId: 'c2', messageId: 'a9', finishReason: 'stop' } };
      onEvent(done);
      return done;
    });
    renderApp('/chat/c2');
    const user = userEvent.setup();
    await user.type(await readyComposer(), 'Question?{Enter}');
    expect(await screen.findByText('Partial')).toBeInTheDocument();

    const announcer = screen.getByTestId('answer-announcer');
    expect(announcer).toHaveAttribute('aria-live', 'polite');
    expect(announcer).toHaveTextContent(/^$/); // nothing announced mid-stream
    expect(document.querySelector('.message-list')).not.toHaveAttribute('aria-live');

    gate.resolve();
    await waitFor(() => expect(announcer).toHaveTextContent('Answer complete: Partial answer.'));
  });

  it('keeps the same conversation id across turns (multi-turn)', async () => {
    streamChatMessage.mockImplementation(async ({ onEvent }) => {
      onEvent({ event: 'start', data: {} });
      onEvent({ event: 'token', data: { text: 'ok' } });
      const done = { event: 'done', data: { messageId: `a-${Math.random()}` } };
      onEvent(done);
      return done;
    });
    renderApp('/chat/c1');
    const user = userEvent.setup();
    const box = await readyComposer();
    await user.type(box, 'What about contractors?{Enter}');
    await screen.findByText('What about contractors?');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument());
    await user.type(box, 'And interns?{Enter}');
    await waitFor(() => expect(streamChatMessage).toHaveBeenCalledTimes(2));
    expect(streamChatMessage.mock.calls.map(c => c[0].conversationId)).toEqual(['c1', 'c1']);
    expect(screen.getByText('What is the leave policy?')).toBeInTheDocument(); // history kept
  });

  it('Shift+Enter inserts a newline instead of sending', async () => {
    renderApp('/chat/c2');
    const user = userEvent.setup();
    const box = await readyComposer();
    await user.type(box, 'line one{Shift>}{Enter}{/Shift}line two');
    expect(box).toHaveValue('line one\nline two');
    expect(streamChatMessage).not.toHaveBeenCalled();
  });

  it('shows a backend ERROR event with retry, and no answer is marked complete', async () => {
    streamChatMessage.mockImplementation(async ({ onEvent }) => {
      onEvent({ event: 'start', data: {} });
      onEvent({ event: 'token', data: { text: 'Part' } });
      const err = { event: 'error', data: { code: 'LLM_STREAM_ERROR', message: 'Unable to generate a response.' } };
      onEvent(err);
      return err;
    });
    renderApp('/chat/c2');
    const user = userEvent.setup();
    await user.type(await readyComposer(), 'Question?{Enter}');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Unable to generate a response.');

    streamChatMessage.mockImplementation(async ({ onEvent }) => {
      onEvent({ event: 'start', data: {} });
      onEvent({ event: 'token', data: { text: 'Second try' } });
      const done = { event: 'done', data: { messageId: 'a2' } };
      onEvent(done);
      return done;
    });
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Second try')).toBeInTheDocument();
    expect(screen.getAllByText('Question?')).toHaveLength(1); // no duplicate bubble
    expect(streamChatMessage.mock.calls[1][0].content).toBe('Question?');
  });

  it('shows a safe message when the request is rejected before streaming (e.g. 429)', async () => {
    streamChatMessage.mockRejectedValue(toApiError(429, 'raw'));
    renderApp('/chat/c2');
    const user = userEvent.setup();
    await user.type(await readyComposer(), 'Hello?{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many requests');
    expect(screen.queryByLabelText('Assistant message')).not.toBeInTheDocument();
  });

  it('Stop aborts the stream, keeps the partial text marked as not saved, and restores input', async () => {
    streamChatMessage.mockImplementation(({ onEvent, signal }) => new Promise((resolve, reject) => {
      onEvent({ event: 'start', data: {} });
      onEvent({ event: 'token', data: { text: 'Partial answer' } });
      signal.addEventListener('abort', () => {
        const err = new ApiError(0, 'Generation stopped.');
        err.cancelled = true;
        reject(err);
      });
    }));
    renderApp('/chat/c2');
    const user = userEvent.setup();
    await user.type(await readyComposer(), 'Long question{Enter}');
    await screen.findByText('Partial answer');
    await user.click(screen.getByRole('button', { name: 'Stop generating' }));

    expect(await screen.findByText(/Generation stopped — this answer was not saved/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
    expect(streamChatMessage.mock.calls[0][0].signal.aborted).toBe(true);
  });

  // Audit FE-06: leaving a conversation must not cancel its answer; only Stop does.
  it('switching conversations detaches from the stream without aborting it', async () => {
    let captured;
    let finish;
    streamChatMessage.mockImplementation(({ signal, onEvent }) => {
      captured = signal;
      onEvent({ event: 'start', data: { userMessageId: 'u-old' } });
      return new Promise((resolve) => {
        finish = () => {
          onEvent({ event: 'token', data: { text: 'Late answer for the old conversation' } });
          const done = { event: 'done', data: { messageId: 'a-old' } };
          onEvent(done);
          resolve(done);
        };
      });
    });
    renderApp('/chat/c2');
    const user = userEvent.setup();
    await user.type(await readyComposer(), 'Question{Enter}');
    await waitFor(() => expect(captured).toBeDefined());
    await user.click(screen.getByRole('link', { name: /Leave policy/ }));

    // The new conversation is usable at once, and the old request keeps running
    await readyComposer();
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
    expect(captured.aborted).toBe(false);

    // The old answer arrives later: the backend saves it; it does not appear in this view
    finish();
    await new Promise(r => setTimeout(r, 0));
    expect(screen.queryByText('Late answer for the old conversation')).not.toBeInTheDocument();
    expect(captured.aborted).toBe(false);
  });

  it('asking with no conversation selected creates one and streams into it', async () => {
    conversationApi.create.mockResolvedValue({ conversation: conv('c7', 'Who approves leave?') });
    streamChatMessage.mockImplementation(async ({ onEvent }) => {
      onEvent({ event: 'start', data: {} });
      onEvent({ event: 'token', data: { text: 'Managers do.' } });
      const done = { event: 'done', data: { messageId: 'a7' } };
      onEvent(done);
      return done;
    });
    renderApp('/chat');
    const user = userEvent.setup();
    await user.type(await readyComposer(), 'Who approves leave?{Enter}');
    expect(await screen.findByText('Managers do.')).toBeInTheDocument();
    expect(conversationApi.create).toHaveBeenCalledWith('Who approves leave?');
    expect(streamChatMessage).toHaveBeenCalledTimes(1);
    expect(streamChatMessage.mock.calls[0][0].conversationId).toBe('c7');
    expect(screen.getAllByText('Who approves leave?', { selector: '.message-text' })).toHaveLength(1);
    // Phase 2: a conversation created a moment ago has no history to wait for
    expect(conversationApi.get).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { level: 1, name: 'Who approves leave?' })).toBeInTheDocument();
  });

  it('a new conversation loads its history when it is opened again later', async () => {
    conversationApi.create.mockResolvedValue({ conversation: conv('c7', 'First question') });
    streamChatMessage.mockImplementation(async ({ onEvent }) => {
      onEvent({ event: 'start', data: {} });
      const done = { event: 'done', data: { messageId: 'a7' } };
      onEvent(done);
      return done;
    });
    renderApp('/chat');
    const user = userEvent.setup();
    await user.type(await readyComposer(), 'First question{Enter}');
    await waitFor(() => expect(streamChatMessage).toHaveBeenCalledTimes(1));
    await user.click(await screen.findByRole('link', { name: /Leave policy/ }));
    await screen.findByText('What is the leave policy?');
    await user.click(screen.getByRole('link', { name: /First question/ }));
    await waitFor(() => expect(conversationApi.get).toHaveBeenLastCalledWith('c7', expect.anything()));
    await readyComposer();
    expect(streamChatMessage).toHaveBeenCalledTimes(1); // the question is not sent again
  });

  it('a failed first question in a new conversation can be retried', async () => {
    conversationApi.create.mockResolvedValue({ conversation: conv('c7', 'Hello?') });
    streamChatMessage.mockRejectedValue(toApiError(429, 'raw'));
    renderApp('/chat');
    const user = userEvent.setup();
    await user.type(await readyComposer(), 'Hello?{Enter}');
    await user.click(within(await screen.findByRole('alert')).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(streamChatMessage).toHaveBeenCalledTimes(2));
    expect(streamChatMessage.mock.calls[1][0]).toMatchObject({ conversationId: 'c7', content: 'Hello?' });
    expect(conversationApi.create).toHaveBeenCalledTimes(1);
  });

  it('never renders HTML from assistant content (XSS)', async () => {
    conversationApi.get.mockResolvedValue({
      conversation: conv('c1', 'x'),
      messages: [{ id: 'm', role: 'assistant', content: '<img src=x onerror="window.__xss=1"><script>window.__xss=1</script>[link](javascript:alert(1))', citations: [] }],
    });
    const { container } = renderApp('/chat/c1');
    await screen.findByLabelText('Assistant message');
    expect(container.querySelector('.markdown img')).toBeNull();
    expect(container.querySelector('.markdown script')).toBeNull();
    const link = container.querySelector('.markdown a');
    expect(link?.getAttribute('href') || '').not.toMatch(/javascript:/i);
    expect(window.__xss).toBeUndefined();
  });
});

describe('Ask about a single document (Phase 5.4)', () => {
  const ready = (id, name) => ({ id, original_name: name, filename: name, status: 'ready' });

  it('sends the selected document as the scope; "All documents" sends none', async () => {
    documentApi.list.mockResolvedValue({ documents: [ready('d1', 'hr-policy.pdf'), ready('d2', 'insurance.pdf'),
      { id: 'd3', original_name: 'pending.pdf', status: 'processing' }] });
    streamChatMessage.mockResolvedValue({ event: 'done', data: {} });
    renderApp('/chat/c1');
    const user = userEvent.setup();
    const box = await readyComposer();
    const picker = await screen.findByRole('combobox', { name: 'Ask about' });
    expect(within(picker).getAllByRole('option').map(o => o.textContent)).toEqual(['All documents', 'hr-policy.pdf', 'insurance.pdf']);

    await user.selectOptions(picker, 'd2');
    await user.type(box, 'What is covered?{Enter}');
    await waitFor(() => expect(streamChatMessage).toHaveBeenCalledTimes(1));
    expect(streamChatMessage.mock.calls[0][0]).toMatchObject({ conversationId: 'c1', content: 'What is covered?', documentIds: ['d2'] });

    await user.selectOptions(picker, '');
    await user.type(await readyComposer(), 'And leave?{Enter}');
    await waitFor(() => expect(streamChatMessage).toHaveBeenCalledTimes(2));
    expect(streamChatMessage.mock.calls[1][0].documentIds).toBeUndefined();
  });

  it('the picker asks for ready documents by name and pages past the first 100 (audit FE-15)', async () => {
    const many = (from, n) => Array.from({ length: n }, (_, i) => ready(`r${from + i}`, `doc-${String(from + i).padStart(3, '0')}.pdf`));
    documentApi.list.mockImplementation(({ page }) => Promise.resolve({ documents: page === 1 ? many(0, 100) : many(100, 20) }));
    renderApp('/chat/c1');
    const picker = await screen.findByRole('combobox', { name: 'Ask about' });
    await waitFor(() => expect(within(picker).getAllByRole('option')).toHaveLength(121)); // All documents + 120
    expect(documentApi.list).toHaveBeenCalledWith({ page: 1, limit: 100, status: 'ready', sort: 'name' });
    expect(documentApi.list).toHaveBeenCalledWith({ page: 2, limit: 100, status: 'ready', sort: 'name' });
    expect(documentApi.list).not.toHaveBeenCalledWith(expect.objectContaining({ page: 3 }));
  });

  it('the picker requests the remaining pages together when the total is known', async () => {
    const rest = deferred();
    documentApi.list.mockImplementation(({ page }) => {
      const result = { documents: [ready(`r${page}`, `doc-${page}.pdf`)], pagination: { totalPages: 9 } };
      return page === 1 ? Promise.resolve(result) : rest.promise.then(() => result);
    });
    renderApp('/chat/c1');
    // all requested while none of the later pages has answered; capped at five pages
    await waitFor(() => expect(documentApi.list.mock.calls.map(c => c[0].page)).toEqual([1, 2, 3, 4, 5]));
    rest.resolve();
    const picker = await screen.findByRole('combobox', { name: 'Ask about' });
    expect(within(picker).getAllByRole('option').map(o => o.textContent))
      .toEqual(['All documents', 'doc-1.pdf', 'doc-2.pdf', 'doc-3.pdf', 'doc-4.pdf', 'doc-5.pdf']);
  });

  it('shows no picker with fewer than two ready documents', async () => {
    documentApi.list.mockResolvedValue({ documents: [ready('d1', 'only.pdf')] });
    renderApp('/chat/c1');
    await readyComposer();
    await waitFor(() => expect(documentApi.list).toHaveBeenCalled());
    expect(screen.queryByRole('combobox', { name: 'Ask about' })).not.toBeInTheDocument();
  });
});
