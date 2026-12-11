/**
 * Audit / security-event metadata sanitizing (Phase 5.6).
 *
 * Applied on every write, and again on read (older rows were written before this existed).
 *  - keys that look like credentials (password, token, secret, key, authorization, cookie) are dropped;
 *  - strings are redacted (URL credentials, bearer tokens, JWTs, configured secrets, token-shaped
 *    values) and capped; email addresses and checksums are kept (audit entries record them);
 *  - depth, array length and total size are bounded, so one entry can never grow without limit.
 * Dates become ISO strings (audit BE-07: invitation expiresAt / acceptedAt were silently dropped);
 * other values that are not JSON scalars, arrays or plain objects are dropped.
 */

const { redactCredentials } = require('../middleware/error-handler');

const SENSITIVE_KEY = /pass(word)?|token|secret|api[-_]?key|authori[sz]ation|cookie|credential/i;
const MAX_STRING = 300;
const MAX_ARRAY = 20;
const MAX_DEPTH = 3;
const MAX_BYTES = 4096;

function clean(value, depth) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const redacted = redactCredentials(value);
    return redacted.length > MAX_STRING ? `${redacted.slice(0, MAX_STRING)}…` : redacted;
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (depth >= MAX_DEPTH) return undefined;
  if (Array.isArray(value)) {
    return value.slice(0, MAX_ARRAY).map(v => clean(v, depth + 1)).filter(v => v !== undefined);
  }
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(k)) continue;
      const c = clean(v, depth + 1);
      if (c !== undefined) out[k.slice(0, 64)] = c;
    }
    return out;
  }
  return undefined; // functions, Buffers, class instances, undefined
}

/** Sanitized plain object (never null); `{ truncated: true }` when it would exceed MAX_BYTES. */
function sanitizeMetadata(metadata) {
  const out = clean(metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {}, 0) || {};
  return Buffer.byteLength(JSON.stringify(out)) > MAX_BYTES ? { truncated: true } : out;
}

module.exports = { sanitizeMetadata, SENSITIVE_KEY, MAX_STRING, MAX_BYTES };
