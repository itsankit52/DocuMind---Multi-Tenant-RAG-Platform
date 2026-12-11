const { pool } = require('../db');
const env = require('../config/env');

/**
 * Job Repository
 * Handles operations on the document_processing_jobs table.
 */

async function createJob(client, {
  id,
  documentId,
  organizationId,
  stage = 'text_extraction',
  status = 'queued',
  maxAttempts = 3,
}) {
  const query = `
    INSERT INTO document_processing_jobs (
      id, document_id, organization_id, stage, status, attempts, max_attempts, created_at, updated_at
    ) VALUES (COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, 0, $6, now(), now())
    RETURNING *;
  `;
  const values = [id, documentId, organizationId, stage, status, maxAttempts];
  const { rows } = await client.query(query, values);
  return rows[0];
}

async function findById(client, jobId) {
  const query = `
    SELECT * FROM document_processing_jobs
    WHERE id = $1;
  `;
  const { rows } = await client.query(query, [jobId]);
  return rows[0] || null;
}

async function findByDocumentId(client, documentId) {
  const query = `
    SELECT * FROM document_processing_jobs
    WHERE document_id = $1
    ORDER BY created_at DESC;
  `;
  const { rows } = await client.query(query, [documentId]);
  return rows;
}

/** Phase 5.3: the document's processing history, newest first (RLS-scoped through `client`). */
async function listByDocumentId(client, documentId, limit = 20) {
  const { rows } = await client.query(
    `SELECT id, status, stage, attempts, started_at, finished_at, created_at
       FROM document_processing_jobs WHERE document_id = $1
      ORDER BY created_at DESC LIMIT $2`,
    [documentId, Math.min(Math.max(Number(limit) || 20, 1), 50)],
  );
  return rows;
}

async function getLatestByDocumentId(client, documentId) {
  const query = `
    SELECT * FROM document_processing_jobs
    WHERE document_id = $1
    ORDER BY created_at DESC
    LIMIT 1;
  `;
  const { rows } = await client.query(query, [documentId]);
  return rows[0] || null;
}

/**
 * Claims a job for a worker using row-level locking (SELECT ... FOR UPDATE).
 * Transitions to 'processing' if currently 'pending', 'queued' or 'retrying' — or if it is
 * 'processing' but its lock is older than JOB_LOCK_TIMEOUT_MINUTES (the previous worker
 * crashed or was killed mid-job), so a redelivered message can recover it.
 */
async function claimJob(client, jobId, workerId) {
  const query = `
    UPDATE document_processing_jobs
    SET status = 'processing',
        worker_id = $2,
        locked_at = now(),
        started_at = COALESCE(started_at, now()),
        attempts = attempts + 1,
        updated_at = now()
    WHERE id = $1
      AND (
        status IN ('pending', 'queued', 'retrying')
        -- Recover jobs whose worker crashed or was killed mid-run (lock expired). Audit WRK-03:
        -- only while attempts remain; an exhausted job is failed by stale-job recovery instead
        -- of getting one extra attempt here.
        OR (status = 'processing'
            AND attempts < max_attempts
            AND COALESCE(locked_at, updated_at) < now() - make_interval(mins => $3::int))
      )
    RETURNING *;
  `;
  const { rows } = await client.query(query, [jobId, workerId, env.JOB_LOCK_TIMEOUT_MINUTES]);
  return rows[0] || null;
}

/**
 * Phase 3.3 (H1): re-claim a 'processing' job whose previous run is provably gone, without
 * waiting JOB_LOCK_TIMEOUT_MINUTES. A live run holds this row FOR UPDATE for its whole
 * transaction (lockForProcessing) — the same liveness signal stale-job recovery uses — so the row
 * is taken only if no transaction holds it (SKIP LOCKED: never waits, never steals from a live
 * run). Mirrors recovery's give-up rules: not when attempts are exhausted or a newer job exists
 * for the document (recovery then fails it as before). Returns the re-claimed row or null.
 */
async function reclaimAbandonedJob(client, jobId, workerId) {
  const { rows } = await client.query(
    `WITH free AS (
       SELECT j.id FROM document_processing_jobs j
       WHERE j.id = $1
         AND j.status = 'processing'
         AND j.attempts < COALESCE(j.max_attempts, $3::int)
         AND NOT EXISTS (
           SELECT 1 FROM document_processing_jobs n
           WHERE n.document_id = j.document_id AND n.id <> j.id AND n.created_at > j.created_at
         )
       FOR UPDATE OF j SKIP LOCKED
     )
     UPDATE document_processing_jobs j
     SET worker_id = $2,
         locked_at = now(),
         attempts = j.attempts + 1,
         updated_at = now()
     FROM free
     WHERE j.id = free.id
     RETURNING j.*`,
    [jobId, workerId, env.MAX_PROCESSING_ATTEMPTS || 3],
  );
  return rows[0] || null;
}

/**
 * Lock a claimed job row for the rest of the caller's transaction. A live processing run
 * holds this lock until it commits or rolls back; stale-job recovery skips locked rows, so a
 * job is only ever recovered once its worker is really gone. Returns null if this worker no
 * longer owns the claim.
 */
async function lockForProcessing(client, jobId, workerId) {
  const { rows } = await client.query(
    `SELECT id FROM document_processing_jobs
     WHERE id = $1 AND status = 'processing' AND worker_id = $2
     FOR UPDATE`,
    [jobId, workerId],
  );
  return rows[0] || null;
}

async function updateJobStatus(client, jobId, { status = null, stage = null, errorLog = null, finishedAt = null, nextAttemptAt = null }) {
  const query = `
    UPDATE document_processing_jobs
    SET status = COALESCE($2::text, status),
        stage = COALESCE($3, stage),
        error_log = COALESCE($4, error_log),
        finished_at = COALESCE($5, finished_at),
        next_attempt_at = COALESCE($6::timestamptz, next_attempt_at),
        locked_at = CASE WHEN $2::text IS NULL THEN locked_at ELSE NULL END,
        updated_at = now()
    WHERE id = $1
    RETURNING *;
  `;
  const { rows } = await client.query(query, [jobId, status, stage, errorLog, finishedAt, nextAttemptAt]);
  return rows[0] || null;
}

/**
 * The four finalisation writes of a successful run as ONE statement (P1-4): mark the chunks
 * embedded, set the document 'ready' (only if it was not deleted), complete the job and write the
 * completion audit entry. Each data-modifying CTE runs under the caller's tenant transaction, so
 * RLS (USING and WITH CHECK) applies to every sub-statement exactly as to the separate statements
 * it replaces, and all of them commit or roll back together. The SET clauses are those of
 * markChunksEmbedded, the worker's 'ready' UPDATE and updateJobStatus({ status/stage 'completed',
 * finishedAt }). Returns how many document rows became 'ready' (0 = deleted while processing; the
 * caller throws, which rolls every write back).
 */
async function completeProcessing(client, {
  jobId, documentId, chunkIds, embeddingVersion, finishedAt, audit,
}) {
  const { rows } = await client.query(
    `WITH ready AS (
       UPDATE documents SET status = 'ready', updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING id
     ), embedded AS (
       UPDATE document_chunks
       SET embedded_at = now(), embedding_version = $3, embedding_error = NULL, updated_at = now()
       WHERE id = ANY($2::uuid[])
     ), completed AS (
       UPDATE document_processing_jobs
       SET status = 'completed', stage = 'completed', finished_at = $5, locked_at = NULL, updated_at = now()
       WHERE id = $4
     ), audited AS (
       INSERT INTO audit_logs (organization_id, actor_id, action, resource_id, metadata)
       VALUES ($6, $7, 'DOCUMENT_PROCESSING_COMPLETED', $8, $9)
     )
     SELECT count(*)::int AS ready_count FROM ready`,
    [documentId, chunkIds, embeddingVersion, jobId, finishedAt,
      audit.organizationId, audit.actorId, audit.resourceId, audit.metadata],
  );
  return rows[0].ready_count;
}

module.exports = {
  completeProcessing,
  createJob,
  findById,
  findByDocumentId,
  getLatestByDocumentId,
  listByDocumentId,
  claimJob,
  reclaimAbandonedJob,
  lockForProcessing,
  updateJobStatus,
};
