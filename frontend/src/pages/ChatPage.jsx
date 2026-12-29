import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { canWrite, useAuth } from '../context/AuthContext';
import { useConversations } from '../hooks/useConversations';
import { useChat } from '../hooks/useChat';
import { ConversationSidebar } from '../components/ConversationSidebar';
import { useMediaQuery } from '../components/Layout';
import { MessageContent } from '../components/MessageContent';
import { CitationList } from '../components/CitationList';
import { Alert, EmptyState, Spinner } from '../components/Feedback';
import { formatTime } from '../utils/format';
import { mergeById } from '../utils/pagination';
import { documentApi } from '../api/endpoints';
import { Icon, LogoMark } from '../components/Icon';
import { listCacheVersion, listKey, readList, writeList } from '../utils/listCache';

const MAX_QUESTION_LENGTH = Number(import.meta.env.VITE_MAX_QUESTION_LENGTH) || 1000;

export function ChatPage() {
  const { conversationId } = useParams();
  const { activeOrganization, role } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const convs = useConversations(activeOrganization?.organization_id);
  const chat = useChat(conversationId, { onActivity: convs.touch });
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState(null);
  const handledPending = useRef(null);
  const writable = canWrite(role);

  // The "All chats" button shows or hides the conversation list. Where the list sits above the chat
  // (same breakpoint in styles.css) it starts hidden, and closes again once a chat is chosen.
  const stacked = useMediaQuery('(max-width: 900px)');
  const [chatsChoice, setChatsChoice] = useState(null);
  const chatsShown = chatsChoice ?? !stacked;
  useEffect(() => { if (stacked) setChatsChoice(null); }, [conversationId, stacked]);

  // A question typed before any conversation existed: send it once the new one is open
  const pendingQuestion = location.state?.pendingQuestion;
  useEffect(() => {
    if (!pendingQuestion || !conversationId || chat.loading || chat.loadError) return;
    if (handledPending.current === location.key) return;
    handledPending.current = location.key;
    navigate(location.pathname, { replace: true, state: null });
    chat.send(pendingQuestion, { documentIds: location.state?.pendingScope });
  }, [pendingQuestion, conversationId, chat.loading, chat.loadError, chat, location.key, location.pathname, navigate]);

  const createConversation = async (title) => {
    setCreating(true);
    setCreateError(null);
    try {
      return await convs.create(title);
    } catch (err) {
      setCreateError(err);
      return null;
    } finally {
      setCreating(false);
    }
  };

  // Audit FE-15: "New" opens a blank conversation; it is created (and titled) by its first
  // question (onSend), so repeated clicks no longer leave empty conversations behind.
  const onNew = () => navigate('/chat');

  const onDelete = async (id) => {
    await convs.remove(id);
    if (id === conversationId) navigate('/chat', { replace: true });
  };

  const onSend = async (question, documentIds) => {
    if (conversationId) return chat.send(question, { documentIds });
    const conv = await createConversation(question.slice(0, 60));
    if (!conv) return false;
    chat.openNew(conv);
    navigate(`/chat/${conv.id}`, { state: { pendingQuestion: question, pendingScope: documentIds } });
    return true;
  };

  const notFound = chat.loadError?.status === 404;

  return (
    <div className={`chat-page ${chatsShown ? '' : 'chats-hidden'}`}>
      <ConversationSidebar
        conversations={convs.conversations}
        loading={convs.loading}
        error={convs.error}
        activeId={conversationId}
        creating={creating}
        onCreate={onNew}
        onRename={writable ? convs.rename : undefined}
        onDelete={writable ? onDelete : undefined}
        onReload={() => convs.reload()}
        hasMore={convs.hasMore}
        loadingMore={convs.loadingMore}
        onLoadMore={() => convs.loadMore()}
      />
      <section className="chat-panel" aria-label="Chat">
        <header className="chat-header">
          <button type="button" className="btn btn-secondary btn-sm mr-3 shrink-0" aria-expanded={chatsShown}
            aria-controls="all-chats" onClick={() => setChatsChoice(!chatsShown)}>
            <Icon name="messageSquare" size={14} /> All chats
          </button>
          <h1 className="truncate">
            {conversationId ? (chat.conversation?.title || (chat.loading ? 'Loading…' : 'Conversation')) : 'New conversation'}
          </h1>
        </header>
        {createError && <Alert error={createError} onDismiss={() => setCreateError(null)} />}
        {notFound ? (
          <EmptyState title="Conversation not found">It may have been deleted, or it belongs to another organization.</EmptyState>
        ) : (
          <>
            {chat.loadError && <Alert error={chat.loadError} />}
            <MessageList chat={chat} hasConversation={!!conversationId} />
            <AnswerAnnouncer messages={chat.messages} streaming={chat.streaming} />
            <Composer
              organizationId={activeOrganization?.organization_id}
              onSend={onSend}
              onStop={chat.stop}
              streaming={chat.streaming}
              disabled={creating || chat.loading || !!chat.loadError}
            />
          </>
        )}
      </section>
    </div>
  );
}

function MessageList({ chat, hasConversation }) {
  const listRef = useRef(null);
  const stickToBottom = useRef(true);

  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  };

  // Audit FE-13: opening another conversation, or sending a question, always shows the bottom
  // (the user's new message and the answer), even if they had scrolled up before.
  const conversationId = chat.conversation?.id;
  useEffect(() => { stickToBottom.current = true; }, [conversationId]);
  // Counted, not compared by id: a sent message's temporary id is replaced by the server id
  // when the stream starts, which must not pull a reader who scrolled up back down.
  const userCount = useRef(0);
  // Older messages put in front ("Show earlier messages") are not newly sent ones.
  const firstId = chat.messages[0]?.id;
  const countedFrom = useRef(firstId);
  const prepended = countedFrom.current !== firstId && chat.messages.some(m => m.id === countedFrom.current);
  countedFrom.current = firstId;
  const users = chat.messages.reduce((n, m) => n + (m.role === 'user' ? 1 : 0), 0);
  if (users > userCount.current && !prepended) stickToBottom.current = true;
  userCount.current = users;

  // Older messages appear above: keep what the reader was looking at in place (the browser's own
  // scroll anchoring is off for this list, as Safari has none and it would be applied twice).
  const shown = useRef({ firstId: null, height: 0 });
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const was = shown.current;
    if (was.firstId !== firstId && chat.messages.some(m => m.id === was.firstId)) el.scrollTop += el.scrollHeight - was.height;
    shown.current = { firstId, height: el.scrollHeight };
  }, [chat.messages, chat.loading, chat.older, firstId]);

  // Follow new tokens while the user is at the bottom; don't yank them if they scrolled up.
  // Scroll only the list itself (scrollIntoView would also scroll the page on small screens).
  useEffect(() => {
    const el = listRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [chat.messages, chat.loading]);

  if (chat.loading) return <div className="message-list"><Spinner label="Loading messages…" /></div>;

  return (
    <div className="message-list" style={{ overflowAnchor: 'none' }} ref={listRef} onScroll={onScroll} aria-busy={chat.streaming}>
      {chat.older.more && (
        <div className="self-center text-center">
          {chat.older.error && <p className="message-error small" role="alert">Couldn’t load earlier messages.</p>}
          <button type="button" className="btn btn-secondary btn-sm" disabled={chat.older.loading}
            onClick={() => { stickToBottom.current = false; chat.loadOlder(); }}>
            {chat.older.loading ? 'Loading…' : 'Show earlier messages'}
          </button>
        </div>
      )}
      {chat.messages.length === 0 ? (
        <EmptyState icon="messageSquare" title={hasConversation ? 'No messages yet' : 'Ask a question about your documents'}>
          Answers are grounded in your organization's documents and include their sources.
        </EmptyState>
      ) : chat.messages.map(m => <Message key={m.id} message={m} onRetry={chat.retry} canRetry={!chat.streaming} />)}
    </div>
  );
}

/**
 * Screen-reader announcement of a finished answer. The message list itself is not a live
 * region (that would announce every streamed token); this announces once per completed turn.
 * Errors are announced by their own role="alert" message.
 */
function AnswerAnnouncer({ messages, streaming }) {
  const [text, setText] = useState('');
  const wasStreaming = useRef(false);

  useEffect(() => {
    if (streaming) {
      wasStreaming.current = true;
      setText('');
      return;
    }
    if (!wasStreaming.current) return;
    wasStreaming.current = false;
    const last = messages[messages.length - 1];
    if (last?.role !== 'assistant') return;
    if (last.status === 'complete') setText(`Answer complete: ${last.content}`);
    else if (last.status === 'stopped') setText('Generation stopped.');
  }, [streaming, messages]);

  return <div className="visually-hidden" aria-live="polite" aria-atomic="true" data-testid="answer-announcer">{text}</div>;
}

/**
 * Phase 3.8: memoized so a streamed token re-renders (and re-parses the Markdown of) only the
 * message whose object changed; earlier messages keep their identity in useChat's state.
 * onRetry is the stable chat.retry callback and receives the message id.
 */
const Message = memo(function Message({ message, onRetry, canRetry }) {
  const isUser = message.role === 'user';
  return (
    <article className={`message ${isUser ? 'message-user' : 'message-assistant'}`} data-status={message.status}
      aria-label={isUser ? 'Your message' : 'Assistant message'}>
      {!isUser && (
        <span className="message-author" aria-hidden="true">
          <LogoMark size={20} /> DocuAI
          {message.status === 'streaming' && <span className="muted font-normal">Preparing your answer…</span>}
        </span>
      )}
      <div className="message-bubble">
        {isUser
          ? <p className="message-text">{message.content}</p>
          : message.content
            ? <MessageContent text={message.content} />
            : message.status === 'streaming' && <Spinner inline label="Preparing your answer…" />}
        {message.status === 'streaming' && message.content && <span className="cursor" aria-hidden="true">▍</span>}
        {!isUser && message.status === 'complete' && <CitationList citations={message.citations} />}
      </div>
      <div className="message-meta">
        {message.createdAt && message.status !== 'streaming' && <time dateTime={message.createdAt}>{formatTime(message.createdAt)}</time>}
        {message.status === 'stopped' && <span className="muted">Generation stopped — this answer was not saved.</span>}
        {message.status === 'complete' && message.truncated && (
          <span className="muted">This answer reached the length limit and may be incomplete.</span>
        )}
        {(message.status === 'error' || message.status === 'failed') && (
          <span className="message-error" role="alert">
            {message.errorMessage || 'Something went wrong.'}
            {canRetry && <button type="button" className="btn btn-link btn-sm" onClick={() => onRetry(message.id)}>Retry</button>}
          </span>
        )}
      </div>
    </article>
  );
});

const SCOPE_PAGE_SIZE = 100; // the backend's maximum page size
const SCOPE_MAX_PAGES = 5;

async function fetchReadyDocuments() {
  const fetchPage = page => documentApi.list({ page, limit: SCOPE_PAGE_SIZE, status: 'ready', sort: 'name' });
  const first = await fetchPage(1);
  const batches = [first?.documents || []];
  const totalPages = first?.pagination?.totalPages;
  if (Number.isFinite(totalPages)) {
    // The first page says how many there are: fetch the rest at the same time
    const rest = Math.max(0, Math.min(totalPages, SCOPE_MAX_PAGES) - 1);
    const results = await Promise.all(Array.from({ length: rest }, (_, i) => fetchPage(i + 2)));
    batches.push(...results.map(r => r?.documents || []));
  } else {
    for (let page = 2; page <= SCOPE_MAX_PAGES && batches[page - 2].length >= SCOPE_PAGE_SIZE; page += 1) {
      batches.push((await fetchPage(page))?.documents || []);
    }
  }
  // Offset pages can overlap when documents change between requests
  return mergeById([], batches.flat().filter(d => d.status === 'ready'));
}

/**
 * Phase 5.4: ready documents of the organization, for the "Ask about" scope. Fails quietly.
 * Audit FE-15: asks the server for ready documents only, sorted by name, and pages through
 * them (up to 500); it used to show only the ready ones among the newest 50 documents.
 * The last known list is shown while it refreshes (utils/listCache).
 */
function useReadyDocuments(organizationId) {
  const [docs, setDocs] = useState([]);
  useEffect(() => {
    let live = true;
    const key = listKey('documents', organizationId, { scope: 'ready' });
    setDocs((organizationId && readList(key)) || []);
    if (!organizationId) return undefined;
    const version = listCacheVersion();
    fetchReadyDocuments().then((all) => {
      if (!live) return;
      writeList(key, all, version);
      setDocs(all);
    }).catch(() => {});
    return () => { live = false; };
  }, [organizationId]);
  return docs;
}

function Composer({ organizationId, onSend, onStop, streaming, disabled }) {
  const [text, setText] = useState('');
  const [scope, setScope] = useState('');
  const readyDocs = useReadyDocuments(organizationId);
  const scopeValid = !scope || readyDocs.some(d => d.id === scope);
  const [sending, setSending] = useState(false);
  const tooLong = text.length > MAX_QUESTION_LENGTH;
  const blocked = disabled || streaming || sending || !text.trim() || tooLong;

  const submit = async () => {
    if (blocked) return;
    const question = text.trim();
    setSending(true);
    setText('');
    try {
      const ok = await onSend(question, scope && scopeValid ? [scope] : undefined);
      if (ok === false) setText(question);
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <form className="composer" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <div className="composer-box">
        <label htmlFor="composer-input" className="visually-hidden">Ask a question</label>
        <textarea
          id="composer-input"
          className="input composer-input"
          rows={1}
          placeholder="Ask a question about your documents…"
          value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={onKeyDown}
          disabled={disabled}
          aria-invalid={tooLong}
        />
        <div className="composer-actions">
          {readyDocs.length > 1 && (
            <label className={`composer-scope ${scope && scopeValid ? 'scoped' : ''}`}>
              <span className="visually-hidden">Ask about</span>
              <Icon name="fileText" size={14} />
              <select className="input input-sm" aria-label="Ask about" value={scopeValid ? scope : ''} onChange={e => setScope(e.target.value)} disabled={disabled}>
                <option value="">All documents</option>
                {readyDocs.map(d => <option key={d.id} value={d.id}>{d.filename || d.original_name}</option>)}
              </select>
            </label>
          )}
          {tooLong && <span className="small text-danger" role="status">{text.length}/{MAX_QUESTION_LENGTH}</span>}
          {streaming ? (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onStop}><Icon name="square" size={13} /> Stop generating</button>
          ) : (
            <button type="submit" className="btn btn-primary btn-sm" disabled={blocked}>
              {sending ? 'Sending…' : 'Send'}
            </button>
          )}
        </div>
      </div>
    </form>
  );
}
