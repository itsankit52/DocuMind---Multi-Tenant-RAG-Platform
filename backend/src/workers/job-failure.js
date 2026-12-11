/**
 * Failure handling of the document processor (src/workers/processor.js), kept in its own module
 * so that file stays readable: retry timing, the permanent-error test, and recording a job that
 * failed for good (job + document + audit entry in one tenant transaction, then vector cleanup).
 */

const { withTenantTransaction } = require('../db/transaction');
const qdrantService = require('../vector/qdrant.service');
const jobRepo = require('../repositories/job.repository');
const auditRepo = require('../repositories/audit.repository');
const env = require('../config/env');
const { timed } = require('../observability/job-perf');

/** Audit DOC-03: wait before attempt n+1 = base × 4^(n-1), capped (defaults 30 s, 2 min, 8 min, 10 min). */
function retryDelayFor(attempt, config = env) {
  return Math.min(config.JOB_RETRY_MAX_DELAY_MS, config.JOB_RETRY_BASE_DELAY_MS * Math.pow(4, Math.max(0, attempt - 1)));
}

/** Audit DOC-03: milliseconds until 5 minutes after the next 00:00 UTC (provider quota reset). */
function msUntilQuotaReset(now = new Date()) {
  const reset = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 5, 0);
  return reset - now.getTime();
}

/**
 * Whether a retry cannot help. Provider errors flagged permanent (bad credentials, daily
 * allocation exhausted, unknown model, oversized input) and an incompatible vector collection
 * cannot be fixed by a retry: fail fast to the DLQ.
 */
function isPermanentError(err) {
  return err.permanent === true ||
    err.message.includes('not found') ||
    err.message.includes('Unsupported document') ||
    err.message.includes('no extractable text') ||
    err.message.includes('exceeded maximum allowed limit') ||
    err.message.includes('exceeded maximum chunk limit'); // same input → same result
}

/**
 * Records a job that failed for good. `intactIds` (audit DOC-01) is non-null when the document
 * stays ready: then only the job fails, and only vectors outside those ids are removed.
 * Never throws: a database error is logged, as before.
 */
async function recordPermanentFailure({ workerId, organizationId, jobId, documentId, attempts, error, intactIds }) {
  const keepReady = intactIds !== null;
  try {
    // One tenant transaction: the job, the document and the audit entry fail together.
    await timed('failureRecord', () => withTenantTransaction(organizationId, async (client) => {
      await jobRepo.updateJobStatus(client, jobId, {
        status: 'failed',
        errorLog: error.message,
        finishedAt: new Date(),
      });

      // RLS scopes this to the job's organization; the explicit filter stays as a second guard
      if (!keepReady) {
        await client.query(
          "UPDATE documents SET status = 'failed', updated_at = now() WHERE id = $1 AND organization_id = $2",
          [documentId, organizationId]
        );
      }

      await auditRepo.log({
        organizationId,
        actorId: null, // System worker event has no human actor
        action: 'DOCUMENT_PROCESSING_FAILED',
        resourceId: documentId,
        metadata: {
          jobId,
          workerId,
          attempts,
          error: error.message,
          ...(keepReady ? { documentKeptReady: true } : {}),
        },
      }, client);
    }));

    // The processing transaction rolled back, but Qdrant is not transactional: remove any
    // vectors this attempt already upserted so a failed/deleted document leaves no orphans.
    // For a document kept ready, only the points this run added (DOC-05) are removed: its
    // committed chunks keep their vectors.
    await timed('failureQdrantCleanup', () => qdrantService.deleteByDocument({
      organizationId,
      documentId,
      collectionName: env.QDRANT_COLLECTION,
      ...(keepReady ? { exceptIds: intactIds } : {}),
    }).catch(err => console.error('Qdrant cleanup after failure failed:', err.message)));
  } catch (dbErr) {
    console.error('Error recording job failure in database:', dbErr.message);
  }
}

module.exports = { retryDelayFor, msUntilQuotaReset, isPermanentError, recordPermanentFailure };
