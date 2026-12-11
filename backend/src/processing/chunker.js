const env = require('../config/env');

/**
 * Splits text or pages into deterministic overlapping chunks with page metadata.
 *
 * @param {Array<{ pageNumber: number, text: string }>} pages - Normalized pages
 * @param {object} [options]
 * @param {number} [options.chunkSize]
 * @param {number} [options.chunkOverlap]
 * @param {number} [options.maxChunks]
 * @returns {Array<{ chunkIndex: number, content: string, pageStart: number, pageEnd: number, characterCount: number }>}
 */
function createChunks(pages, options = {}) {
  const chunkSize = options.chunkSize || env.CHUNK_SIZE || 1000;
  const chunkOverlap = options.chunkOverlap !== undefined ? options.chunkOverlap : (env.CHUNK_OVERLAP || 150);
  const maxChunks = options.maxChunks || env.MAX_CHUNKS_PER_DOCUMENT || 5000;

  if (chunkOverlap >= chunkSize) {
    throw new Error(`Invalid chunk configuration: overlap (${chunkOverlap}) must be less than chunkSize (${chunkSize})`);
  }

  const chunks = [];
  let currentChunkText = '';
  let chunkIndex = 0;

  // Audit DOC-02: page attribution follows the characters actually in each chunk. `spans` lists
  // where each page's text starts inside currentChunkText ([{ offset, page }], ascending), so
  // the overlap carried into the next chunk keeps the page it came from.
  let spans = [];
  const pageAt = (offset) => {
    let page = spans[0].page;
    for (const s of spans) {
      if (s.offset > offset) break;
      page = s.page;
    }
    return page;
  };
  /** The spans covering currentChunkText from `from` on, re-based to start at 0. */
  const spansFrom = (from) => spans
    .filter((s, i) => i === spans.length - 1 || spans[i + 1].offset > from)
    .map(s => ({ offset: Math.max(0, s.offset - from), page: s.page }));
  /** [pageStart, pageEnd] of currentChunkText, measured on its first and last visible character. */
  const currentRange = () => {
    const lead = currentChunkText.length - currentChunkText.trimStart().length;
    return [pageAt(lead), pageAt(currentChunkText.trimEnd().length - 1)];
  };
  const push = (content, pageStart, pageEnd) => {
    if (chunks.length >= maxChunks) {
      throw new Error(`Document exceeded maximum chunk limit of ${maxChunks} chunks.`);
    }
    chunks.push({ chunkIndex: chunkIndex++, content, pageStart, pageEnd, characterCount: content.length });
  };

  // Flatten pages with page markers to track pageStart and pageEnd
  const segments = [];
  for (const page of pages) {
    if (!page.text || page.text.trim().length === 0) continue;
    // Split page into paragraphs
    const paragraphs = page.text.split('\n\n').filter(p => p.trim().length > 0);
    for (const para of paragraphs) {
      segments.push({
        text: para.trim(),
        pageNumber: page.pageNumber,
      });
    }
  }

  if (segments.length === 0) {
    return [];
  }

  // Iterate over segments to construct chunks
  for (const { text: segmentText, pageNumber: pageNum } of segments) {
    if (currentChunkText.length === 0) {
      // If a single segment is larger than chunkSize, sub-split it by sentences/words
      if (segmentText.length > chunkSize) {
        for (const part of splitLargeText(segmentText, chunkSize, chunkOverlap)) push(part.text, pageNum, pageNum);
      } else {
        currentChunkText = segmentText;
        spans = [{ offset: 0, page: pageNum }];
      }
    } else if (currentChunkText.length + 2 + segmentText.length <= chunkSize) {
      spans.push({ offset: currentChunkText.length + 2, page: pageNum });
      currentChunkText += '\n\n' + segmentText;
    } else {
      // Current chunk is full -> save it
      push(currentChunkText, ...currentRange());

      // The next chunk starts with the tail of this one (on the page that tail came from)
      const overlapText = getOverlapText(currentChunkText, chunkOverlap);
      if (overlapText) {
        spans = spansFrom(currentChunkText.length - overlapText.length);
        spans.push({ offset: overlapText.length + 2, page: pageNum });
        currentChunkText = overlapText + '\n\n' + segmentText;
      } else {
        spans = [{ offset: 0, page: pageNum }];
        currentChunkText = segmentText;
      }

      // If the newly formed chunk is still oversized, handle it
      if (currentChunkText.length > chunkSize) {
        const parts = splitLargeText(currentChunkText, chunkSize, chunkOverlap);
        for (const part of parts.slice(0, -1)) push(part.text, pageAt(part.start), pageAt(part.end - 1));
        const last = parts[parts.length - 1];
        spans = spansFrom(last.start);
        currentChunkText = last.text;
      }
    }
  }

  // Push final remaining chunk
  const finalText = currentChunkText.trim();
  if (finalText.length > 0) push(finalText, ...currentRange());

  return chunks;
}

/**
 * Extracts the tail of a text string up to max overlap characters, breaking at a word boundary.
 */
function getOverlapText(text, overlapSize) {
  if (!text || overlapSize <= 0) return '';
  if (text.length <= overlapSize) return text;

  const slice = text.slice(-overlapSize);
  const firstSpace = slice.indexOf(' ');
  if (firstSpace !== -1 && firstSpace < slice.length - 10) {
    return slice.slice(firstSpace + 1);
  }
  return slice;
}

/**
 * Splits oversized continuous text into chunks with overlap.
 * Returns [{ text, start, end }]: each trimmed part and where it lies in `text` (DOC-02).
 */
function splitLargeText(text, chunkSize, chunkOverlap) {
  const parts = [];
  const add = (from, to) => {
    const raw = text.slice(from, to);
    const trimmed = raw.trim();
    if (trimmed.length === 0) return;
    const start = from + (raw.length - raw.trimStart().length);
    parts.push({ text: trimmed, start, end: start + trimmed.length });
  };
  let start = 0;

  while (start < text.length) {
    let end = start + chunkSize;
    if (end >= text.length) {
      add(start, text.length);
      break;
    }

    // Try to break at a sentence or word boundary near end
    let breakIdx = text.lastIndexOf('. ', end);
    if (breakIdx <= start + chunkOverlap) {
      breakIdx = text.lastIndexOf(' ', end);
    }
    if (breakIdx <= start + chunkOverlap) {
      breakIdx = end;
    }

    add(start, breakIdx);

    start = breakIdx - chunkOverlap;
    if (start >= end) {
      start = end;
    }
  }

  return parts;
}

module.exports = {
  createChunks,
  normalizeText: require('./normalizer').normalizeText,
};
