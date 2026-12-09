#!/usr/bin/env node
/**
 * READ-ONLY consistency report between PostgreSQL and Qdrant (Phase 5.7).
 *
 *   node scripts/check-vector-consistency.js                 # every organization
 *   node scripts/check-vector-consistency.js --org <uuid>    # one organization
 *   node scripts/check-vector-consistency.js --limit 200     # at most N ready documents per organization
 *
 * For every READY document: the number of its chunks in PostgreSQL that carry the current
 * embedding version, against the number of points in QDRANT_COLLECTION for the same organization,
 * document and embedding version (exact count). A mismatch means the document should be
 * reprocessed (scripts/reindex-documents.js, or Reprocess in the UI). Also reports deleted
 * documents whose storage/vector cleanup is still pending or has given up (migration 020).
 *
 * Writes nothing: no point, chunk, document or job is changed, and no reprocessing is queued.
 * Output: ids and counts only (no filenames, no content). Exit code 1 when anything is
 * inconsistent. Runs with the API's environment (DATABASE_URL, QDRANT_*); each organization is
 * read inside its own tenant transaction (RLS).
 * Cost: one Qdrant count request per ready document.
 */

const path = require('path');

process.chdir(path.join(__dirname, '..'));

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

async function main() {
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
                count(c.id)::int AS all_chunks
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
      let points;
      try {
        const res = await qdrant._request(`/collections/${encodeURIComponent(collection)}/points/count`, {
          method: 'POST',
          body: JSON.stringify({
            exact: true,
            filter: {
              must: [
                { key: 'organization_id', match: { value: organizationId } },
                { key: 'document_id', match: { value: doc.id } },
                { key: 'embedding_version', match: { value: version } },
              ],
            },
          }),
        });
        points = res && res.result ? res.result.count : null;
      } catch (err) {
        if (qdrant.isMissingCollectionError && qdrant.isMissingCollectionError(err)) points = 0;
        else throw err;
      }
      if (points === doc.chunks && doc.chunks > 0) {
        totals.consistent += 1;
      } else {
        totals.mismatched += 1;
        mismatches.push({ organizationId, documentId: doc.id, chunks: doc.chunks, chunksOtherVersion: doc.all_chunks - doc.chunks, points });
      }
    }
  }

  for (const m of mismatches) console.log(JSON.stringify({ mismatch: m }));
  console.log(JSON.stringify({ collection, embeddingVersion: version, ...totals }));
  await pool.end().catch(() => {});
  return totals.mismatched || totals.cleanupGaveUp ? 1 : 0;
}

main().then((code) => process.exit(code)).catch((err) => {
  const { redactString } = require('../src/observability/logger');
  console.error(`check-vector-consistency failed: ${err.name}: ${redactString(err.message)}`);
  process.exit(2);
});
