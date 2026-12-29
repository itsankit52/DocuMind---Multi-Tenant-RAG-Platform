const crypto = require('crypto');
const { uuidv7 } = require('uuidv7');
const minioService = require('../storage/minio.service');
const { publishOutboxEvent } = require('../queue/direct-publish');
const docRepo = require('../repositories/document.repository');
const jobRepo = require('../repositories/job.repository');
const chunkRepo = require('../repositories/chunk.repository');
const outboxRepo = require('../repositories/outbox.repository');
const auditRepo = require('../repositories/audit.repository');
const { withTenantTransaction } = require('../db/transaction');
const env = require('../config/env');
const AppError = require('../utils/AppError');
const { isDocx, declaredSizeProblem } = require('./docx-signature');
const { cleanupDeletedDocument } = require('./document-cleanup');
const { publicJobError } = require('./job-error');
const logger = require('../observability/logger');

/** { requestId } of the current HTTP request, when there is one. */
const requestIdField = () => {
  const { requestId } = logger.getContext();
  return typeof requestId === 'string' ? { requestId } : {};
};

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const extensionOf = (name) => (String(name || '').includes('.') ? String(name).split('.').pop().toLowerCase() : '');
// Audit DOC-10: filename and original_name are VARCHAR(255); longer names are a 400 before
// anything is stored (they used to fail in PostgreSQL as a 500 after the object was uploaded).
const MAX_FILENAME_LENGTH = 255;

function sanitizeFilename(originalName) {
  if (!originalName || typeof originalName !== 'string') {
    return 'document.bin';
  }
  // Strip path traversal and directory separators
  const basename = originalName.replace(/^.*[\\\/]/, '');
  // Replace unsafe characters with underscore, keeping dot, hyphen, alphanumeric
  const sanitized = basename.replace(/[^a-zA-Z0-9.-]/g, '_');
  return sanitized.length > 0 ? sanitized : 'document.bin';
}

function validateFile(file) {
  if (!file) {
    throw new AppError('No file provided for upload.', 400);
  }

  const maxSizeBytes = (env.MAX_FILE_SIZE_MB || 10) * 1024 * 1024;
  if (file.size > maxSizeBytes) {
    throw new AppError(`File size exceeds maximum limit of ${env.MAX_FILE_SIZE_MB}MB.`, 413);
  }

  if (!file.buffer || file.size === 0 || file.buffer.length === 0) {
    throw new AppError('Cannot upload an empty file.', 400);
  }

  if (String(file.originalname || '').length > MAX_FILENAME_LENGTH) {
    throw new AppError(`The file name is too long (at most ${MAX_FILENAME_LENGTH} characters).`, 400);
  }

  // Audit DOC-10: the same helper everywhere ("pdf" with no dot has no extension; it used to pass
  // here and then be stored and processed as DOCX).
  const ext = extensionOf(file.originalname);
  const allowedExtensions = ['pdf', 'docx'];
  if (!allowedExtensions.includes(ext)) {
    throw new AppError(ext
      ? `Unsupported file extension '.${ext}'. Allowed extensions: .pdf, .docx.`
      : 'The file name has no extension. Allowed extensions: .pdf, .docx.', 400);
  }

  // The declared type must be one that fits the extension (generic binary types are accepted:
  // many browsers send them). The type stored and served later is derived from the verified
  // extension, never taken from the client.
  const mimeForExt = {
    pdf: ['application/pdf', 'application/x-pdf', 'application/octet-stream'],
    docx: [DOCX_MIME, 'application/zip', 'application/octet-stream'],
  };
  const declared = (file.mimetype || '').toLowerCase();
  if (declared && !mimeForExt[ext].includes(declared)) {
    throw new AppError(`Unsupported MIME type '${String(file.mimetype).slice(0, 100)}' for a .${ext} file. Allowed types: PDF, DOCX.`, 400);
  }

  // Magic bytes inspection
  const buf = file.buffer;
  if (ext === 'pdf') {
    const isPdf = buf.length >= 4 && buf.slice(0, 4).toString() === '%PDF';
    if (!isPdf) {
      throw new AppError('Invalid PDF file content.', 400);
    }
  } else if (ext === 'docx') {
    // Must be a ZIP whose directory lists the OOXML parts of a Word document (not just "PK")
    if (!isDocx(buf)) {
      throw new AppError('Invalid DOCX file content.', 400);
    }
    // Decompression-bomb pre-check (central directory only; the worker verifies by inflating)
    if (declaredSizeProblem(buf)) {
      throw new AppError('This DOCX file expands to an unsupported size and cannot be processed.', 400);
    }
  }
}

/**
 * Phase 3.2 (H4): while the worker processes a document it holds the document row lock for the
 * whole job, so a delete or rename used to wait for the job to finish, with no limit. The API's
 * transaction-local lock_timeout now ends that wait (SQLSTATE 55P03); report it as a retryable
 * 409 about this document. Nothing has changed: the transaction is rolled back.
 */
function busyWhileProcessing(work) {
  return async (client) => {
    try {
      return await work(client);
    } catch (err) {
      if (err && err.code === '55P03') {
        throw new AppError('This document is being processed. Try again when it has finished.', 409);
      }
      throw err;
    }
  };
}

class DocumentService {
  /**
   * Upload a document:
   * 1. Validate file
   * 2. Compute SHA-256 checksum
   * 3. Generate server-side UUID and tenant-scoped object key
   * 4. Upload to MinIO
   * 5. Insert metadata, processing job, and outbox event into PostgreSQL with RLS
   * 6. Consistent rollback: If PostgreSQL insert fails, delete MinIO object
   * 7. Publish processing job to RabbitMQ
   */
  async uploadDocument({ userId, orgId, file }) {
    validateFile(file);

    const documentId = uuidv7();
    const jobId = uuidv7();
    const safeName = sanitizeFilename(file.originalname);
    const storageKey = `organizations/${orgId}/documents/${documentId}/original/${safeName}`;
    const checksum = crypto.createHash('sha256').update(file.buffer).digest('hex');

    // validateFile() matched the extension against the file's content: derive the type from it.
    const mimeType = extensionOf(file.originalname) === 'pdf' ? 'application/pdf' : DOCX_MIME;
    // Display name: control characters removed, length bounded (it is stored and returned).
    const originalName = String(file.originalname).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 255);

    // Step 1: Upload to MinIO
    await minioService.uploadObject(storageKey, file.buffer, mimeType, {
      organizationId: orgId,
      uploadedBy: userId,
      // Object metadata is sent as an HTTP header: ASCII-only encoding (non-Latin-1 names used
      // to make the upload fail)
      originalName: encodeURIComponent(originalName),
    });

    // Step 2: Insert into PostgreSQL with RLS and consistency rollback
    let result;
    try {
      result = await withTenantTransaction(orgId, async (client) => {
        // Phase 5.3: same content already in this organization → upload anyway, but say so.
        const duplicate = await docRepo.findDuplicateByChecksum(client, checksum);
        const doc = await docRepo.createDocument(client, {
          id: documentId,
          organizationId: orgId,
          uploadedBy: userId,
          filename: safeName,
          originalName,
          mimeType,
          fileSize: file.size,
          storageKey,
          checksum,
          status: 'uploaded',
        });

        const job = await jobRepo.createJob(client, {
          id: jobId,
          documentId,
          organizationId: orgId,
          stage: 'text_extraction',
          status: 'queued',
          maxAttempts: env.MAX_PROCESSING_ATTEMPTS || 3,
        });

        const jobPayload = {
          event: 'document.process',
          jobId: job.id,
          documentId,
          organizationId: orgId,
          version: 1,
          ...requestIdField(), // audit WRK-04: correlates the worker's logs with this request
        };

        const outbox = await outboxRepo.createEvent(client, {
          organizationId: orgId,
          aggregateType: 'document',
          aggregateId: documentId,
          eventType: 'document.process',
          payload: jobPayload,
        });

        await auditRepo.log({
          organizationId: orgId,
          actorId: userId,
          action: 'DOCUMENT_UPLOAD',
          resourceId: documentId,
          metadata: {
            filename: safeName,
            fileSize: file.size,
            mimeType,
            checksum,
            jobId: job.id,
            ...(duplicate ? { duplicateOf: duplicate.id } : {}),
          },
        }, client); // same transaction as the change it records

        return { doc, job, outbox, jobPayload, duplicate };
      });
    } catch (dbErr) {
      // Consistency cleanup: delete uploaded MinIO object if DB insert fails
      try {
        await minioService.deleteObject(storageKey);
      } catch (cleanupErr) {
        console.error('Failed to cleanup MinIO object after DB failure:', cleanupErr);
      }
      throw dbErr;
    }

    // Step 3: Publish to RabbitMQ (Transactional Outbox Publisher). Phase 4.6: bounded confirm
    // wait; audit DOC-07: one quick retry on failure, then the worker's outbox relay.
    await publishOutboxEvent(result.jobPayload, result.outbox.id, { operation: 'document_upload' });

    return {
      ...result.doc,
      job: {
        id: result.job.id,
        status: result.job.status,
        stage: result.job.stage,
      },
      duplicateOf: result.duplicate
        ? { id: result.duplicate.id, filename: result.duplicate.filename, createdAt: result.duplicate.created_at }
        : null,
    };
  }

  /**
   * List documents for the current tenant.
   */
  async listDocuments({ orgId, page, limit, search, status, type, sort }) {
    return await withTenantTransaction(orgId, async (client) => {
      return await docRepo.listByOrganization(client, { page, limit, search, status, type, sort });
    });
  }

  /** Document counts and total size for the dashboard. */
  async getSummary({ orgId }) {
    return withTenantTransaction(orgId, client => docRepo.summarize(client));
  }

  /**
   * Get document metadata by ID under tenant isolation.
   */
  async getDocument({ orgId, documentId }) {
    return await withTenantTransaction(orgId, async (client) => {
      const doc = await docRepo.findById(client, documentId);
      if (!doc) {
        throw new AppError('Document not found.', 404);
      }
      return doc;
    });
  }

  /**
   * Get processing status of a document.
   */
  async getProcessingStatus({ orgId, documentId }) {
    return await withTenantTransaction(orgId, async (client) => {
      const doc = await docRepo.findById(client, documentId);
      if (!doc) {
        throw new AppError('Document not found.', 404);
      }

      const latestJob = await jobRepo.getLatestByDocumentId(client, documentId);
      const chunkCount = await chunkRepo.countByDocumentId(client, documentId);
      const history = await jobRepo.listByDocumentId(client, documentId);

      return {
        documentId: doc.id,
        filename: doc.filename,
        documentStatus: doc.status,
        job: latestJob
          ? {
              id: latestJob.id,
              status: latestJob.status,
              stage: latestJob.stage,
              attempts: latestJob.attempts,
              maxAttempts: latestJob.max_attempts,
              errorLog: publicJobError(latestJob.error_log), // audit SEC-11: never the raw text
              startedAt: latestJob.started_at,
              finishedAt: latestJob.finished_at,
            }
          : null,
        chunkCount,
        // Phase 5.3: every processing run, newest first (no error text: see `job.errorLog`).
        history: history.map(j => ({
          id: j.id,
          status: j.status,
          stage: j.stage,
          attempts: j.attempts,
          queuedAt: j.created_at,
          startedAt: j.started_at,
          finishedAt: j.finished_at,
          durationMs: j.started_at && j.finished_at ? new Date(j.finished_at) - new Date(j.started_at) : null,
        })),
      };
    });
  }

  /**
   * Reprocess a document.
   */
  async reprocessDocument({ orgId, documentId, userId }) {
    const result = await withTenantTransaction(orgId, async (client) => {
      const doc = await docRepo.findById(client, documentId);
      if (!doc) {
        throw new AppError('Document not found.', 404);
      }

      // One active job per document: repeated clicks must not queue duplicate (re-embedding)
      // work. A 'processing' job older than the lock timeout belongs to a dead worker and
      // does not block (stale-job recovery settles it).
      // Audit DB-07: lock the document row first so two concurrent requests cannot both pass the
      // check below; the second waits, then sees the first one's job. NO KEY UPDATE does not
      // block the worker's foreign-key inserts (chunks, jobs) for this document.
      await client.query('SELECT 1 FROM documents WHERE id = $1 FOR NO KEY UPDATE', [documentId]);
      const { rows: active } = await client.query(
        `SELECT 1 FROM document_processing_jobs
          WHERE document_id = $1
            AND (status IN ('pending', 'queued', 'retrying')
                 OR (status = 'processing' AND updated_at > now() - make_interval(mins => $2)))
          LIMIT 1`,
        [documentId, env.JOB_LOCK_TIMEOUT_MINUTES || 30],
      );
      if (active.length > 0) {
        throw new AppError('This document is already being processed. Try again when it has finished.', 409);
      }

      const jobId = uuidv7();
      const job = await jobRepo.createJob(client, {
        id: jobId,
        documentId,
        organizationId: orgId,
        stage: 'text_extraction',
        status: 'queued',
        maxAttempts: env.MAX_PROCESSING_ATTEMPTS || 3,
      });

      const jobPayload = {
        event: 'document.process',
        jobId: job.id,
        documentId,
        organizationId: orgId,
        version: 1,
        ...requestIdField(), // audit WRK-04: correlates the worker's logs with this request
      };

      const outbox = await outboxRepo.createEvent(client, {
        organizationId: orgId,
        aggregateType: 'document',
        aggregateId: documentId,
        eventType: 'document.process',
        payload: jobPayload,
      });

      await auditRepo.log({
        organizationId: orgId,
        actorId: userId,
        action: 'DOCUMENT_REPROCESS_TRIGGERED',
        resourceId: documentId,
        metadata: { jobId: job.id },
      }, client); // same transaction as the change it records

      return { doc, job, outbox, jobPayload };
    });

    // Phase 4.6 bounded confirm wait; audit DOC-07: one quick retry, then the outbox relay.
    await publishOutboxEvent(result.jobPayload, result.outbox.id, { operation: 'document_reprocess' });

    return {
      message: 'Reprocessing job queued successfully',
      jobId: result.job.id,
      status: result.job.status,
    };
  }

  /**
   * Download document file stream.
   */
  async downloadDocument({ orgId, documentId }) {
    const doc = await withTenantTransaction(orgId, async (client) => {
      const d = await docRepo.findById(client, documentId);
      if (!d) {
        throw new AppError('Document not found.', 404);
      }
      return d;
    });

    const stream = await minioService.getObjectStream(doc.storage_key);
    return { stream, doc };
  }

  /**
   * Delete a document:
   * 1. Check document exists under tenant RLS and soft-delete it (committed first, so the
   *    document disappears for every reader and the worker refuses to mark it ready)
   * 2. Then remove the MinIO object and the Qdrant vectors. Doing storage cleanup only after
   *    the commit means a rollback can never leave a live row whose file is already gone.
   */
  async deleteDocument({ orgId, documentId, userId }) {
    const { doc, deletedDoc } = await withTenantTransaction(orgId, busyWhileProcessing(async (client) => {
      const doc = await docRepo.findById(client, documentId);
      if (!doc) {
        throw new AppError('Document not found.', 404);
      }

      // Soft delete in PostgreSQL
      const deletedDoc = await docRepo.softDelete(client, documentId);

      await auditRepo.log({
        organizationId: orgId,
        actorId: userId,
        action: 'DOCUMENT_DELETE',
        resourceId: documentId,
        metadata: {
          filename: doc.filename,
          storageKey: doc.storage_key,
        },
      }, client); // same transaction as the change it records

      return { doc, deletedDoc };
    }));

    // Post-commit cleanup of the stored file and the vectors (current and legacy collections).
    // Never surfaced: the document is already gone for users and retrieval ignores vectors of
    // deleted documents. A failure is recorded and retried by the worker (Phase 5.3,
    // document-cleanup.js) instead of only being logged.
    await cleanupDeletedDocument({ organizationId: orgId, documentId, storageKey: doc.storage_key });

    return deletedDoc;
  }

  /**
   * Update editable document metadata (e.g. filename rename).
   */
  async updateDocumentMetadata({ orgId, documentId, filename, userId }) {
    if (!filename || typeof filename !== 'string' || filename.trim().length === 0) {
      throw new AppError('Filename is required for update.', 400);
    }

    let safeName = sanitizeFilename(filename.trim());

    return await withTenantTransaction(orgId, busyWhileProcessing(async (client) => {
      const doc = await docRepo.findById(client, documentId);
      if (!doc) {
        throw new AppError('Document not found.', 404);
      }

      // A rename never changes the file type: the extension decides how the document is
      // processed. "report" or "report.txt" for a PDF becomes "report.pdf" / "report.txt.pdf".
      const currentExt = extensionOf(doc.filename);
      if (currentExt && extensionOf(safeName) !== currentExt) safeName = `${safeName}.${currentExt}`;
      if (safeName.length > MAX_FILENAME_LENGTH) {
        throw new AppError(`The file name is too long (at most ${MAX_FILENAME_LENGTH} characters).`, 400);
      }

      const updated = await docRepo.updateMetadata(client, documentId, { filename: safeName });

      await auditRepo.log({
        organizationId: orgId,
        actorId: userId,
        action: 'DOCUMENT_UPDATE_METADATA',
        resourceId: documentId,
        metadata: {
          previousFilename: doc.filename,
          newFilename: safeName,
        },
      }, client); // same transaction as the change it records

      return updated;
    }));
  }
}

module.exports = new DocumentService();
