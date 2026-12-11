/**
 * Audit SEC-11: the raw job error (provider, Qdrant, storage or parser text) stays in the
 * database and the worker logs for operators. Users only ever see one of these fixed messages.
 */
const GENERIC = 'Processing failed. Try reprocessing the document.';

const RULES = [
  // Our own fixed text with only numbers in it: safe and useful as it is
  [/^Unsupported document: (PDF has \d+ pages; the limit is \d+\.)$/, (m) => m[1]],
  [/^Unsupported document: PDF text extraction took longer than \d+s\.$/, () => 'The PDF took too long to read.'],
  [/^Unsupported document: (The PDF is password-protected\.|The file is not a valid PDF\.|The PDF is damaged\.)$/, (m) => m[1]],
  [/^Unsupported document: The DOCX file could not be read/, () => 'The DOCX file could not be read. It may be damaged.'],
  [/^Unsupported document: DOCX archive rejected/, () => 'The DOCX file could not be opened safely. It may be damaged or too large when unpacked.'],
  [/^Unsupported document extension/, () => 'This file type is not supported.'],
  [/^Unsupported document/, () => 'This file could not be read. It may be damaged, encrypted or in an unsupported format.'],
  [/^(Document contains no extractable text|No valid chunks generated from extracted text)\.$/, () => 'The document contains no extractable text.'],
  [/^(Extracted text exceeded maximum allowed limit|Document exceeded maximum chunk limit)/, () => 'The document contains too much text to process.'],
  [/^Abandoned job superseded/, () => 'Replaced by a newer processing run.'],
  [/^Processing abandoned: worker lost/, () => 'Processing was interrupted. Try reprocessing the document.'],
];

/** User-safe message for a stored job error (null stays null). */
function publicJobError(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const text = String(raw);
  for (const [re, toMessage] of RULES) {
    const m = re.exec(text);
    if (m) return toMessage(m);
  }
  return GENERIC;
}

module.exports = { publicJobError, GENERIC };
