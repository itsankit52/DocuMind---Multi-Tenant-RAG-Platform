const path = require('path');
const { Worker } = require('worker_threads');

// Resource limits: a crafted PDF can declare an enormous page tree or make text extraction
// spin. Both are deterministic for a given file, so these failures are permanent (no retry).
const MAX_PDF_PAGES = 2000;
const PDF_EXTRACTION_TIMEOUT_MS = 3 * 60 * 1000;
const THREAD_FILE = path.join(__dirname, 'pdf.thread.js');

/**
 * One long-lived extraction thread per thread file, reused for every PDF and handling one request
 * at a time. Not one thread per document: a terminated thread that had loaded pdf.js (an ES
 * module) is not fully freed by Node (~18 MB each, measured on Node 24), and dozens of them
 * crashed the process. The thread is replaced only after a timeout or a crash.
 * Unref'd: an idle thread never keeps the process alive; a pending request's timer does.
 */
const threads = new Map(); // threadFile -> { worker, pending: { id, resolve, reject } | null }
const queues = new Map(); // threadFile -> promise chain (one request at a time per thread)
let nextId = 1;

/** Live extraction threads (for one thread file, or all). Tests: a timed-out thread must be gone. */
const activeExtractionThreads = (threadFile) => (threadFile ? (threads.has(threadFile) ? 1 : 0) : threads.size);

function permanent(message) {
  const err = new Error(`Unsupported document: ${message}`);
  err.permanent = true;
  return err;
}

function discard(threadFile, entry, error) {
  if (threads.get(threadFile) === entry) threads.delete(threadFile);
  entry.worker.terminate().catch(() => {});
  const { pending } = entry;
  entry.pending = null;
  if (pending) pending.reject(error);
}

function threadFor(threadFile) {
  let entry = threads.get(threadFile);
  if (entry) return entry;
  const worker = new Worker(threadFile);
  entry = { worker, pending: null };
  const current = entry;
  threads.set(threadFile, current);
  worker.on('message', (msg) => {
    const { pending } = current;
    if (!pending || !msg || msg.id !== pending.id) return;
    current.pending = null;
    pending.resolve(msg);
  });
  worker.on('error', (err) => discard(threadFile, current, new Error(`PDF extraction failed: ${err.message}`)));
  worker.on('exit', (code) => discard(threadFile, current, new Error(`PDF extraction failed: extraction thread exited (${code})`)));
  worker.unref(); // after the listeners: attaching a 'message' listener refs the thread again
  return current;
}

function runOnThread(threadFile, data, maxPages, timeoutMs) {
  return new Promise((resolve, reject) => {
    const entry = threadFor(threadFile);
    const id = nextId++;
    const timer = setTimeout(() => {
      discard(threadFile, entry, permanent(`PDF text extraction took longer than ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    entry.pending = {
      id,
      resolve: (msg) => { clearTimeout(timer); resolve(msg); },
      reject: (err) => { clearTimeout(timer); reject(err); },
    };
    // The private copy's memory moves to the thread (no second copy; the caller's buffer untouched)
    entry.worker.postMessage({ id, data, maxPages }, [data.buffer]);
  });
}

/**
 * Extracts text page-by-page from a PDF buffer with pdf.js (legacy build).
 *
 * Audit SEC-07: pdf.js 4 is an ES module, so it runs in a worker thread (pdf.thread.js), which
 * loads it with Node's own module loader. On timeout the thread is terminated, so a runaway
 * parse really stops instead of running on in the background.
 *
 * @param {Buffer} buffer
 * @returns {Promise<{ fullText: string, pages: Array<{ pageNumber: number, text: string }>, numPages: number }>}
 */
async function extractPdfText(buffer, { maxPages = MAX_PDF_PAGES, timeoutMs = PDF_EXTRACTION_TIMEOUT_MS, threadFile = THREAD_FILE } = {}) {
  if (!buffer || buffer.length === 0) {
    throw new Error('PDF buffer is empty or invalid.');
  }

  const data = new Uint8Array(buffer);
  const run = (queues.get(threadFile) || Promise.resolve())
    .then(() => runOnThread(threadFile, data, maxPages, timeoutMs));
  queues.set(threadFile, run.catch(() => {}));
  const result = await run;

  if (!result || !result.ok) {
    const message = (result && result.message) || 'unknown error';
    if (result && result.permanent) throw permanent(message);
    throw new Error(`PDF extraction failed: ${message}`);
  }

  const { pages, numPages } = result;
  const fullText = pages.map((p) => p.text).join('\n\n').trim();
  return {
    fullText,
    pages: pages.length > 0 ? pages : [{ pageNumber: 1, text: fullText }],
    numPages: numPages || 1,
  };
}

module.exports = {
  extractPdfText,
  activeExtractionThreads,
  MAX_PDF_PAGES,
  PDF_EXTRACTION_TIMEOUT_MS,
};
