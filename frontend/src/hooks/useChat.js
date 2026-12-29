/**
 * Chat state for one conversation: loads persisted history from the backend and streams
 * new answers over SSE. The backend is the source of truth; local state only mirrors it
 * and shows in-flight progress.
 *
 * One AbortController per stream, aborted only by Stop: the backend then cancels generation and
 * saves no answer for that turn. Leaving the chat or switching conversation only DETACHES this
 * hook from the stream (audit FE-06): the request keeps running in the background, so the backend
 * finishes and saves the answer, which the conversation shows when opened again. Closing or
 * reloading the tab ends the request, which the backend treats like Stop. The question itself is
 * already saved when generation starts, so a Retry after a failure or drop sends it again and
 * history then shows it twice (the first without an answer).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { conversationApi } from '../api/endpoints';
import { streamChatMessage } from '../api/sse';

export const HISTORY_PAGE = 50; // messages loaded at once; older ones on request

let localSeq = 0;
const localId = (prefix) => `${prefix}-local-${Date.now()}-${++localSeq}`;
const newKey = () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : localId('key'));

function fromServer(m) {
  return {
    id: m.id,
    role: m.role,
    content: m.content,
    createdAt: m.created_at,
    citations: m.citations || [],
    status: 'complete',
    // Audit RAG-04: the answer hit the length limit
    truncated: m.metadata?.finishReason === 'length',
  };
}

export function useChat(conversationId, { onActivity } = {}) {
  const [messages, setMessages] = useState([]);
  const [conversation, setConversation] = useState(null);
  // Id whose history has finished loading; `loading` is derived so the first render
  // after a conversation change is already "loading" (no stale window to send in).
  const [loadedFor, setLoadedFor] = useState(null);
  const loading = !!conversationId && loadedFor !== conversationId;
  const [loadError, setLoadError] = useState(null);
  // Older messages than those shown: { more, loading, error }
  const [older, setOlder] = useState({ more: false });
  const olderController = useRef(null);
  const [streaming, setStreaming] = useState(false);
  const controllerRef = useRef(null);
  const sessionRef = useRef(null); // { detached } of the stream this hook is showing
  const streamingRef = useRef(false);
  const activityRef = useRef(onActivity);
  activityRef.current = onActivity;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const update = (id, patch) =>
    setMessages(prev => prev.map(m => (m.id === id ? { ...m, ...(typeof patch === 'function' ? patch(m) : patch) } : m)));

  // A conversation this page has just created has no history: its first question is sent without
  // waiting for a request that can only return an empty list. Kept in memory and used once, so a
  // reload, the back button or a remount loads the history from the backend as usual.
  const newConversation = useRef(null);
  const openNew = useCallback((conv) => { newConversation.current = conv; }, []);

  // Load history whenever the conversation changes; abort any in-flight load and detach from
  // any in-flight stream.
  useEffect(() => {
    setMessages([]);
    setConversation(null);
    setLoadError(null);
    setOlder({ more: false });
    if (!conversationId) return undefined;

    const loadController = new AbortController();
    const created = newConversation.current;
    newConversation.current = null;
    if (created?.id === conversationId) {
      setConversation(created);
      setLoadedFor(conversationId);
    } else {
      conversationApi.get(conversationId, { limit: HISTORY_PAGE, signal: loadController.signal })
        .then((result) => {
          setConversation(result?.conversation || null);
          setMessages((result?.messages || []).map(fromServer));
          setOlder({ more: !!result?.hasMore });
        })
        .catch((err) => { if (!err.cancelled) setLoadError(err); })
        .finally(() => { if (!loadController.signal.aborted) setLoadedFor(conversationId); });
    }

    return () => {
      loadController.abort();
      olderController.current?.abort();
      olderController.current = null;
      // Detach, do not abort: the answer is still generated and saved (FE-06)
      sessionRef.current?.detach();
      sessionRef.current = null;
      controllerRef.current = null;
      streamingRef.current = false;
      setStreaming(false);
    };
  }, [conversationId]);

  const send = useCallback(async (rawContent, { documentIds } = {}) => {
    const content = (rawContent || '').trim();
    if (!content || !conversationId || streamingRef.current) return false;

    streamingRef.current = true;
    setStreaming(true);
    const controller = new AbortController();
    controllerRef.current = controller;
    // detach() (conversation switch / unmount) stops this view from following the stream and
    // lets send() return at once, while the request itself runs on to the end.
    const session = { detached: false };
    const detachedSignal = new Promise((resolve) => {
      session.detach = () => { session.detached = true; resolve(); };
    });
    sessionRef.current = session;

    const userId = localId('user');
    const assistantId = localId('assistant');
    let started = false;
    setMessages(prev => [
      ...prev,
      { id: userId, role: 'user', content, documentIds, createdAt: new Date().toISOString(), citations: [], status: 'pending' },
      { id: assistantId, role: 'assistant', content: '', createdAt: null, citations: [], status: 'streaming' },
    ]);

    // Server ids replace local ids as events arrive
    let userKey = userId;
    let assistantKey = assistantId;

    try {
      const stream = Promise.resolve(streamChatMessage({
        conversationId,
        content,
        documentIds,
        signal: controller.signal,
        idempotencyKey: newKey(),
        onEvent: ({ event, data }) => {
          if (controller.signal.aborted || session.detached) return;
          if (event === 'start') {
            started = true;
            const serverId = data.userMessageId || userKey;
            update(userKey, { id: serverId, status: 'complete' });
            userKey = serverId;
          } else if (event === 'token' && typeof data.text === 'string') {
            update(assistantKey, m => ({ content: m.content + data.text }));
          } else if (event === 'citation') {
            update(assistantKey, m => ({ citations: [...m.citations, data] }));
          } else if (event === 'done') {
            const serverId = data.messageId || assistantKey;
            update(assistantKey, {
              id: serverId, status: 'complete', createdAt: new Date().toISOString(), truncated: data.finishReason === 'length',
            });
            assistantKey = serverId;
          } else if (event === 'error') {
            update(assistantKey, {
              status: 'error',
              errorMessage: typeof data.message === 'string' ? data.message : 'Unable to generate a response.',
            });
          }
        },
      }));
      stream.catch(() => {}); // a detached stream's failure has no view to report to
      await Promise.race([stream, detachedSignal]);
    } catch (err) {
      if (session.detached) return true; // this view moved on; nothing to show
      if (err.cancelled) {
        update(assistantKey, { status: 'stopped' });
        if (!started) update(userKey, { status: 'complete' });
      } else if (!started) {
        // Rejected before streaming began (e.g. 404/429): nothing was saved for this turn
        setMessages(prev => prev.filter(m => m.id !== assistantKey));
        update(userKey, { status: 'failed', errorMessage: err.message });
      } else {
        update(assistantKey, { status: 'error', errorMessage: err.message });
      }
    } finally {
      if (!session.detached) {
        if (controllerRef.current === controller) controllerRef.current = null;
        if (sessionRef.current === session) sessionRef.current = null;
        streamingRef.current = false;
        setStreaming(false);
        if (started) activityRef.current?.(conversationId);
      }
    }
    return true;
  }, [conversationId]);

  /** Put the page of messages before the first shown one in front of it. */
  const loadOlder = useCallback(async () => {
    const before = messagesRef.current[0]?.id;
    if (!conversationId || !before || olderController.current) return;
    const controller = new AbortController();
    olderController.current = controller;
    setOlder({ more: true, loading: true });
    try {
      const result = await conversationApi.get(conversationId, { limit: HISTORY_PAGE, before, signal: controller.signal });
      if (controller.signal.aborted) return;
      setMessages(prev => [...(result?.messages || []).map(fromServer), ...prev]);
      setOlder({ more: !!result?.hasMore });
    } catch (err) {
      if (!controller.signal.aborted) setOlder({ more: true, error: err });
    } finally {
      if (olderController.current === controller) olderController.current = null;
    }
  }, [conversationId]);

  const stop = useCallback(() => {
    controllerRef.current?.abort();
  }, []);

  /** Re-ask a question whose turn failed; removes the failed local entries first. */
  const retry = useCallback((messageId) => {
    if (streamingRef.current) return;
    const current = messagesRef.current;
    const idx = current.findIndex(m => m.id === messageId);
    if (idx === -1) return;
    const target = current[idx];
    const userMsg = target.role === 'user'
      ? target
      : [...current.slice(0, idx)].reverse().find(m => m.role === 'user');
    if (!userMsg) return;
    const drop = new Set([messageId, userMsg.id]);
    setMessages(prev => prev.filter(m => !drop.has(m.id)));
    send(userMsg.content, { documentIds: userMsg.documentIds });
  }, [send]);

  return { conversation, messages, loading, loadError, streaming, send, stop, retry, openNew, older, loadOlder };
}
