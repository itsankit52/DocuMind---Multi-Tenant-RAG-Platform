import { memo, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { canWrite, useAuth } from '../context/AuthContext';
import { useConversations } from '../hooks/useConversations';
import { useChat } from '../hooks/useChat';
import { ConversationSidebar } from '../components/ConversationSidebar';
import { MessageContent } from '../components/MessageContent';
import { CitationList } from '../components/CitationList';
import { Alert, EmptyState, Spinner } from '../components/Feedback';
import { formatTime } from '../utils/format';
import { documentApi } from '../api/endpoints';
import { Icon, LogoMark } from '../components/Icon';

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

  // A question typed before any conversation existed: send it once the new one is loaded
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

  const onNew = async () => {
    const conv = await createConversation();
    if (conv) navigate(`/chat/${conv.id}`);
  };

  const onDelete = async (id) => {
    await convs.remove(id);
    if (id === conversationId) navigate('/chat', { replace: true });
  };

  const onSend = async (question, documentIds) => {
    if (conversationId) return chat.send(question, { documentIds });
    const conv = await createConversation(question.slice(0, 60));
    if (!conv) return false;
    navigate(`/chat/${conv.id}`, { state: { pendingQuestion: question, pendingScope: documentIds } });
    return true;
  };

  const notFound = chat.loadError?.status === 404;

  return (
    <div className="chat-page">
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

  // Follow new tokens while the user is at the bottom; don't yank them if they scrolled up.
  // Scroll only the list itself (scrollIntoView would also scroll the page on small screens).
  useEffect(() => {
    const el = listRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [chat.messages]);

  if (chat.loading) return <div className="message-list"><Spinner label="Loading messages…" /></div>;

  return (
    <div className="message-list" ref={listRef} onScroll={onScroll} aria-busy={chat.streaming}>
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

/** Phase 5.4: ready documents of the organization, for the "Ask about" scope. Fails quietly. */
function useReadyDocuments(organizationId) {
  const [docs, setDocs] = useState([]);
  useEffect(() => {
    let live = true;
    setDocs([]);
    if (!organizationId) return undefined;
    Promise.resolve().then(() => documentApi.list({ page: 1, limit: 50 }))
      .then(r => live && setDocs((r?.documents || []).filter(d => d.status === 'ready')), () => {});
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
          <label className="small composer-scope">
            <span className="visually-hidden">Ask about</span>
            <select className="input input-sm" aria-label="Ask about" value={scopeValid ? scope : ''} onChange={e => setScope(e.target.value)} disabled={disabled}>
              <option value="">All documents</option>
              {readyDocs.map(d => <option key={d.id} value={d.id}>{d.original_name || d.filename}</option>)}
            </select>
          </label>
        )}
        {tooLong && <span className="small text-danger">{text.length}/{MAX_QUESTION_LENGTH}</span>}
        {streaming ? (
          <button type="button" className="btn btn-secondary" onClick={onStop}><Icon name="square" size={13} /> Stop generating</button>
        ) : (
          <button type="submit" className="btn btn-primary" disabled={blocked}>
            {sending ? 'Sending…' : 'Send'}
          </button>
        )}
      </div>
      </div>
    </form>
  );
}
