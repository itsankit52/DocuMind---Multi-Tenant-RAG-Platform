const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');

// Resource limits: a crafted PDF can declare an enormous page tree or make text extraction
// spin. Both are deterministic for a given file, so these failures are permanent (no retry).
const MAX_PDF_PAGES = 2000;
const PDF_EXTRACTION_TIMEOUT_MS = 3 * 60 * 1000;

function permanent(message) {
  const err = new Error(`Unsupported document: ${message}`);
  err.permanent = true;
  return err;
}

/**
 * Extracts text page-by-page from a PDF buffer using pdfjs-dist legacy build.
 *
 * @param {Buffer} buffer
 * @returns {Promise<{ fullText: string, pages: Array<{ pageNumber: number, text: string }>, numPages: number }>}
 */
async function extractPdfText(buffer, { maxPages = MAX_PDF_PAGES, timeoutMs = PDF_EXTRACTION_TIMEOUT_MS } = {}) {
  if (!buffer || buffer.length === 0) {
    throw new Error('PDF buffer is empty or invalid.');
  }

  let loadingTask = null;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(permanent(`PDF text extraction took longer than ${Math.round(timeoutMs / 1000)}s.`)), timeoutMs);
  });
  try {
    return await Promise.race([extract(), timeout]);
  } finally {
    clearTimeout(timer);
    // Stops pdf.js work still running after a timeout; harmless after success.
    if (loadingTask) loadingTask.destroy().catch(() => {});
  }

  async function extract() {
  try {
    const uint8 = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    loadingTask = pdfjsLib.getDocument({
      data: uint8,
      disableFontFace: true,
      isEvalSupported: false,
      useSystemFonts: true,
    });

    const doc = await loadingTask.promise;
    const numPages = doc.numPages;
    if (numPages > maxPages) throw permanent(`PDF has ${numPages} pages; the limit is ${maxPages}.`);
    const pages = [];

    for (let pageNum = 1; pageNum <= numPages; pageNum++) {
      const page = await doc.getPage(pageNum);
      const textContent = await page.getTextContent();
      const pageText = textContent.items
        .map((item) => (item.str !== undefined ? item.str : ''))
        .join(' ')
        .trim();

      if (pageText.length > 0) {
        pages.push({
          pageNumber: pageNum,
          text: pageText,
        });
      }
    }

    const fullText = pages.map((p) => p.text).join('\n\n').trim();

    return {
      fullText,
      pages: pages.length > 0 ? pages : [{ pageNumber: 1, text: fullText }],
      numPages: numPages || 1,
    };
  } catch (err) {
    if (err && err.permanent) throw err;
    throw new Error(`PDF extraction failed: ${err.message}`);
  }
  }
}

module.exports = {
  extractPdfText,
  MAX_PDF_PAGES,
  PDF_EXTRACTION_TIMEOUT_MS,
};
