/**
 * Worker-thread body of pdf.extractor.js (audit SEC-07). Runs pdf.js (an ES module since v4) with
 * Node's own module loader. Long-lived: pdf.js is loaded once, then each message
 * { id, data, maxPages } is answered with
 *   { id, ok: true, pages: [{ pageNumber, text }], numPages }   or
 *   { id, ok: false, message, permanent }.
 * The parent sends one request at a time and terminates this thread on timeout, which really
 * stops a runaway parse.
 */
const { parentPort } = require('worker_threads');
const { pathToFileURL } = require('url');

const QUIET_WARNINGS = ['Warning: Cannot polyfill', 'Warning: Cannot load "@napi-rs/canvas" package'];

async function loadPdfjs() {
  // pdf.js warns at load that it cannot load its optional canvas package (omitted from the image)
  // and so cannot polyfill browser drawing APIs (DOMMatrix, Path2D, ...). Only rendering needs
  // them; text extraction does not. Drop exactly those warnings so worker logs stay readable.
  const log = console.log;
  console.log = (...args) => {
    if (typeof args[0] === 'string' && QUIET_WARNINGS.some(w => args[0].startsWith(w))) return;
    log(...args);
  };
  try {
    return await import(pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
  } finally {
    console.log = log;
  }
}

let pdfjs = null;

// Audit DOC-09: pdf.js errors that the same bytes always produce. Retrying them only delays the
// failure, so they are permanent, with a readable message.
const PERMANENT_ERRORS = {
  PasswordException: 'The PDF is password-protected.',
  InvalidPDFException: 'The file is not a valid PDF.',
  FormatError: 'The PDF is damaged.',
};

async function extract({ data, maxPages }) {
  if (!pdfjs) pdfjs = loadPdfjs();
  const pdfjsLib = await pdfjs;
  const loadingTask = pdfjsLib.getDocument({
    data,
    disableFontFace: true,
    isEvalSupported: false, // CVE-2024-4367 hardening, kept although 4.x is not affected
    useSystemFonts: true,
  });
  try {
    const doc = await loadingTask.promise;
    const numPages = doc.numPages;
    if (numPages > maxPages) {
      return { ok: false, permanent: true, message: `PDF has ${numPages} pages; the limit is ${maxPages}.` };
    }
    const pages = [];
    for (let pageNum = 1; pageNum <= numPages; pageNum++) {
      const page = await doc.getPage(pageNum);
      const textContent = await page.getTextContent();
      const text = textContent.items
        .map((item) => (item.str !== undefined ? item.str : ''))
        .join(' ')
        .trim();
      if (text.length > 0) pages.push({ pageNumber: pageNum, text });
    }
    return { ok: true, pages, numPages };
  } finally {
    await loadingTask.destroy().catch(() => {});
  }
}

parentPort.on('message', (request) => {
  extract(request).then(
    (result) => parentPort.postMessage({ id: request.id, ...result }),
    (err) => {
      const known = err && Object.prototype.hasOwnProperty.call(PERMANENT_ERRORS, err.name) ? PERMANENT_ERRORS[err.name] : null;
      parentPort.postMessage({ id: request.id, ok: false, permanent: Boolean(known), message: known || (err && err.message) || String(err) });
    },
  );
});
