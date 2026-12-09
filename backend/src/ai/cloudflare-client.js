/**
 * Cloudflare Workers AI REST client (server-side only).
 *
 *   POST {base}/accounts/{accountId}/ai/run/{model}          — inference (JSON or SSE stream)
 *   GET  {base}/accounts/{accountId}/ai/models/search?search= — model metadata (no inference)
 *
 * Responsibilities:
 *   - Bearer-token auth. The token is only ever placed in the Authorization header; it never
 *     appears in errors, logs or metrics.
 *   - Per-request timeout (CLOUDFLARE_TIMEOUT_MS). For streams it covers the wait for response
 *     headers; idle gaps inside a stream are bounded by the LLM provider.
 *   - Error classification into CloudflareAIError { kind, status, code, retryable }.
 *   - Bounded retry (CLOUDFLARE_MAX_RETRIES) with exponential backoff + full jitter, only for
 *     transient failures (network, timeout, 408, 429 capacity/rate limit, 5xx). Authentication,
 *     validation, unknown-model and daily-allocation (code 3036) errors are never retried.
 *     A Retry-After longer than CLOUDFLARE_RETRY_MAX_DELAY_MS is not waited out.
 *
 * Error codes: https://developers.cloudflare.com/workers-ai/platform/errors/
 */

const { Agent } = require('undici');
const env = require('../config/env');
const { metrics, safe } = require('../observability/metrics');

const ACCOUNT_ID_RE = /^[0-9a-f]{32}$/i;
const MODEL_ID_RE = /^@(cf|hf)\/[A-Za-z0-9._-]+\/[A-Za-z0-9._:-]+$/;

const CF_CODES = Object.freeze({
  DAILY_ALLOCATION_EXHAUSTED: 3036, // 429 — free neurons used up until 00:00 UTC
  CAPACITY_EXCEEDED: 3040,          // 429 — transient
  REQUEST_TOO_LARGE: 3006,          // 413
  NO_SUCH_MODEL: 5007,              // 400
  INVALID_MODEL_ID: 3042,           // 404
  MODEL_DEPRECATED: 5028,           // 410
  REQUIRES_PAID_PLAN: 5035,         // 403
});

// Kinds that a later retry (by the client or by the job queue) cannot fix.
const PERMANENT_KINDS = new Set(['config', 'auth', 'quota', 'model_unavailable', 'invalid_request', 'payload_too_large', 'malformed']);

class CloudflareAIError extends Error {
  /**
   * @param {string} message - safe, credential-free description
   * @param {object} info - { kind, status, code, retryable, retryAfterMs }
   */
  constructor(message, { kind, status = null, code = null, retryable = false, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'CloudflareAIError';
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
    this.permanent = PERMANENT_KINDS.has(kind);
  }
}

function abortError() {
  const err = new Error('Cloudflare Workers AI request aborted.');
  err.name = 'AbortError';
  return err;
}

/** Provider error text is truncated and stripped of control characters before it is surfaced. */
function safeText(value, max = 200) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, max).trim();
}

/** First { code, message } from a Cloudflare v4 envelope, if any. */
function envelopeError(body) {
  const first = body && Array.isArray(body.errors) && body.errors.length > 0 ? body.errors[0] : null;
  if (!first || typeof first !== 'object') return { code: null, message: '' };
  const code = Number.isFinite(Number(first.code)) ? Number(first.code) : null;
  return { code, message: safeText(first.message) };
}

function parseRetryAfter(header) {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

/** Map a non-2xx (or success:false) response to a CloudflareAIError. */
function classifyHttpError(status, body, retryAfterHeader) {
  const { code, message } = envelopeError(body);
  const detail = message ? `: ${message}` : '';
  const prefix = `Cloudflare Workers AI error (${status}${code ? `/${code}` : ''})`;
  const make = (kind, retryable, extra = {}) =>
    new CloudflareAIError(`${prefix} [${kind}]${detail}`, { kind, status, code, retryable, ...extra });

  if (code === CF_CODES.DAILY_ALLOCATION_EXHAUSTED) return make('quota', false);
  if (code === CF_CODES.NO_SUCH_MODEL || code === CF_CODES.INVALID_MODEL_ID || code === CF_CODES.MODEL_DEPRECATED ||
      code === CF_CODES.REQUIRES_PAID_PLAN || status === 404 || status === 410) {
    return make('model_unavailable', false);
  }
  if (code === CF_CODES.REQUEST_TOO_LARGE || status === 413) return make('payload_too_large', false);
  if (status === 401 || status === 403) return make('auth', false);
  if (status === 429) return make('rate_limit', true, { retryAfterMs: parseRetryAfter(retryAfterHeader) });
  if (status === 408) return make('timeout', true);
  if (status >= 500) return make('upstream', true, { retryAfterMs: parseRetryAfter(retryAfterHeader) });
  if (status >= 400) return make('invalid_request', false);
  return make('upstream', false); // 2xx with success:false
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Phase 3.6: shared keep-alive pool for Workers AI. fetch's default pool closes a connection after
 * ~4 s idle, so a chat question arriving after a pause paid a new TCP + TLS handshake before the
 * embedding call and again before the LLM call. Idle connections are kept 60 s (bounded by the
 * server's Keep-Alive hint up to 120 s). TLS verification stays on; no credentials live in the pool.
 * Shared by the embedding and LLM providers (one origin).
 */
let sharedDispatcher = null;
function sharedAgent() {
  if (!sharedDispatcher || sharedDispatcher.closed || sharedDispatcher.destroyed) {
    sharedDispatcher = new Agent({ connections: 16, keepAliveTimeout: 60000, keepAliveMaxTimeout: 120000, connect: { timeout: 10000 } });
  }
  return sharedDispatcher;
}

class CloudflareAIClient {
  constructor(config = {}) {
    this.accountId = config.accountId !== undefined ? config.accountId : env.CLOUDFLARE_ACCOUNT_ID;
    this.apiToken = config.apiToken !== undefined ? config.apiToken : env.CLOUDFLARE_API_TOKEN;
    this.baseUrl = (config.baseUrl || env.CLOUDFLARE_API_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = config.timeoutMs || env.CLOUDFLARE_TIMEOUT_MS;
    this.maxRetries = config.maxRetries !== undefined ? config.maxRetries : env.CLOUDFLARE_MAX_RETRIES;
    this.retryBaseDelayMs = config.retryBaseDelayMs !== undefined ? config.retryBaseDelayMs : env.CLOUDFLARE_RETRY_BASE_DELAY_MS;
    this.retryMaxDelayMs = config.retryMaxDelayMs !== undefined ? config.retryMaxDelayMs : env.CLOUDFLARE_RETRY_MAX_DELAY_MS;
    this.healthCacheTtlMs = config.healthCacheTtlMs !== undefined ? config.healthCacheTtlMs : env.CLOUDFLARE_HEALTH_CACHE_TTL_MS;
    this._healthCache = new Map();
    this.dispatcher = config.dispatcher || sharedAgent();
    // apiToken must never be enumerable on a logged/serialized client object
    Object.defineProperty(this, 'apiToken', { enumerable: false, writable: true, value: this.apiToken });
  }

  /** Throws a non-retryable config error when credentials are missing or malformed. */
  assertConfigured() {
    if (!this.accountId || !ACCOUNT_ID_RE.test(this.accountId)) {
      throw new CloudflareAIError('Cloudflare Workers AI is not configured: CLOUDFLARE_ACCOUNT_ID is missing or invalid.', { kind: 'config' });
    }
    if (!this.apiToken) {
      throw new CloudflareAIError('Cloudflare Workers AI is not configured: CLOUDFLARE_API_TOKEN is missing.', { kind: 'config' });
    }
  }

  static assertModelId(model) {
    if (typeof model !== 'string' || !MODEL_ID_RE.test(model)) {
      throw new CloudflareAIError(`Invalid Cloudflare Workers AI model identifier: '${safeText(model, 100)}'.`, { kind: 'config' });
    }
    return model;
  }

  _url(path) {
    return `${this.baseUrl}/accounts/${this.accountId}${path}`;
  }

  /** Full-jitter exponential backoff, capped; honours a bounded Retry-After. */
  _backoffMs(attempt, retryAfterMs) {
    const exp = Math.min(this.retryMaxDelayMs, this.retryBaseDelayMs * 2 ** attempt);
    const jittered = Math.floor(Math.random() * exp);
    return retryAfterMs != null ? Math.max(retryAfterMs, jittered) : jittered;
  }

  /** Run fn(attempt) with bounded retries for retryable CloudflareAIErrors. */
  async _withRetry(operation, signal, fn) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn(attempt);
      } catch (err) {
        const retryable = err instanceof CloudflareAIError && err.retryable;
        const retryAfterTooLong = retryable && err.retryAfterMs != null && err.retryAfterMs > this.retryMaxDelayMs;
        if (!retryable || retryAfterTooLong || attempt >= this.maxRetries || (signal && signal.aborted)) {
          if (err instanceof CloudflareAIError) {
            safe(() => metrics.aiProviderErrors.inc({ operation, kind: err.kind }));
          }
          throw err;
        }
        safe(() => metrics.aiProviderRetries.inc({ operation }));
        await sleep(this._backoffMs(attempt, err.retryAfterMs), signal);
      }
    }
  }

  /**
   * One HTTP attempt. Resolves { response, controller, release } once headers arrived.
   * The header timeout is cleared before resolving; `release()` detaches the caller's signal.
   */
  async _send(url, { method = 'GET', body, signal, accept = 'application/json' }) {
    if (signal && signal.aborted) throw abortError();
    const controller = new AbortController();
    const forwardAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', forwardAbort, { once: true });
    const release = () => { if (signal) signal.removeEventListener('abort', forwardAbort); };

    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.timeoutMs);
    try {
      const response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          Accept: accept,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
        dispatcher: this.dispatcher,
      });
      return { response, controller, release, timer, isTimedOut: () => timedOut };
    } catch (err) {
      clearTimeout(timer);
      release();
      if (signal && signal.aborted) throw abortError();
      if (timedOut) {
        throw new CloudflareAIError(`Cloudflare Workers AI request timed out after ${this.timeoutMs}ms.`, { kind: 'timeout', retryable: true });
      }
      const reason = safeText((err && err.cause && err.cause.code) || (err && err.message) || 'unknown', 80);
      throw new CloudflareAIError(`Cloudflare Workers AI network error: ${reason}.`, { kind: 'network', retryable: true });
    }
  }

  /** Read a JSON body (bounded by the same timeout); malformed bodies are classified. */
  async _readJson(sent, signal) {
    const { response, timer, release, isTimedOut } = sent;
    let text;
    try {
      text = await response.text();
    } catch (err) {
      if (signal && signal.aborted) throw abortError();
      if (isTimedOut()) {
        throw new CloudflareAIError(`Cloudflare Workers AI request timed out after ${this.timeoutMs}ms.`, { kind: 'timeout', retryable: true });
      }
      throw new CloudflareAIError('Cloudflare Workers AI response body could not be read.', { kind: 'network', retryable: true });
    } finally {
      clearTimeout(timer);
      release();
    }
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { response, body };
  }

  _checkEnvelope(response, body) {
    if (!response.ok) {
      throw classifyHttpError(response.status, body, response.headers.get('retry-after'));
    }
    if (!body || typeof body !== 'object') {
      throw new CloudflareAIError('Cloudflare Workers AI returned a malformed (non-JSON) response.', { kind: 'malformed', status: response.status });
    }
    if (body.success === false) {
      throw classifyHttpError(response.status, body, null);
    }
  }

  /**
   * Non-streaming inference. Returns the envelope's `result` object.
   * @param {string} model
   * @param {object} input - model input (e.g. { text: [...] } or { messages, max_tokens })
   * @param {object} [opts] - { signal, operation }
   */
  async run(model, input, { signal, operation = 'run' } = {}) {
    this.assertConfigured();
    CloudflareAIClient.assertModelId(model);
    const url = this._url(`/ai/run/${model}`);
    return this._withRetry(operation, signal, async () => {
      const sent = await this._send(url, { method: 'POST', body: input, signal });
      const { response, body } = await this._readJson(sent, signal);
      this._checkEnvelope(response, body);
      if (!body.result || typeof body.result !== 'object') {
        throw new CloudflareAIError('Cloudflare Workers AI response is missing the result payload.', { kind: 'malformed', status: response.status });
      }
      return body.result;
    });
  }

  /**
   * Streaming inference (SSE). Retries happen only before any stream byte is consumed.
   * Resolves { body: ReadableStream, controller, release } — the caller must call release()
   * and cancel the reader when done. `controller.abort()` cancels the upstream request.
   */
  async runStream(model, input, { signal, operation = 'stream' } = {}) {
    this.assertConfigured();
    CloudflareAIClient.assertModelId(model);
    const url = this._url(`/ai/run/${model}`);
    return this._withRetry(operation, signal, async () => {
      const sent = await this._send(url, { method: 'POST', body: { ...input, stream: true }, signal, accept: 'text/event-stream' });
      const { response, controller, release, timer } = sent;
      const contentType = response.headers.get('content-type') || '';
      if (!response.ok || !contentType.includes('text/event-stream')) {
        // Error responses (and non-stream bodies) are JSON envelopes
        const { body } = await this._readJson(sent, signal);
        this._checkEnvelope(response, body);
        throw new CloudflareAIError('Cloudflare Workers AI did not return an event stream.', { kind: 'malformed', status: response.status });
      }
      clearTimeout(timer);
      if (!response.body || typeof response.body.getReader !== 'function') {
        release();
        throw new CloudflareAIError('Cloudflare Workers AI streaming response body is missing.', { kind: 'malformed', status: response.status });
      }
      return { body: response.body, controller, release };
    });
  }

  /**
   * Lightweight readiness probe: verifies credentials and that every model is listed for the
   * account, WITHOUT running inference (no neurons consumed). Cached for healthCacheTtlMs.
   * @param {string[]} models
   * @returns {Promise<{status: 'healthy'|'unhealthy', models?: object, error?: string}>}
   */
  async healthCheck(models) {
    const key = [...models].sort().join('|');
    const cached = this._healthCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    let value;
    try {
      this.assertConfigured();
      const found = {};
      for (const model of models) {
        CloudflareAIClient.assertModelId(model);
        const url = `${this._url('/ai/models/search')}?search=${encodeURIComponent(model)}`;
        const sent = await this._send(url, { method: 'GET' });
        const { response, body } = await this._readJson(sent);
        this._checkEnvelope(response, body);
        const items = Array.isArray(body.result) ? body.result : [];
        found[model] = items.some(item => item && (item.name === model || item.id === model));
      }
      const missing = Object.entries(found).filter(([, ok]) => !ok).map(([m]) => m);
      value = missing.length === 0
        ? { status: 'healthy', models: found }
        : { status: 'unhealthy', models: found, error: `Model(s) not available to this account: ${missing.join(', ')}` };
    } catch (err) {
      value = { status: 'unhealthy', error: err.message };
    }
    // Failures are cached briefly so a recovered provider is noticed quickly
    const ttl = value.status === 'healthy' ? this.healthCacheTtlMs : Math.min(this.healthCacheTtlMs, 10000);
    this._healthCache.set(key, { value, expiresAt: Date.now() + ttl });
    return value;
  }

  clearHealthCache() {
    this._healthCache.clear();
  }
}

module.exports = {
  CloudflareAIClient,
  CloudflareAIError,
  classifyHttpError,
  abortError,
  CF_CODES,
  ACCOUNT_ID_RE,
  MODEL_ID_RE,
};
