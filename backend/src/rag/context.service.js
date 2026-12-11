/**
 * RAG Context Builder Service
 * Formats retrieved document chunks into clean, structured context for LLM prompt injection defense.
 * Strictly bounds context size and clearly demarcates document content as untrusted reference data.
 */

const env = require('../config/env');

// Document text and earlier chat turns are untrusted: they must not be able to forge any delimiter
// of the prompt (cloudflare-llm.provider buildPrompt, chat.service history): source markers,
// history markers (audit RAG-06), the '---' fence line, and lines opening like the prompt's own
// 'Question:' / 'Answer:' or a history turn's 'User:' / 'Assistant:'.
const MARKER_RE = /\[\s*(END OF SOURCE|DOCUMENT SOURCE|END OF PRIOR CONVERSATION HISTORY|PRIOR CONVERSATION HISTORY)[^\]]*\]/gi;
const FENCE_LINE_RE = /^[ \t]*-{3,}[ \t]*$/gm;
const ROLE_LINE_RE = /^([ \t]*)(question|answer|user|assistant)[ \t]*:/gim;
const neutralize = (text) => String(text || '')
  .replace(MARKER_RE, '[marker removed]')
  .replace(FENCE_LINE_RE, '- - -')
  .replace(ROLE_LINE_RE, '$1$2 -');
const singleLine = (text) => neutralize(text).replace(/[\r\n]+/g, ' ').slice(0, 255);
// Phase 5.4: identical passages (the same file uploaded twice, repeated boilerplate) are sent once.
const dedupeKey = (text) => String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();

class ContextService {
  /**
   * Constructs a structured context block from verified document chunks.
   *
   * @param {Array<object>} chunks - List of retrieved chunks
   * @param {number} maxChars - Maximum characters allowed in context
   * @returns {{ contextText: string, sources: Array<object> }}
   */
  buildContext(chunks = [], maxChars = env.RAG_MAX_CONTEXT_CHARS || 15000) {
    if (!Array.isArray(chunks) || chunks.length === 0) {
      return { contextText: '', sources: [] };
    }

    const formattedSources = [];
    const contextSections = [];
    let currentTotalChars = 0;
    const seen = new Set();

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const key = dedupeKey(chunk.content);
      if (key && seen.has(key)) continue; // chunks arrive best-first: the best-scoring copy is kept
      if (key) seen.add(key);
      const sourceNum = contextSections.length + 1;
      const pageInfo = chunk.pageStart
        ? (chunk.pageEnd && chunk.pageEnd !== chunk.pageStart ? `${chunk.pageStart}-${chunk.pageEnd}` : `${chunk.pageStart}`)
        : 'N/A';

      // Clean chunk text
      const cleanContent = neutralize(chunk.content).trim();
      const sectionHeader = `[DOCUMENT SOURCE ${sourceNum}]\nDocument: ${singleLine(chunk.documentName) || 'Document'}\nPages: ${pageInfo}\nContent:\n`;
      const sectionFooter = `\n[END OF SOURCE ${sourceNum}]\n`;

      const candidateSection = `${sectionHeader}${cleanContent}${sectionFooter}`;
      if (currentTotalChars + candidateSection.length > maxChars && contextSections.length > 0) {
        // Exceeds max context size -> stop adding further chunks
        break;
      }

      contextSections.push(candidateSection);
      currentTotalChars += candidateSection.length;

      formattedSources.push({
        sourceNumber: sourceNum,
        documentId: chunk.documentId,
        chunkId: chunk.chunkId,
        documentName: chunk.documentName,
        chunkIndex: chunk.chunkIndex,
        pageStart: chunk.pageStart || null,
        pageEnd: chunk.pageEnd || null,
        score: chunk.score,
      });
    }

    const contextText = contextSections.join('\n');
    return {
      contextText,
      sources: formattedSources,
    };
  }
}

module.exports = require('../observability/instrument').instrumentContext(new ContextService());
module.exports.neutralizePromptMarkers = neutralize;
