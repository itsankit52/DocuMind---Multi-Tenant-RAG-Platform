/**
 * Phase 5.3 — retryable cleanup of a deleted document's stored file and vectors.
 *
 * deleteDocument() soft-deletes the row, then calls cleanupDeletedDocument() once. Success sets
 * documents.cleanup_completed_at; a failure only increments cleanup_attempts (the user's delete
 * already succeeded). The worker's maintenance run then retries documents deleted at least
 * MIN_AGE_MINUTES ago whose cleanup is incomplete (sweepDeletedDocuments), up to MAX_ATTEMPTS.
 *
 * Discovery is the read-only SECURITY DEFINER function of migration 020 (ids only); every read
 * and write of a document happens in its own tenant transaction (documind_app, RLS).
 * Both removals are idempotent (a missing object or point is not an error), so a retry, or the
 * API and the worker overlapping, is harmless. When the cleanup succeeds, the document's
 * document_chunks rows (its full extracted text) are deleted in the same transaction (audit
 * DB-03). Earlier answers keep their citations: a citation stores the document name, page and
 * chunk index itself, and its chunk_id reference becomes NULL (ON DELETE SET NULL, migration 006).
 */
const { pool } = require('../db');
const { withTenantTransaction } = require('../db/transaction');
const env = require('../config/env');
const minioService = require('../storage/minio.service');
const qdrantService = require('../vector/qdrant.service');
const logger = require('../observability/logger');

const MIN_AGE_MINUTES = 10; // leave the API's own post-delete attempt alone
const MAX_ATTEMPTS = 10; // then it is reported (orphan report) instead of retried forever
const BATCH_SIZE = 25;

/** Remove the stored object and the vectors in every retained collection. Throws on failure. */
async function removeStoredData({ organizationId, documentId, storageKey }) {
  if (storageKey) await minioService.deleteObject(storageKey);
  const collections = [env.QDRANT_COLLECTION, env.QDRANT_LEGACY_COLLECTION].filter(Boolean);
  for (const collectionName of collections) {
    await qdrantService.deleteByDocument({ organizationId, documentId, collectionName, ignoreMissingCollection: true });
  }
}

async function markOutcome(organizationId, documentId, succeeded) {
  await withTenantTransaction(organizationId, async (client) => {
    if (!succeeded) {
      await client.query(
        'UPDATE documents SET cleanup_attempts = cleanup_attempts + 1 WHERE id = $1 AND deleted_at IS NOT NULL AND cleanup_completed_at IS NULL',
        [documentId],
      );
      return;
    }
    const { rowCount } = await client.query(
      'UPDATE documents SET cleanup_completed_at = now() WHERE id = $1 AND deleted_at IS NOT NULL AND cleanup_completed_at IS NULL',
      [documentId],
    );
    // Only for a document that is (still) deleted: never touch a live document's chunks.
    if (rowCount > 0) await client.query('DELETE FROM document_chunks WHERE document_id = $1', [documentId]);
  });
}

/**
 * Clean up one soft-deleted document. Never throws.
 * @returns {Promise<boolean>} true when the file and vectors are gone and that was recorded
 */
async function cleanupDeletedDocument({ organizationId, documentId, storageKey }) {
  let removed = false;
  try {
    await removeStoredData({ organizationId, documentId, storageKey });
    removed = true;
  } catch (err) {
    logger.warn('Deleted-document cleanup failed; it will be retried', {
      operation: 'document_cleanup', organizationId, documentId, error: err,
    });
  }
  try {
    await markOutcome(organizationId, documentId, removed);
  } catch (err) {
    logger.warn('Could not record the deleted-document cleanup outcome', {
      operation: 'document_cleanup', organizationId, documentId, error: err,
    });
    return false;
  }
  return removed;
}

/**
 * One retry sweep (worker maintenance).
 * @returns {Promise<{ cleaned: number, failed: number, candidates: number }>}
 */
async function sweepDeletedDocuments({ limit = BATCH_SIZE, minAgeMinutes = MIN_AGE_MINUTES, maxAttempts = MAX_ATTEMPTS } = {}) {
  const { rows: candidates } = await pool.query(
    'SELECT document_id, organization_id FROM public.worker_document_cleanup_candidates($1, $2, $3)',
    [minAgeMinutes, maxAttempts, limit],
  );
  const summary = { cleaned: 0, failed: 0, candidates: candidates.length };
  for (const c of candidates) {
    // Re-read under RLS: only this tenant's row, and only while cleanup is still pending.
    const { rows: [doc] } = await withTenantTransaction(c.organization_id, (client) => client.query(
      'SELECT id, storage_key FROM documents WHERE id = $1 AND deleted_at IS NOT NULL AND cleanup_completed_at IS NULL',
      [c.document_id],
    ));
    if (!doc) continue;
    const ok = await cleanupDeletedDocument({ organizationId: c.organization_id, documentId: doc.id, storageKey: doc.storage_key });
    summary[ok ? 'cleaned' : 'failed'] += 1;
  }
  if (summary.cleaned || summary.failed) logger.info('worker.document_cleanup', { cleaned: summary.cleaned, failed: summary.failed });
  return summary;
}

module.exports = { cleanupDeletedDocument, sweepDeletedDocuments, MIN_AGE_MINUTES, MAX_ATTEMPTS, BATCH_SIZE };
