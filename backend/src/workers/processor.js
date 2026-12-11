const crypto = require('crypto');
const { withTenantTransaction } = require('../db/transaction');
const minioService = require('../storage/minio.service');
const rabbitmqService = require('../queue/rabbitmq.service');
const embeddingService = require('../embeddings/embedding.service');
const qdrantService = require('../vector/qdrant.service');
const docRepo = require('../repositories/document.repository');
const jobRepo = require('../repositories/job.repository');
const chunkRepo = require('../repositories/chunk.repository');
const { extractPdfText } = require('../processing/extractors/pdf.extractor');
const { extractDocxText } = require('../processing/extractors/docx.extractor');
const { normalizePages, normalizeText } = require('../processing/normalizer');
const { createChunks } = require('../processing/chunker');
const env = require('../config/env');
const logger = require('../observability/logger');
const { metrics, safe, secondsSince } = require('../observability/metrics');
const jobPerf = require('../observability/job-perf');
const { timed } = jobPerf;
const { isClaimable, claimForDelivery } = require('./job-claim');
const { retryDelayFor, msUntilQuotaReset, isPermanentError, recordPermanentFailure } = require('./job-failure');

/** Metrics only — never throws. Also sets the outcome on the per-job performance summary. */
const recordJob = (outcome, start) => safe(() => {
  jobPerf.setStatus(outcome);
  metrics.processingJobs.inc({ outcome });
  if (start) metrics.processingDuration.observe({ outcome }, secondsSince(start));
});
/** One structured performance line per handled delivery (numbers and stage names only). */
const logPerformance = summary => logger.info('worker.job.performance', summary);
/** A message that can never be processed: log it, dead-letter it with `reason`, ack. */
async function rejectInvalid(payload, ack, reason, ...log) {
  console.error(...log);
  await rabbitmqService.publishDeadLetter(payload, reason);
  recordJob('invalid');
  return ack();
}
const recordStage = (stage, start) => safe(() => metrics.processingStageDuration.observe({ stage }, secondsSince(start)));

// Carried on retried deliveries: how many times the job lookup has failed (database errors).
const LOOKUP_ATTEMPTS_HEADER = 'x-documind-lookup-attempts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const JOB_NOT_FOUND = 'Job record not found in PostgreSQL';

/** Thrown inside the processing transaction when this worker no longer owns the job. */
class ClaimLostError extends Error {
  constructor(jobId) {
    super(`Job ${jobId} is no longer claimed by this worker.`);
    this.name = 'ClaimLostError';
  }
}

class DocumentProcessor {
  constructor(workerId = `worker-${process.pid}`) {
    this.workerId = workerId;
  }

  /** Helper to convert a readable stream into a Buffer. */
  async streamToBuffer(stream) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      stream.on('data', (chunk) => chunks.push(chunk));
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', (err) => reject(err));
    });
  }

  /**
   * Audit DOC-01: the committed chunk ids of a document that is (still, after the failed run
   * rolled back) 'ready' and whose every chunk has its vector in Qdrant (point id = chunk id);
   * otherwise null.
   */
  async intactReadyChunkIds(organizationId, documentId) {
    const chunkIds = await withTenantTransaction(organizationId, async (client) => {
      const { rows: [doc] } = await client.query(
        'SELECT status FROM documents WHERE id = $1 AND deleted_at IS NULL', [documentId]);
      if (!doc || doc.status !== 'ready') return null;
      const { rows } = await client.query('SELECT id FROM document_chunks WHERE document_id = $1', [documentId]);
      return rows.map(r => r.id);
    });
    if (!chunkIds || chunkIds.length === 0) return null;
    return (await qdrantService.countExistingPoints(env.QDRANT_COLLECTION, chunkIds)) === chunkIds.length ? chunkIds : null;
  }

  /**
   * Processes a single document processing job message.
   *
   * @param {object} payload - { event, jobId, documentId, organizationId }
   * @param {object} controls - { ack, nack, retry }
   */
  async processJob(payload, controls) {
    // Every log line emitted while handling this message carries its jobId.
    const jobId = payload && typeof payload.jobId === 'string' && UUID_RE.test(payload.jobId) ? payload.jobId : null;
    // Audit WRK-04: the request that queued the job (validated like an incoming X-Request-Id)
    const requestId = payload && typeof payload.requestId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(payload.requestId)
      ? payload.requestId : undefined;
    return logger.runWithContext({ jobId: payload && payload.jobId, ...(requestId ? { requestId } : {}) }, () => jobPerf.runJob(
      { jobId }, () => this._processJob(payload, controls), { onSummary: logPerformance },
    ));
  }

  async _processJob(payload, controls) {
    const { ack, nack, retry, headers = {}, redelivered = false } = controls;
    const { jobId, documentId, organizationId: queueOrgId } = payload;

    if (!jobId || !documentId) {
      return rejectInvalid(payload, ack, 'Invalid job payload: missing jobId or documentId', '❌ Permanent Failure: Job message missing required fields:', payload);
    }

    // Audit WRK-04: every producer sends version 1 (messages without a version predate it). A
    // message from a newer producer is not guessed at: it is dead-lettered with a clear reason.
    if (payload.version !== undefined && payload.version !== 1) {
      return rejectInvalid(payload, ack, 'Unsupported job payload version', `❌ Permanent Failure: Job ${jobId} message has unsupported payload version.`);
    }

    // Step 1: Look up the job INSIDE the tenant named by the message (Phase 3.4 / F2). The message's
    // organizationId is only a claim: RLS makes the job row visible solely if it belongs to that
    // organization, so a missing, malformed or mismatched organizationId is "job not found" and
    // is dead-lettered. Every producer (upload, reprocess, recovery) sets it from the job row.
    if (typeof queueOrgId !== 'string' || !UUID_RE.test(queueOrgId)) {
      return rejectInvalid(payload, ack, JOB_NOT_FOUND, `❌ Permanent Failure: Job ${jobId} message has no valid organizationId; treated as not found.`);
    }
    const claimedOrgId = queueOrgId.toLowerCase();

    // Steps 1 + 2 share ONE tenant transaction (P1-3): look up the job, run every check below on it,
    // and only if all pass claim it with the same conditional UPDATE as before. A failure before the
    // claim UPDATE is sent (connect, preamble, lookup, or COMMIT of a check-only transaction) keeps the
    // lookup retry/dead-letter handling; a failure from the claim UPDATE on propagates, as before.
    let job;
    let claimedJob = null;
    let reclaimed = false;
    let claimStarted = false;
    try {
      ({ job, claimedJob, reclaimed } = await timed('lookupClaim', () => withTenantTransaction(claimedOrgId, async (client) => {
        const found = await jobRepo.findById(client, jobId);
        if (!isClaimable(found, claimedOrgId, documentId)) return { job: found, claimedJob: null, reclaimed: false };
        claimStarted = true;
        return { job: found, ...await claimForDelivery(client, found, { jobId, workerId: this.workerId, redelivered }) };
      })));
    } catch (err) {
      if (claimStarted) throw err;
      // Bounded: after JOB_LOOKUP_MAX_ATTEMPTS the delivery is dead-lettered (never dropped).
      // The job row itself is left to stale-job recovery once the database is back.
      const lookupAttempt = (Number(headers[LOOKUP_ATTEMPTS_HEADER]) || 0) + 1;
      if (lookupAttempt >= env.JOB_LOOKUP_MAX_ATTEMPTS) {
        console.error(`❌ Job ${jobId}: database lookup failed ${lookupAttempt} times; dead-lettering:`, err.message);
        await rabbitmqService.publishDeadLetter(payload, `Job lookup failed after ${lookupAttempt} attempts: ${err.message}`);
        recordJob('failed');
        return ack();
      }
      const delayMs = Math.min(60000, 3000 * 2 ** (lookupAttempt - 1));
      console.error(`Temporary DB error fetching job ${jobId} (lookup attempt ${lookupAttempt}/${env.JOB_LOOKUP_MAX_ATTEMPTS}); retrying in ${delayMs}ms:`, err.message);
      recordJob('retried');
      return retry(delayMs, { [LOOKUP_ATTEMPTS_HEADER]: lookupAttempt });
    }

    // Defence in depth: RLS already hides other organizations' jobs; a row that does not match
    // the claimed organization is still never processed.
    if (!job || job.organization_id !== claimedOrgId) {
      return rejectInvalid(payload, ack, JOB_NOT_FOUND, `❌ Permanent Failure: Job ${jobId} not found in database for the message's organization.`);
    }

    // The message must describe the job it names; never trust a queue-supplied documentId
    // that does not belong to the job row.
    if (job.document_id !== documentId) {
      return rejectInvalid(payload, ack, 'Job/document mismatch', `❌ Permanent Failure: Job ${jobId} does not belong to document ${documentId}.`);
    }

    // Authoritative tenant derivation from trusted DB record
    const trustedOrgId = job.organization_id;

    // Idempotency: If job is already completed or success, skip
    if (job.status === 'completed' || job.status === 'success') {
      console.log(`ℹ️ Job ${jobId} already completed. Acknowledging duplicate delivery.`);
      recordJob('duplicate');
      return ack();
    }

    // Step 2: the job was claimed atomically above (single conditional UPDATE under the job's
    // tenant, committed before processing starts); null means another delivery owns it.
    if (!claimedJob) {
      console.log(`ℹ️ Job ${jobId} already claimed or in progress by another worker.`);
      recordJob('skipped');
      return ack();
    }

    const currentAttempt = claimedJob.attempts;
    const maxAttempts = claimedJob.max_attempts || env.MAX_PROCESSING_ATTEMPTS || 3;
    jobPerf.annotate('attempt', currentAttempt);
    if (reclaimed) {
      jobPerf.annotate('reclaimed', 1);
      safe(() => metrics.processingJobsRecovered.inc({ outcome: 'reclaimed' }));
      logger.info('worker.job.reclaimed', { attempt: currentAttempt }); // previous run is gone (row lock free)
    }

    console.log(`🚀 [${this.workerId}] Processing Job ${jobId} for Doc ${documentId} (Attempt ${currentAttempt}/${maxAttempts})`);

    // Step 3: Run processing pipeline under tenant context with RLS
    const jobStart = process.hrtime.bigint();
    safe(() => metrics.processingInProgress.inc());
    let staleVectorsKeep = null; // DOC-05: on a reprocess, the new chunk ids to keep after commit
    try {
      await timed('processingTransaction', () => withTenantTransaction(trustedOrgId, async (client) => {
        // Hold the job row for the whole run (released at commit/rollback, or when this process
        // dies). Stale-job recovery skips locked rows, so a slow live run is never "recovered".
        jobPerf.startStage('prepare');
        if (!(await jobRepo.lockForProcessing(client, jobId, this.workerId))) {
          throw new ClaimLostError(jobId);
        }

        // Update document status to 'processing' and fetch its metadata in one statement (the same
        // UPDATE as before, with RETURNING *; it also holds the document row lock until commit).
        const doc = await docRepo.markProcessing(client, documentId);
        if (!doc) {
          throw new Error(`Document ${documentId} not found or has been deleted.`);
        }
        jobPerf.endStage('prepare');

        // Fetch file buffer from MinIO
        let stageStart = process.hrtime.bigint();
        jobPerf.startStage('download');
        let fileStream;
        try {
          fileStream = await minioService.getObjectStream(doc.storage_key);
        } catch (minioErr) {
          throw new Error(`Failed to retrieve file from MinIO: ${minioErr.message}`);
        }

        const buffer = await this.streamToBuffer(fileStream);
        if (!buffer || buffer.length === 0) {
          throw new Error('Retrieved file from storage is empty.');
        }
        recordStage('download', stageStart);
        jobPerf.endStage('download');
        jobPerf.annotate('fileBytes', buffer.length);
        stageStart = process.hrtime.bigint();
        jobPerf.startStage('extraction');

        // Extract text by the stored type, which upload derived from the content-verified
        // extension; a later rename cannot change it. The filename is only a fallback for
        // rows stored with a generic type.
        const ext = (doc.filename || '').split('.').pop().toLowerCase();
        const mime = String(doc.mime_type || '').toLowerCase();
        const kind = ['application/pdf', 'application/x-pdf'].includes(mime) ? 'pdf'
          : (mime.includes('wordprocessingml') || mime === 'application/zip') ? 'docx'
            : ext;
        let extractedData;

        if (kind === 'pdf') {
          extractedData = await extractPdfText(buffer);
        } else if (kind === 'docx') {
          extractedData = await extractDocxText(buffer);
        } else {
          throw new Error(`Unsupported document extension '.${ext}' for text extraction.`);
        }

        recordStage('extraction', stageStart);
        jobPerf.endStage('extraction');
        jobPerf.annotate('pages', extractedData.numPages);

        if (!extractedData.fullText || extractedData.fullText.trim().length === 0) {
          throw new Error('Document contains no extractable text.');
        }

        // Guard against memory exhaustion
        const maxTextBytes = (env.MAX_EXTRACTED_TEXT_MB || 20) * 1024 * 1024;
        if (Buffer.byteLength(extractedData.fullText, 'utf8') > maxTextBytes) {
          throw new Error(`Extracted text exceeded maximum allowed limit of ${env.MAX_EXTRACTED_TEXT_MB}MB.`);
        }

        // Normalize text & pages
        const normalizedPages = normalizePages(extractedData.pages);

        // Chunk text
        stageStart = process.hrtime.bigint();
        jobPerf.startStage('chunking');
        const chunks = createChunks(normalizedPages, {
          chunkSize: env.CHUNK_SIZE,
          chunkOverlap: env.CHUNK_OVERLAP,
          maxChunks: env.MAX_CHUNKS_PER_DOCUMENT,
        });

        if (chunks.length === 0) {
          throw new Error('No valid chunks generated from extracted text.');
        }
        recordStage('chunking', stageStart);
        jobPerf.endStage('chunking');
        jobPerf.annotate('chunks', chunks.length);
        safe(() => metrics.chunksCreated.inc(chunks.length));

        // Persist chunks atomically (delete old chunks for idempotency, then bulk insert)
        jobPerf.startStage('chunkPersist');
        const replacedChunks = await chunkRepo.deleteByDocumentId(client, documentId);
        const insertedChunks = await chunkRepo.insertChunks(client, {
          organizationId: trustedOrgId,
          documentId,
          chunks,
        });
        jobPerf.endStage('chunkPersist');

        // Verify the versioned collection BEFORE spending provider quota on embeddings: it must
        // exist with the model's dimension and hold no vectors from another embedding model.
        const embeddingVersion = embeddingService.version;
        await timed('collectionCheck', () => qdrantService.ensureCollection(env.QDRANT_COLLECTION, embeddingService.dimension, 'Cosine', { embeddingVersion }));

        // Step 3a: Embedding Generation Stage (batched provider calls)
        // No intermediate job-stage UPDATEs here (P1-2): written inside this uncommitted transaction
        // they were invisible to every other session and always overwritten by 'completed' (or
        // discarded on rollback), so they cost two round trips and changed nothing observable.
        console.log(`[${this.workerId}] [Embedding] Starting embedding generation for ${insertedChunks.length} chunks (Doc ${documentId})...`);

        // Chunks were re-inserted with fresh IDs: this document's previous vectors must go so a
        // retry never leaves stale points competing for top-k slots.
        const deleteOldVectors = () => qdrantService.deleteByDocument({
          organizationId: trustedOrgId,
          documentId,
          collectionName: env.QDRANT_COLLECTION,
        });
        // P2-1: when the document had NO committed chunks (first upload, or a retry after a rolled-back
        // attempt), any vectors it has are orphans no query can use (retrieval keeps only hits whose
        // chunk row exists), so they are deleted while the embeddings are generated. A reprocess of a
        // document with live chunks (audit DOC-05) deletes NOTHING before commit: the new vectors are
        // added next to the old ones, and only after the new chunk rows are committed are the stale
        // vectors removed. A crash or failure before commit leaves the old chunks AND their vectors,
        // so the document stays searchable; the new points are orphans retrieval ignores (it keeps
        // only hits whose chunk row exists) and are removed by the failure path or the next run.
        let earlyDelete = null;
        if (replacedChunks === 0) {
          jobPerf.startStage('qdrantDelete');
          earlyDelete = deleteOldVectors().then(
            () => { jobPerf.endStage('qdrantDelete'); },
            (err) => { jobPerf.failStage('qdrantDelete'); throw err; },
          );
          earlyDelete.catch(() => {}); // awaited below; never an unhandled rejection meanwhile
        }
        jobPerf.annotate('qdrantDeleteOverlapped', earlyDelete ? 1 : 0);

        const chunkTexts = insertedChunks.map(c => c.content);
        stageStart = process.hrtime.bigint();
        let embeddings;
        try {
          // "embed", not "embedding": the logger redacts field names containing "embedding".
          embeddings = await timed('embed', () => embeddingService.embedTexts(chunkTexts));
        } catch (embedErr) {
          // Never leave a delete in flight behind a failed attempt: landing late, it could remove
          // vectors written by this job's next attempt.
          if (earlyDelete) await earlyDelete.catch(() => {});
          throw embedErr;
        }
        console.log(`[${this.workerId}] [Embedding] Generated ${embeddings.length} embeddings successfully.`);
        recordStage('embedding', stageStart);

        // Step 3b: Vector Indexing Stage (Qdrant)
        console.log(`[${this.workerId}] [Qdrant] Indexing ${insertedChunks.length} vectors into collection '${env.QDRANT_COLLECTION}'...`);
        stageStart = process.hrtime.bigint();

        if (earlyDelete) await earlyDelete; // a failed delete fails the attempt, as before

        const points = insertedChunks.map((chunk, idx) => ({
          id: chunk.id, // Deterministic point ID = chunk UUID
          vector: embeddings[idx],
          payload: {
            organization_id: trustedOrgId,
            document_id: documentId,
            chunk_id: chunk.id,
            chunk_index: chunk.chunk_index,
            page_start: chunk.page_start,
            page_end: chunk.page_end,
            character_count: chunk.character_count,
            content_hash: crypto.createHash('sha256').update(chunk.content).digest('hex'),
            embedding_version: embeddingVersion,
            created_at: chunk.created_at ? new Date(chunk.created_at).toISOString() : new Date().toISOString(),
          },
        }));

        const upsert = await timed('qdrantUpsert', () => qdrantService.upsertPoints(env.QDRANT_COLLECTION, points));
        recordStage('indexing', stageStart);
        jobPerf.annotate('points', points.length);
        // Bounded upsert batches (P1-5): request count and request-body sizes, numbers only
        jobPerf.annotate('upsertRequests', upsert && upsert.batches);
        jobPerf.annotate('upsertBytes', upsert && upsert.bytes);
        jobPerf.annotate('upsertMaxBatchBytes', upsert && upsert.maxBatchBytes);
        console.log(`[${this.workerId}] [Qdrant] Successfully indexed ${points.length} vectors for Doc ${documentId}.`);

        // Finalise in ONE statement (P1-4), inside the tenant transaction: chunks embedded, document
        // 'ready' (unless it was deleted while we were working), job 'completed', and the audit
        // entry — same values as the four separate statements this replaces.
        jobPerf.startStage('finalUpdate');
        const readyCount = await jobRepo.completeProcessing(client, {
          jobId,
          documentId,
          chunkIds: insertedChunks.map(c => c.id),
          embeddingVersion,
          finishedAt: new Date(),
          audit: {
            organizationId: trustedOrgId,
            actorId: doc.uploaded_by,
            resourceId: documentId,
            metadata: {
              jobId,
              workerId: this.workerId,
              chunkCount: chunks.length,
              vectorCount: points.length,
              numPages: extractedData.numPages,
              durationMs: Date.now() - new Date(claimedJob.started_at || Date.now()).getTime(),
            },
          },
        });
        if (readyCount === 0) {
          // Throwing rolls back every write of this run, including the completion above.
          throw new Error(`Document ${documentId} not found or has been deleted.`);
        }
        jobPerf.endStage('finalUpdate');
        if (replacedChunks > 0) staleVectorsKeep = insertedChunks.map(c => c.id);
      }));

      // DOC-05: committed — now remove the previous run's vectors. A failure here does not fail the
      // job: stale points have no chunk row, so retrieval drops them; the next run removes them.
      if (staleVectorsKeep) {
        await timed('qdrantDelete', () => qdrantService.deleteByDocument({
          organizationId: trustedOrgId,
          documentId,
          collectionName: env.QDRANT_COLLECTION,
          exceptIds: staleVectorsKeep,
        })).catch(err => logger.warn('worker.stale_vectors.cleanup_failed', { error: err }));
      }

      console.log(`✅ [${this.workerId}] Job ${jobId} COMPLETED successfully for Doc ${documentId}`);
      recordJob('completed', jobStart);
      return ack();
    } catch (procErr) {
      jobPerf.failOpenStages(); // the stage that was running when the error was thrown
      if (procErr instanceof ClaimLostError) {
        // Another delivery owns the job now (it was recovered and re-claimed). Its owner
        // settles it; this delivery must not touch the job's status.
        console.warn(`ℹ️ [${this.workerId}] ${procErr.message} Acknowledging this delivery.`);
        recordJob('skipped');
        return ack();
      }
      console.error(`⚠️ [${this.workerId}] Processing error on Job ${jobId} (Attempt ${currentAttempt}/${maxAttempts}):`, procErr.message);

      // Check whether error is permanent or retryable (job-failure.js isPermanentError).
      const isPermanent = isPermanentError(procErr);

      // Audit DOC-03: the provider's daily allocation (Cloudflare 3036) resets at 00:00 UTC, so
      // a quota error is deferred until just after the reset instead of failing the document.
      // It still uses one of the job's attempts, so a document can never wait forever.
      const quotaDeferred = procErr.kind === 'quota' && currentAttempt < maxAttempts;

      if ((!isPermanent || quotaDeferred) && currentAttempt < maxAttempts) {
        const retryDelayMs = quotaDeferred ? msUntilQuotaReset() : retryDelayFor(currentAttempt);
        console.log(`🔄 ${quotaDeferred ? 'Deferring' : 'Retrying'} Job ${jobId} in ${retryDelayMs}ms...`);

        try {
          await timed('retryStatusUpdate', () => withTenantTransaction(trustedOrgId, client => jobRepo.updateJobStatus(client, jobId, {
            status: 'retrying',
            errorLog: procErr.message,
            nextAttemptAt: new Date(Date.now() + retryDelayMs),
          })));
        } catch (dbErr) {
          console.error('Error updating job status to retrying:', dbErr.message);
        }

        recordJob('retried', jobStart);
        return retry(retryDelayMs);
      } else {
        // Permanent failure or max attempts exhausted -> mark FAILED & send to DLQ
        console.error(`❌ [${this.workerId}] Job ${jobId} permanently FAILED after ${currentAttempt} attempts.`);

        // Audit DOC-01: a failed REPROCESS of a ready document must not destroy it. The run's
        // database writes rolled back; if every committed chunk still has its vector (nothing in
        // Qdrant was replaced, in this attempt or an earlier one), the document stays ready and
        // searchable and only the job fails. Any doubt (check error, missing vector) keeps the
        // previous behaviour: failed + vector cleanup.
        const intactIds = await this.intactReadyChunkIds(trustedOrgId, documentId)
          .catch((err) => { console.error('Ready-document check after failure failed:', err.message); return null; });
        await recordPermanentFailure({
          workerId: this.workerId, organizationId: trustedOrgId, jobId, documentId,
          attempts: currentAttempt, error: procErr, intactIds,
        });

        await rabbitmqService.publishDeadLetter(payload, procErr.message);
        recordJob('failed', jobStart);
        return ack();
      }
    } finally {
      safe(() => metrics.processingInProgress.dec());
    }
  }
}

module.exports = DocumentProcessor;
module.exports.retryDelayFor = retryDelayFor;
module.exports.msUntilQuotaReset = msUntilQuotaReset;
