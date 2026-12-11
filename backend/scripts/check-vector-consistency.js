#!/usr/bin/env node
/**
 * READ-ONLY consistency report between PostgreSQL and Qdrant (Phase 5.7).
 *
 *   node scripts/check-vector-consistency.js                 # every organization
 *   node scripts/check-vector-consistency.js --org <uuid>    # one organization
 *   node scripts/check-vector-consistency.js --limit 200     # at most N ready documents per organization
 *
 * For every READY document: the ids of its chunks in PostgreSQL that carry the current embedding
 * version, against the ids of the points in QDRANT_COLLECTION for the same organization, document
 * and embedding version (audit DOC-05: ids, not counts — equal counts can hide vectors keyed by
 * the wrong chunk ids). Reported per document: chunks without a point ("missing") and points
 * without a chunk ("extra"). A mismatch means the document should be
 * reprocessed (scripts/reindex-documents.js, or Reprocess in the UI). Also reports deleted
 * documents whose storage/vector cleanup is still pending or has given up (migration 020).
 *
 * Writes nothing: no point, chunk, document or job is changed, and no reprocessing is queued.
 * Output: ids and counts only (no filenames, no content). Exit code 1 when anything is
 * inconsistent. Runs with the API's environment (DATABASE_URL, QDRANT_*); each organization is
 * read inside its own tenant transaction (RLS).
 * Cost: one Qdrant scroll request per 1000 points of each ready document.
 */

const path = require('path');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseArgs(argv) {
  const args = { limit: 1000 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--org') args.org = argv[++i];
    else if (argv[i] === '--limit') args.limit = Number(argv[++i]);
    else throw new Error(`Unknown argument ${argv[i]}`);
  }
  if (args.org && !UUID_RE.test(args.org)) throw new Error('--org must be an organization id');
  if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 10000) throw new Error('--limit must be 1..10000');
  return args;
}

/** Every point id of one document (tenant- and version-scoped), via paged scroll. */
async function pointIdsOf(qdrant, collection, organizationId, documentId, version) {
  const ids = [];
  let offset = null;
  do {
    const res = await qdrant._request(`/collections/${encodeURIComponent(collection)}/points/scroll`, {
      method: 'POST',
      body: JSON.stringify({
        limit: 1000,
        with_payload: false,
        with_vector: false,
        ...(offset !== null ? { offset } : {}),
        filter: {
          must: [
            { key: 'organization_id', match: { value: organizationId } },
            { key: 'document_id', match: { value: documentId } },
            { key: 'embedding_version', match: { value: version } },
          ],
        },
      }),
    });
    const result = (res && res.result) || {};
    for (const point of result.points || []) ids.push(String(point.id));
    offset = result.next_page_offset ?? null;
  } while (offset !== null);
  return ids;
}

/** Chunks without a point and points without a chunk. */
function compareIds(chunkIds, pointIds) {
  const chunks = new Set(chunkIds);
  const points = new Set(pointIds);
  return {
    missing: chunkIds.filter(id => !points.has(id)).length,
    extra: pointIds.filter(id => !chunks.has(id)).length,
  };
}

async function main() {
  process.chdir(path.join(__dirname, '..'));
  const args = parseArgs(process.argv.slice(2));
  const env = require('../src/config/env');
  const { pool } = require('../src/db');
  const { withTenantTransaction } = require('../src/db/transaction');
  const qdrant = require('../src/vector/qdrant.service');
  const embeddingService = require('../src/embeddings/embedding.service');
  const version = embeddingService.version;
  const collection = env.QDRANT_COLLECTION;

  const orgs = args.org
    ? [args.org]
    : (await pool.query('SELECT id FROM organizations ORDER BY created_at')).rows.map(r => r.id);

  const totals = { organizations: orgs.length, readyDocuments: 0, consistent: 0, mismatched: 0, cleanupPending: 0, cleanupGaveUp: 0 };
  const mismatches = [];

  for (const organizationId of orgs) {
    const { docs, cleanup } = await withTenantTransaction(organizationId, async (client) => {
      const { rows } = await client.query(
        `SELECT d.id, count(c.id) FILTER (WHERE c.embedding_version = $1)::int AS chunks,
                count(c.id)::int AS all_chunks,
                coalesce(array_agg(c.id::text) FILTER (WHERE c.embedding_version = $1), '{}') AS chunk_ids
           FROM documents d LEFT JOIN document_chunks c ON c.document_id = d.id
          WHERE d.deleted_at IS NULL AND d.status = 'ready'
          GROUP BY d.id ORDER BY d.id LIMIT $2`,
        [version, args.limit],
      );
      const { rows: [c] } = await client.query(
        `SELECT count(*) FILTER (WHERE cleanup_attempts < 10)::int AS pending,
                count(*) FILTER (WHERE cleanup_attempts >= 10)::int AS gave_up
           FROM documents WHERE deleted_at IS NOT NULL AND cleanup_completed_at IS NULL`,
      );
      return { docs: rows, cleanup: c };
    });
    totals.cleanupPending += cleanup.pending;
    totals.cleanupGaveUp += cleanup.gave_up;

    for (const doc of docs) {
      totals.readyDocuments += 1;
      let pointIds;
      try {
        pointIds = await pointIdsOf(qdrant, collection, organizationId, doc.id, version);
      } catch (err) {
        if (qdrant.isMissingCollectionError && qdrant.isMissingCollectionError(err)) pointIds = [];
        else throw err;
      }
      const { missing, extra } = compareIds(doc.chunk_ids, pointIds);
      if (doc.chunks > 0 && missing === 0 && extra === 0) {
        totals.consistent += 1;
      } else {
        totals.mismatched += 1;
        mismatches.push({
          organizationId, documentId: doc.id, chunks: doc.chunks, chunksOtherVersion: doc.all_chunks - doc.chunks,
          points: pointIds.length, missing, extra,
        });
      }
    }
  }

  for (const m of mismatches) console.log(JSON.stringify({ mismatch: m }));
  console.log(JSON.stringify({ collection, embeddingVersion: version, ...totals }));
  await pool.end().catch(() => {});
  return totals.mismatched || totals.cleanupGaveUp ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((err) => {
    const { redactString } = require('../src/observability/logger');
    console.error(`check-vector-consistency failed: ${err.name}: ${redactString(err.message)}`);
    process.exit(2);
  });
}

module.exports = { pointIdsOf, compareIds, parseArgs };
