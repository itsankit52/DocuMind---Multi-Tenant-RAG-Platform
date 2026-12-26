/**
 * Download an object into memory, continuing after a dropped or stalled connection from the last
 * byte received instead of failing the whole attempt (which starts again from zero after the
 * job's retry delay and uses up one of its attempts).
 *
 * Only network-level errors are continued. Anything the storage service answers (missing object,
 * access denied, ...) and any unknown error is thrown at once, unchanged, so the job's own
 * retry / dead-letter rules still decide about it.
 *
 * Bounded: gives up after `maxStalledTries` tries in a row that brought no new data, and starts
 * no further try after `deadlineMs`.
 *
 * A continued download is pieced together from several responses, so it is checked: same ETag, the
 * requested range, the full length, and the SHA-256 recorded at upload when there is one.
 */
const crypto = require('crypto');

const NETWORK_ERRORS = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN',
  'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'ERR_STREAM_PREMATURE_CLOSE',
]);

const DEFAULTS = {
  idleTimeoutMs: 30000, // no response, or no new bytes, for this long: treat as dropped
  maxStalledTries: 5,
  baseDelayMs: 1000, // 1, 2, 4, 8 s between tries without progress
  deadlineMs: 600000, // well inside JOB_LOCK_TIMEOUT_MINUTES (default 30)
};

const stalled = ms => Object.assign(new Error(`no data received for ${ms / 1000}s`), { code: 'ETIMEDOUT' });

/** Wait for `promise` at most `ms`; a stream that arrives after that is closed, not leaked. */
function openWithin(promise, ms) {
  let timer;
  let late = false;
  promise.then((stream) => {
    if (late && stream && typeof stream.destroy === 'function') stream.on('error', () => {}).destroy();
  }, () => {});
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { late = true; reject(stalled(ms)); }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** The continued response must be the rest of the same object. */
function checkContinuation(headers, { offset, total, etag }) {
  const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(headers['content-range'] || '');
  if (!range || Number(range[1]) !== offset || (total !== null && Number(range[2]) !== total)) {
    throw new Error('storage did not return the requested part of the file');
  }
  if (etag && headers.etag && headers.etag !== etag) throw new Error('the stored file changed during the download');
}

/**
 * @param {(offset: number) => Promise<import('stream').Readable>} open - starts reading at `offset`
 * @param {{ sha256?: string, onResume?: (info: object) => void }} [options] - plus DEFAULTS overrides
 * @returns {Promise<Buffer>}
 */
async function downloadToBuffer(open, options = {}) {
  const { sha256, onResume = () => {}, idleTimeoutMs, maxStalledTries, baseDelayMs, deadlineMs } = { ...DEFAULTS, ...options };
  const startedAt = Date.now();
  const parts = [];
  let received = 0;
  let total = null; // full size, once the first response has said it
  let etag = null;
  let resumes = 0;
  let stalledTries = 0;

  for (;;) {
    const offset = received;
    let stream;
    let timer;
    try {
      stream = await openWithin(open(offset), idleTimeoutMs);
      const headers = stream.headers || {};
      if (offset > 0) {
        checkContinuation(headers, { offset, total, etag });
      } else {
        total = /^\d+$/.test(headers['content-length'] || '') ? Number(headers['content-length']) : null;
        etag = headers.etag || null;
      }
      const watch = () => {
        clearTimeout(timer);
        timer = setTimeout(() => stream.destroy(stalled(idleTimeoutMs)), idleTimeoutMs);
      };
      watch();
      for await (const chunk of stream) {
        parts.push(chunk);
        received += chunk.length;
        watch();
      }
      break;
    } catch (err) {
      if (stream) stream.destroy();
      if (total !== null && received === total) break; // dropped after the last byte
      if (!NETWORK_ERRORS.has(err.code)) throw err;
      stalledTries = received > offset ? 1 : stalledTries + 1;
      if (stalledTries >= maxStalledTries || Date.now() - startedAt >= deadlineMs) throw err;
      resumes += 1;
      onResume({ resumes, received, total, code: err.code });
      await new Promise((resolve) => { setTimeout(resolve, baseDelayMs * 2 ** (stalledTries - 1)); });
    } finally {
      clearTimeout(timer);
    }
  }

  const buffer = Buffer.concat(parts);
  if (total !== null && buffer.length !== total) throw new Error(`incomplete file: ${buffer.length} of ${total} bytes`);
  if (resumes > 0 && sha256 && crypto.createHash('sha256').update(buffer).digest('hex') !== sha256.toLowerCase()) {
    throw new Error('the downloaded file does not match its recorded checksum');
  }
  return buffer;
}

module.exports = { downloadToBuffer, DEFAULTS };
