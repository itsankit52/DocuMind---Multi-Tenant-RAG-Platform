const jobRepo = require('../repositories/job.repository');

/**
 * The checks that must all pass before a job may be claimed: the row exists under the message's
 * organization, belongs to the message's document, and is not already completed. Each failing
 * case is handled after the lookup transaction exactly as before (dead-letter or duplicate ack).
 */
function isClaimable(job, claimedOrgId, documentId) {
  return Boolean(job)
    && job.organization_id === claimedOrgId
    && job.document_id === documentId
    && job.status !== 'completed' && job.status !== 'success';
}

/**
 * Claim a looked-up, claimable job inside the lookup transaction (P1-3).
 * 1. The unchanged conditional claim (pending/queued/retrying, or a 'processing' lock older
 *    than JOB_LOCK_TIMEOUT_MINUTES).
 * 2. Phase 3.3 (H1): only for a broker REDELIVERY (the previous consumer's channel closed with the
 *    message unacked — worker stopped, crashed or lost its connection) of a job still marked
 *    'processing': re-claim it at once if no live transaction holds its row lock, instead of
 *    acking it as "already claimed" and leaving it for the 30-minute stale-job sweep.
 * Returns { claimedJob, reclaimed }.
 */
async function claimForDelivery(client, found, { jobId, workerId, redelivered }) {
  const claimedJob = await jobRepo.claimJob(client, jobId, workerId);
  if (claimedJob) return { claimedJob, reclaimed: false };
  if (redelivered !== true || found.status !== 'processing') return { claimedJob: null, reclaimed: false };
  const reclaimedJob = await jobRepo.reclaimAbandonedJob(client, jobId, workerId);
  return { claimedJob: reclaimedJob, reclaimed: Boolean(reclaimedJob) };
}

module.exports = { isClaimable, claimForDelivery };
