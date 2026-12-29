const express = require('express');
const multer = require('multer');
const env = require('../config/env');
const documentService = require('./document.service');
const { checkRole } = require('../middleware/rbac');
const AppError = require('../utils/AppError');
const zod = require('zod');
const rateLimiter = require('../middleware/rate-limiter');
const logger = require('../observability/logger');

const router = express.Router();

// Phase 5.2 (M3): uploads and reprocessing start paid embedding work, so each user gets one shared
// budget per organization. Runs before multer, so a refused upload is not read or stored. Keeps
// counting in memory while Redis is unreachable instead of failing open.
const ingestRateLimiter = rateLimiter({
  windowMs: 60 * 60 * 1000,
  max: env.DOCUMENT_INGEST_RATE_LIMIT,
  memoryFallback: true,
  keyGenerator: (req) => `ratelimit:ingest:${req.tenantId}:${req.user.id}`,
});

// Configure Multer for in-memory handling with size limit
const maxSizeBytes = (env.MAX_FILE_SIZE_MB || 10) * 1024 * 1024;
const upload = multer({
  storage: multer.memoryStorage(),
  // Audit DOC-08: browsers send the filename as UTF-8 without declaring a charset; the default
  // (latin1) stored "résumé.pdf" as "rÃ©sumÃ©.pdf".
  defParamCharset: 'utf8',
  limits: {
    fileSize: maxSizeBytes,
    files: 1, // exactly one file part ("file")
    fields: 5, // the frontend sends no text fields; a few are tolerated, never unbounded
    fieldSize: 1024,
    parts: 6,
  },
});

// Middleware to wrap multer upload with standard error handling
function uploadSingleFile(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return next(new AppError(`File size exceeds maximum limit of ${env.MAX_FILE_SIZE_MB}MB.`, 413));
        }
        return next(new AppError(`Upload error: ${err.message}`, 400));
      }
      // Anything else comes from the multipart parser (malformed part header, truncated body,
      // ...): a bad request, not a server failure. Parser text is not echoed.
      return next(new AppError('Malformed upload request.', 400));
    }
    next();
  });
}

// 1. Upload document (Admin & Member only)
router.post('/', checkRole(['admin', 'member']), ingestRateLimiter, uploadSingleFile, async (req, res, next) => {
  try {
    const orgId = res.locals.tenantId || req.tenantId;
    const userId = req.user.id;

    if (!req.file) {
      return next(new AppError('No file uploaded. Expected field name: "file"', 400));
    }

    const document = await documentService.uploadDocument({
      userId,
      orgId,
      file: req.file,
    });

    res.status(201).json({
      status: 'success',
      data: {
        document,
      },
    });
  } catch (err) {
    next(err);
  }
});

const listQuerySchema = zod.object({
  page: zod.string().max(10).optional(),
  limit: zod.string().max(10).optional(),
  search: zod.string().max(100, 'Search is limited to 100 characters.').optional(),
  status: zod.enum(['ready', 'failed', 'pending']).optional(),
  type: zod.enum(['pdf', 'docx']).optional(),
  sort: zod.enum(['newest', 'oldest', 'name', 'size']).optional(),
});

// Totals for the dashboard (before '/:id' routes, which would match "summary")
router.get('/summary', checkRole(['admin', 'member', 'viewer']), async (req, res, next) => {
  try {
    const summary = await documentService.getSummary({ orgId: res.locals.tenantId || req.tenantId });
    res.status(200).json({ status: 'success', data: { summary } });
  } catch (err) {
    next(err);
  }
});

// 2. List documents (Admin, Member, Viewer)
router.get('/', checkRole(['admin', 'member', 'viewer']), async (req, res, next) => {
  try {
    const orgId = res.locals.tenantId || req.tenantId;
    // Phase 5.1: optional search/filter/sort (unknown parameters are ignored, as before)
    const parsed = listQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return next(AppError.fromZod(parsed.error));
    }
    const { page, limit, search, status, type, sort } = parsed.data;

    const result = await documentService.listDocuments({
      orgId,
      page,
      limit,
      search,
      status,
      type,
      sort,
    });

    res.status(200).json({
      status: 'success',
      data: result,
    });
  } catch (err) {
    next(err);
  }
});

// 3. Get document metadata (Admin, Member, Viewer)
router.get('/:documentId', checkRole(['admin', 'member', 'viewer']), async (req, res, next) => {
  try {
    const orgId = res.locals.tenantId || req.tenantId;
    const { documentId } = req.params;

    const document = await documentService.getDocument({
      orgId,
      documentId,
    });

    res.status(200).json({
      status: 'success',
      data: {
        document,
      },
    });
  } catch (err) {
    next(err);
  }
});

// 4. Download document stream (Admin, Member, Viewer)
router.get('/:documentId/download', checkRole(['admin', 'member', 'viewer']), async (req, res, next) => {
  try {
    const orgId = res.locals.tenantId || req.tenantId;
    const { documentId } = req.params;

    const { stream, doc } = await documentService.downloadDocument({
      orgId,
      documentId,
    });

    res.setHeader('Content-Type', doc.mime_type);
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(doc.original_name)}"`);
    res.setHeader('Content-Length', doc.file_size);

    // Audit BE-11: a storage failure before the first byte is a JSON 500; after it, the response is
    // aborted (never left hanging). A client that goes away destroys the storage stream, so its
    // socket is not held until a timeout.
    stream.on('error', (err) => {
      if (!res.headersSent) {
        logger.error('document.download.failed', { error: err });
        // The file's headers were set but not sent: the error is JSON, not a truncated PDF
        for (const name of ['Content-Type', 'Content-Disposition', 'Content-Length']) res.removeHeader(name);
        next(new AppError('Failed to stream file.', 500));
      } else {
        logger.error('document.download.interrupted', { error: err });
        res.destroy(err);
      }
    });
    res.on('close', () => {
      if (!res.writableFinished) stream.destroy();
    });
    stream.pipe(res);
  } catch (err) {
    next(err);
  }
});

// 5. Delete document (Admin & Member only)
router.delete('/:documentId', checkRole(['admin', 'member']), async (req, res, next) => {
  try {
    const orgId = res.locals.tenantId || req.tenantId;
    const { documentId } = req.params;
    const userId = req.user.id;

    await documentService.deleteDocument({
      orgId,
      documentId,
      userId,
    });

    res.status(200).json({
      status: 'success',
      message: 'Document deleted successfully',
    });
  } catch (err) {
    next(err);
  }
});

// 6. Update document metadata / rename (Admin & Member only)
router.patch('/:documentId', checkRole(['admin', 'member']), async (req, res, next) => {
  try {
    const orgId = res.locals.tenantId || req.tenantId;
    const { documentId } = req.params;
    const { filename } = req.body;
    const userId = req.user.id;

    const document = await documentService.updateDocumentMetadata({
      orgId,
      documentId,
      filename,
      userId,
    });

    res.status(200).json({
      status: 'success',
      data: {
        document,
      },
    });
  } catch (err) {
    next(err);
  }
});

// 7. Get document processing status (Admin, Member, Viewer)
router.get('/:documentId/processing', checkRole(['admin', 'member', 'viewer']), async (req, res, next) => {
  try {
    const orgId = res.locals.tenantId || req.tenantId;
    const { documentId } = req.params;

    const statusInfo = await documentService.getProcessingStatus({
      orgId,
      documentId,
    });

    res.status(200).json({
      status: 'success',
      data: statusInfo,
    });
  } catch (err) {
    next(err);
  }
});

// 8. Trigger document reprocessing (Admin & Member only)
router.post('/:documentId/reprocess', checkRole(['admin', 'member']), ingestRateLimiter, async (req, res, next) => {
  try {
    const orgId = res.locals.tenantId || req.tenantId;
    const { documentId } = req.params;
    const userId = req.user.id;

    const result = await documentService.reprocessDocument({
      orgId,
      documentId,
      userId,
    });

    res.status(200).json({
      status: 'success',
      data: result,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
