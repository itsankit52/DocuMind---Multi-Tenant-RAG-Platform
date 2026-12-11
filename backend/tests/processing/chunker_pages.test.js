/**
 * Audit DOC-02: each chunk's pageStart/pageEnd must be exactly the pages its text comes from.
 * Pure function, no services. Every page is written with one letter (page 1 = "a", 2 = "b", ...),
 * so the pages a chunk really contains can be read off its characters, even from a cut word.
 */
const { createChunks } = require('../../src/processing/chunker');

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const pagesIn = (content) => [...new Set(content.replace(/[^a-z]/g, ''))].map(ch => LETTERS.indexOf(ch) + 1);

function expectExactPages(chunks) {
  expect(chunks.length).toBeGreaterThan(0);
  for (const c of chunks) {
    const pages = pagesIn(c.content);
    expect([c.chunkIndex, c.pageStart, c.pageEnd]).toEqual([c.chunkIndex, Math.min(...pages), Math.max(...pages)]);
  }
}

test('six 400-character pages (the audit reproduction) get exact page ranges', () => {
  const pages = [1, 2, 3, 4, 5, 6].map(p => ({ pageNumber: p, text: `${LETTERS[p - 1].repeat(4)} `.repeat(80).trim() }));
  const chunks = createChunks(pages, { chunkSize: 1000, chunkOverlap: 150 });
  // Before the fix: 1-3, 1-5, 1-6.
  expect(chunks.map(c => `${c.pageStart}-${c.pageEnd}`)).toEqual(['1-2', '2-4', '4-6']);
  expectExactPages(chunks);
});

test('a short page followed by long ones: the flushed chunk does not claim the next page', () => {
  const pages = [
    { pageNumber: 1, text: 'aaaa '.repeat(5).trim() },
    { pageNumber: 2, text: 'bbbb '.repeat(30).trim() },
    { pageNumber: 3, text: 'cccc '.repeat(30).trim() },
  ];
  expectExactPages(createChunks(pages, { chunkSize: 160, chunkOverlap: 20 }));
});

test('random documents: paragraphs, oversized pages, sentence breaks, many sizes and overlaps', () => {
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let checked = 0;
  for (let t = 0; t < 400; t += 1) {
    const pages = [];
    for (let p = 1; p <= 1 + Math.floor(rnd() * 10); p += 1) {
      let text = '';
      for (let w = Math.floor(rnd() * 300); w > 0; w -= 1) {
        text += LETTERS[p - 1].repeat(1 + Math.floor(rnd() * 9));
        const r = rnd();
        text += r < 0.08 ? '\n\n' : r < 0.15 ? '. ' : r < 0.17 ? '' : ' ';
      }
      pages.push({ pageNumber: p, text });
    }
    const chunkSize = [40, 120, 300, 1000][t % 4];
    const chunkOverlap = [0, 10, 30][t % 3];
    const chunks = createChunks(pages, { chunkSize, chunkOverlap, maxChunks: 100000 });
    if (chunks.length === 0) continue;
    expectExactPages(chunks);
    checked += chunks.length;
  }
  expect(checked).toBeGreaterThan(1000);
});
