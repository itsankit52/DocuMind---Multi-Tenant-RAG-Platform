/**
 * Audit DOC-09: a corrupt PDF or DOCX fails permanently (no retries) with a readable message,
 * and users see that message (src/documents/job-error.js).
 */
const { extractPdfText } = require('../../src/processing/extractors/pdf.extractor');
const { extractDocxText } = require('../../src/processing/extractors/docx.extractor');
const { publicJobError } = require('../../src/documents/job-error');
const { createTestPdf, buildZip } = require('../fixtures/document.fixtures');

test('a file that is not a valid PDF: permanent, readable', async () => {
  const err = await extractPdfText(Buffer.from('%PDF-1.4\nthis is not a pdf at all')).catch(e => e);
  expect(err).toBeInstanceOf(Error);
  expect(err.permanent).toBe(true);
  expect(err.message).toBe('Unsupported document: The file is not a valid PDF.');
  expect(publicJobError(err.message)).toBe('The file is not a valid PDF.');
});

test('a valid PDF still extracts on the same thread afterwards', async () => {
  const res = await extractPdfText(await createTestPdf(['still works']));
  expect(res.fullText || res.pages.map(p => p.text).join(' ')).toContain('still works');
});

test('a DOCX archive without a document part: permanent, readable', async () => {
  const buffer = buildZip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'docProps/app.xml': '<Properties/>',
  });
  const err = await extractDocxText(buffer).catch(e => e);
  expect(err.permanent).toBe(true);
  expect(err.message).toMatch(/^Unsupported document: The DOCX file could not be read \(/);
  expect(publicJobError(err.message)).toBe('The DOCX file could not be read. It may be damaged.');
});
