/**
 * Small helpers of the chat stream service (src/conversations/chat-stream.service.js), kept in
 * their own module so that file stays readable: fixed client-facing error messages, the internal
 * failure type, abort racing, timing and the citation shape sent to the client.
 */

const usageGuard = require('../ai/usage-guard');

// Fixed client-facing errors. Never include upstream/internal error text.
const STREAM_ERRORS = Object.freeze({
  RETRIEVAL_ERROR: 'Unable to search your documents right now. Please try again.',
  LLM_STREAM_ERROR: 'Unable to generate a response.',
  RESPONSE_TOO_LARGE: 'The response exceeded the maximum allowed length and was stopped.',
  PERSISTENCE_ERROR: 'The response could not be saved. Please try again.',
  INTERNAL_ERROR: 'An unexpected error occurred.',
  AI_QUOTA_EXHAUSTED: usageGuard.QUOTA_MESSAGE, // audit RAG-07
});

class StreamFailure extends Error {
  constructor(code, cause) {
    super(code);
    this.code = code;
    this.cause = cause;
  }
}

/** Reject as soon as the signal aborts, even if `promise` itself cannot be cancelled. */
function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    // Audit BE-01: nobody awaits `promise` any more; a later rejection must not go unhandled.
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

/** Whole milliseconds since an hrtime.bigint() timestamp. */
function msSince(start) {
  return Math.round(Number(process.hrtime.bigint() - start) / 1e6);
}

function toCitationDto(c) {
  return {
    id: c.id,
    documentId: c.document_id,
    chunkId: c.chunk_id,
    documentName: c.document_name,
    chunkIndex: c.chunk_index,
    page: c.page_number,
    relevanceScore: c.relevance_score,
  };
}

module.exports = { STREAM_ERRORS, StreamFailure, raceAbort, msSince, toCitationDto };
