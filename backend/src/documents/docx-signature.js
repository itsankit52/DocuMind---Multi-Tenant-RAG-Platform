/**
 * Structural DOCX check for uploads: a .docx is a ZIP (OOXML package) whose central directory
 * lists [Content_Types].xml and word/document.xml. Only the central directory is read — nothing
 * is decompressed — so the check is cheap and cannot be turned into a zip bomb. Any ZIP that is
 * not a Word document (a renamed .zip, .xlsx, .jar, ...) or a truncated/corrupt archive fails.
 */

const EOCD_SIG = 0x06054b50;
const CDH_SIG = 0x02014b50;
const EOCD_MIN = 22;
const MAX_COMMENT = 0xffff;
const MAX_ENTRIES = 20000;
const REQUIRED = ['[Content_Types].xml', 'word/document.xml'];

/** Offset of the End Of Central Directory record, or -1. */
function findEocd(buf) {
  const stop = Math.max(0, buf.length - EOCD_MIN - MAX_COMMENT);
  for (let i = buf.length - EOCD_MIN; i >= stop; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG && i + EOCD_MIN + buf.readUInt16LE(i + 20) === buf.length) return i;
  }
  return -1;
}

/**
 * Central-directory records { name, method, compressedSize, uncompressedSize, localOffset },
 * or null if the archive is malformed (or ZIP64).
 */
function readCentralDirectory(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < EOCD_MIN) return null;
  const eocd = findEocd(buf);
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  const size = buf.readUInt32LE(eocd + 12);
  const offset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) return null; // ZIP64: not expected under the upload limit
  if (count > MAX_ENTRIES || offset + size > eocd) return null;

  const entries = [];
  let p = offset;
  for (let n = 0; n < count; n += 1) {
    if (p + 46 > offset + size || buf.readUInt32LE(p) !== CDH_SIG) return null;
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const end = p + 46 + nameLen;
    if (end > offset + size) return null;
    entries.push({
      name: buf.toString('utf8', p + 46, end),
      method: buf.readUInt16LE(p + 10),
      compressedSize: buf.readUInt32LE(p + 20),
      uncompressedSize: buf.readUInt32LE(p + 24),
      localOffset: buf.readUInt32LE(p + 42),
    });
    p = end + extraLen + commentLen;
  }
  return entries;
}

/** Entry names from the central directory, or null if the archive is malformed (or ZIP64). */
function listZipEntries(buf) {
  const entries = readCentralDirectory(buf);
  return entries && entries.map(e => e.name);
}

// Decompression-bomb limits. A real Word document expands a few times its size; a crafted
// ZIP can expand a thousandfold and exhaust the worker's memory inside the DOCX parser.
// Audit DOC-11: 50 MB (was 150 MB, large next to a 512 MB worker). Uploads are at most
// MAX_FILE_SIZE_MB (10 MB) and extracted text at most MAX_EXTRACTED_TEXT_MB (20 MB); images inside
// a DOCX are already compressed, so real documents stay far below this.
const MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_RATIO = 200; // per entry, for entries larger than 1 MB uncompressed

/**
 * Upload-time check from the central directory only (cheap, nothing is inflated). The sizes
 * are attacker-controlled, so the worker re-checks by actually inflating (inflatedSizeCheck).
 * Returns null when acceptable, otherwise a reason.
 */
function declaredSizeProblem(buf, limit = MAX_UNCOMPRESSED_BYTES) {
  const entries = readCentralDirectory(buf);
  if (!entries) return 'malformed archive';
  let total = 0;
  for (const e of entries) {
    total += e.uncompressedSize;
    if (total > limit) return 'expands beyond the size limit';
    if (e.uncompressedSize > 1024 * 1024 && e.uncompressedSize > MAX_RATIO * Math.max(e.compressedSize, 1)) {
      return 'suspicious compression ratio';
    }
  }
  return null;
}

/**
 * Worker-side check: inflate every entry with a hard output cap (memory stays bounded at
 * `limit`) and fail if the real total exceeds it, whatever the headers claim. Throws.
 */
function assertInflatedSizeWithin(buf, limit = MAX_UNCOMPRESSED_BYTES) {
  const zlib = require('zlib');
  const entries = readCentralDirectory(buf);
  if (!entries) throw new Error('malformed archive');
  let total = 0;
  for (const e of entries) {
    if (e.localOffset + 30 > buf.length || buf.readUInt32LE(e.localOffset) !== 0x04034b50) throw new Error('malformed archive');
    const start = e.localOffset + 30 + buf.readUInt16LE(e.localOffset + 26) + buf.readUInt16LE(e.localOffset + 28);
    const data = buf.subarray(start, start + e.compressedSize);
    const remaining = limit - total;
    let size;
    if (e.method === 0) {
      size = data.length;
    } else if (e.method === 8) {
      try {
        size = zlib.inflateRawSync(data, { maxOutputLength: remaining + 1 }).length;
      } catch (err) {
        if (err && err.code === 'ERR_BUFFER_TOO_LARGE') throw new Error('expands beyond the size limit');
        throw new Error('corrupt compressed data');
      }
    } else {
      throw new Error('unsupported compression method');
    }
    total += size;
    if (total > limit) throw new Error('expands beyond the size limit');
  }
  return total;
}

function isDocx(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) return false; // PK\x03\x04
  const names = listZipEntries(buf);
  if (!names) return false;
  const set = new Set(names.map(n => n.split('\\').join('/')));
  return REQUIRED.every(name => set.has(name));
}

module.exports = { isDocx, listZipEntries, declaredSizeProblem, assertInflatedSizeWithin, MAX_UNCOMPRESSED_BYTES };
