#!/usr/bin/env node
/**
 * Re-index documents whose chunks were embedded by another embedding model/version
 * (e.g. the pre-Cloudflare nomic-embed-text vectors) into the current versioned collection.
 *
 *   node scripts/reindex-documents.js                      # DRY RUN (default): report only
 *   node scripts/reindex-documents.js --org <uuid>         # limit to one organization
 *   node scripts/reindex-documents.js --limit 20           # at most N documents per run
 *   node scripts/reindex-documents.js --include-failed     # also re-queue documents in 'failed'
 *   node scripts/reindex-documents.js --all                # EVERY ready document, whatever its
 *                                                          # embedding version (rebuild after the
 *                                                          # Qdrant collection was lost; audit INF-05)
 *   node scripts/reindex-documents.js --org <uuid> --doc <uuid>  # one document (any version)
 *   node scripts/reindex-documents.js --apply              # actually queue reprocessing jobs
 *
 * How it works: each selected document is re-queued through the SAME path as
 * POST /api/documents/:id/reprocess (job row + transactional outbox + RabbitMQ publish, audit
 * entry with no human actor). The worker then re-extracts, re-chunks and re-embeds it with the
 * current provider and writes the vectors to QDRANT_COLLECTION. Nothing is processed in this
 * script and no vector or collection is deleted (the legacy collection stays untouched).
 *
 * Idempotent: documents with an active job (pending/queued/processing/retrying) are skipped,
 * and (without --all / --doc) documents whose chunks already carry the current embedding_version
 * are not selected, so re-running only picks up what is still outstanding. --all re-queues every
 * ready document on each run: use --limit and the dry run to pace it against the AI quota.
 *
 * Tenant isolation: documents are listed per organization inside withTenantTransaction (RLS).
 * Run with the same environment as the API (DATABASE_URL, RABBITMQ_*, CLOUDFLARE_* ...).
 */

const path = require('path');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Published Workers AI price for @cf/baai/bge-base-en-v1.5 (neurons per 1M input tokens)
const BGE_BASE_NEURONS_PER_M_TOKENS = 6058;

function parseArgs(argv) {
  const args = { apply: false, org: null, doc: null, all: false, limit: Infinity, includeFailed: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') args.apply = true;
    else if (a === '--include-failed') args.includeFailed = true;
    else if (a === '--all') args.all = true;
    else if (a === '--org') args.org = argv[++i];
    else if (a === '--doc') args.doc = argv[++i];
    else if (a === '--limit') args.limit = Number(argv[++i]);
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (args.org !== null && !UUID_RE.test(args.org || '')) throw new Error('--org must be an organization UUID');
  if (args.doc !== null && !UUID_RE.test(args.doc || '')) throw new Error('--doc must be a document UUID');
  // Documents are read per organization under RLS, so one document needs its organization.
  if (args.doc !== null && args.org === null) throw new Error('--doc requires --org <organization uuid>');
  if (!(args.limit === Infinity || (Number.isInteger(args.limit) && args.limit > 0))) {
    throw new Error('--limit must be a positive integer');
  }
  return args;
}

/**
 * Documents of the current tenant (call inside withTenantTransaction) to re-queue:
 *   default — ready documents with a chunk from another embedding version
 *   all     — every ready document, whatever its version (after the collection was lost)
 *   docId   — only that document, whatever its version
 *   includeFailed — also documents in 'failed'
 */
async function findCandidates(client, { version, includeFailed = false, all = false, docId = null }) {
  const { rows } = await client.query(
    `SELECT d.id, d.status,
            EXISTS (SELECT 1 FROM document_processing_jobs j
                    WHERE j.document_id = d.id
                      AND j.status IN ('pending', 'queued', 'processing', 'retrying')) AS has_active_job,
            (SELECT COUNT(*) FROM document_chunks c WHERE c.document_id = d.id)::int AS chunk_count,
            (SELECT COALESCE(SUM(c.character_count), 0) FROM document_chunks c WHERE c.document_id = d.id)::bigint AS char_count
       FROM documents d
      WHERE d.deleted_at IS NULL
        AND ($4::uuid IS NULL OR d.id = $4::uuid)
        AND (
              (d.status = 'ready' AND ($3::boolean OR EXISTS (
                  SELECT 1 FROM document_chunks c
                   WHERE c.document_id = d.id AND c.embedding_version IS DISTINCT FROM $1)))
           OR ($2::boolean AND d.status = 'failed')
            )
      ORDER BY d.created_at`,
    [version, includeFailed, all || docId !== null, docId],
  );
  return rows;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0]);
    return 0;
  }

  const env = require('../src/config/env');
  const { pool } = require('../src/db');
  const { withTenantTransaction } = require('../src/db/transaction');
  const embeddingService = require('../src/embeddings/embedding.service');
  const documentService = require('../src/documents/document.service');
  const rabbitmqService = require('../src/queue/rabbitmq.service');

  const version = embeddingService.version;
  console.log(`Mode: ${args.apply ? 'APPLY (jobs will be queued)' : 'DRY RUN (no changes)'}`);
  console.log(`Selection: ${args.doc ? `document ${args.doc}` : args.all ? 'ALL ready documents' : 'ready documents with other embedding versions'}${args.includeFailed ? ' + failed documents' : ''}`);
  console.log(`Target embedding version: ${version}`);
  console.log(`Target Qdrant collection: ${env.QDRANT_COLLECTION}`);
  if (env.QDRANT_LEGACY_COLLECTION) console.log(`Legacy collection (left untouched): ${env.QDRANT_LEGACY_COLLECTION}`);

  const orgIds = args.org
    ? [args.org.toLowerCase()]
    : (await pool.query("SELECT id FROM organizations WHERE status = 'active' ORDER BY created_at")).rows.map(r => r.id);

  const totals = { candidates: 0, skippedActive: 0, queued: 0, failed: 0, chunks: 0, chars: 0 };
  let remaining = args.limit;

  try {
    for (const orgId of orgIds) {
      if (remaining <= 0) break;
      const docs = await withTenantTransaction(orgId, (client) => findCandidates(client, {
        version, includeFailed: args.includeFailed, all: args.all, docId: args.doc,
      }));

      for (const doc of docs) {
        if (remaining <= 0) break;
        totals.candidates++;
        if (doc.has_active_job) {
          totals.skippedActive++;
          console.log(`  skip   org=${orgId} doc=${doc.id} (job already active)`);
          continue;
        }
        remaining--;
        totals.chunks += doc.chunk_count;
        totals.chars += Number(doc.char_count);
        if (!args.apply) {
          console.log(`  would  org=${orgId} doc=${doc.id} status=${doc.status} chunks=${doc.chunk_count}`);
          continue;
        }
        try {
          const res = await documentService.reprocessDocument({ orgId, documentId: doc.id, userId: null });
          totals.queued++;
          console.log(`  queued org=${orgId} doc=${doc.id} job=${res.jobId}`);
        } catch (err) {
          totals.failed++;
          console.error(`  ERROR  org=${orgId} doc=${doc.id}: ${err.message}`);
        }
      }
    }
  } finally {
    await rabbitmqService.close().catch(() => {});
    await pool.end().catch(() => {});
  }

  // Rough cost estimate (≈4 characters per token); real usage is shown in the Cloudflare dashboard.
  const estTokens = Math.ceil(totals.chars / 4);
  const estNeurons = Math.ceil((estTokens / 1e6) * BGE_BASE_NEURONS_PER_M_TOKENS);
  console.log('\nSummary');
  console.log(`  candidates:            ${totals.candidates}`);
  console.log(`  skipped (active job):  ${totals.skippedActive}`);
  console.log(`  ${args.apply ? 'queued' : 'would queue'}:${args.apply ? '                ' : '           '}${args.apply ? totals.queued : totals.candidates - totals.skippedActive}`);
  if (args.apply) console.log(`  errors:                ${totals.failed}`);
  console.log(`  chunks to re-embed:    ${totals.chunks} (~${estTokens} tokens, ~${estNeurons} neurons for ${embeddingService.model}; free allocation is 10,000 neurons/day)`);
  if (!args.apply) console.log('\nDry run only. Re-run with --apply to queue the jobs.');
  return totals.failed > 0 ? 1 : 0;
}

module.exports = { parseArgs, findCandidates };

if (require.main === module) {
  process.chdir(path.join(__dirname, '..'));
  main().then(code => process.exit(code)).catch(err => {
    console.error(`reindex-documents failed: ${err.message}`);
    process.exit(1);
  });
}
