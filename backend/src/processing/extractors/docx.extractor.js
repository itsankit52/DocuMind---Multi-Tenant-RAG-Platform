const mammoth = require('mammoth');
const { assertInflatedSizeWithin } = require('../../documents/docx-signature');

/**
 * Extracts raw text from a DOCX buffer.
 * @param {Buffer} buffer
 * @returns {Promise<{ fullText: string, pages: Array<{ pageNumber: number, text: string }>, numPages: number }>}
 */
async function extractDocxText(buffer) {
  if (!buffer || buffer.length === 0) {
    throw new Error('DOCX buffer is empty or invalid.');
  }

  // Decompression bomb guard: inflate with a hard output cap BEFORE the parser sees the file.
  // The same file always fails the same way, so the error is permanent (no retries).
  try {
    assertInflatedSizeWithin(buffer);
  } catch (err) {
    const rejected = new Error(`Unsupported document: DOCX archive rejected (${err.message}).`);
    rejected.permanent = true;
    throw rejected;
  }

  try {
    const result = await mammoth.extractRawText({ buffer });
    const fullText = (result.value || '').trim();

    return {
      fullText,
      pages: [
        {
          pageNumber: 1,
          text: fullText,
        },
      ],
      numPages: 1,
      messages: result.messages,
    };
  } catch (err) {
    // Audit DOC-09: the archive already passed the size/structure guard above, so a parser
    // failure here is a property of the file (missing or malformed document part): permanent.
    const failed = new Error(`Unsupported document: The DOCX file could not be read (${err.message}).`);
    failed.permanent = true;
    throw failed;
  }
}

module.exports = {
  extractDocxText,
};
