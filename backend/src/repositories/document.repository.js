/**
 * Document Repository
 * All methods accept a pg client that operates within a tenant transaction context.
 */

async function createDocument(client, {
  id,
  organizationId,
  uploadedBy,
  filename,
  originalName,
  mimeType,
  fileSize,
  storageKey,
  checksum,
  status = 'uploaded',
}) {
  const query = `
    INSERT INTO documents (
      id, organization_id, uploaded_by, filename, original_name,
      mime_type, file_size, storage_key, checksum, status, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now(), now())
    RETURNING *;
  `;
  const values = [
    id,
    organizationId,
    uploadedBy,
    filename,
    originalName,
    mimeType,
    fileSize,
    storageKey,
    checksum,
    status,
  ];
  const { rows } = await client.query(query, values);
  return rows[0];
}

async function findById(client, id) {
  const query = `
    SELECT * FROM documents
    WHERE id = $1 AND deleted_at IS NULL;
  `;
  const { rows } = await client.query(query, [id]);
  return rows[0] || null;
}

/**
 * Worker: mark a live document 'processing' and return it, in one statement (Performance Phase 2,
 * P1-2). This is the worker's former status UPDATE with RETURNING *: same predicate as findById,
 * same RLS checks, and the same FOR NO KEY UPDATE row lock held until the transaction ends. The
 * returned row is the one a findById right after the UPDATE returned (status 'processing').
 * Returns null when the document does not exist, is soft-deleted or belongs to another tenant.
 */
async function markProcessing(client, id) {
  const { rows } = await client.query(
    "UPDATE documents SET status = 'processing', updated_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING *",
    [id],
  );
  return rows[0] || null;
}

// Phase 5.1: server-side search, filter and sort. Values are validated by the controller; the
// ORDER BY comes only from this fixed map (never from input), with id as a stable tie-breaker.
const LIST_SORTS = {
  newest: 'created_at DESC, id DESC',
  oldest: 'created_at ASC, id ASC',
  name: 'lower(original_name) ASC, id ASC',
  size: 'file_size DESC, id DESC',
};
const STATUS_GROUPS = { ready: ['ready'], failed: ['failed'], pending: ['uploading', 'uploaded', 'processing'] };
const TYPE_MIMES = {
  pdf: ['application/pdf'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
};
// LIKE wildcards in the search text are literal (PostgreSQL's default escape character is \)
const escapeLike = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

async function listByOrganization(client, { page = 1, limit = 20, search, status, type, sort } = {}) {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const offset = (safePage - 1) * safeLimit;

  const where = ['deleted_at IS NULL'];
  const params = [];
  const term = typeof search === 'string' ? search.trim() : '';
  if (term) {
    params.push(`%${escapeLike(term)}%`);
    where.push(`(original_name ILIKE $${params.length} OR filename ILIKE $${params.length})`);
  }
  if (STATUS_GROUPS[status]) {
    params.push(STATUS_GROUPS[status]);
    where.push(`status = ANY($${params.length}::text[])`);
  }
  if (TYPE_MIMES[type]) {
    params.push(TYPE_MIMES[type]);
    where.push(`mime_type = ANY($${params.length}::text[])`);
  }
  params.push(safeLimit, offset);

  const query = `
    SELECT *, count(*) OVER() AS total_count
    FROM documents
    WHERE ${where.join(' AND ')}
    ORDER BY ${LIST_SORTS[sort] || LIST_SORTS.newest}
    LIMIT $${params.length - 1} OFFSET $${params.length};
  `;
  const { rows } = await client.query(query, params);
  const totalCount = rows.length > 0 ? parseInt(rows[0].total_count, 10) : 0;

  const documents = rows.map(row => {
    const { total_count, ...doc } = row;
    return doc;
  });

  return {
    documents,
    pagination: {
      page: safePage,
      limit: safeLimit,
      totalCount,
      totalPages: Math.ceil(totalCount / safeLimit),
    },
  };
}

/** Phase 6: exact counts per status group and total size of the tenant's documents (RLS). */
async function summarize(client) {
  const { rows: [r] } = await client.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE status = ANY($1))::int AS ready,
            count(*) FILTER (WHERE status = ANY($2))::int AS processing,
            count(*) FILTER (WHERE status = ANY($3))::int AS failed,
            coalesce(sum(file_size), 0)::text AS bytes
       FROM documents WHERE deleted_at IS NULL`,
    [STATUS_GROUPS.ready, STATUS_GROUPS.pending, STATUS_GROUPS.failed],
  );
  return { ...r, bytes: Number(r.bytes) };
}

/** Phase 5.3: an earlier, non-deleted document with the same content in this tenant (RLS). */
async function findDuplicateByChecksum(client, checksum) {
  if (!checksum) return null;
  const { rows } = await client.query(
    `SELECT id, filename, created_at FROM documents
      WHERE checksum = $1 AND deleted_at IS NULL ORDER BY created_at LIMIT 1`,
    [checksum],
  );
  return rows[0] || null;
}

async function softDelete(client, id) {
  const query = `
    UPDATE documents
    SET deleted_at = now(), updated_at = now()
    WHERE id = $1 AND deleted_at IS NULL
    RETURNING *;
  `;
  const { rows } = await client.query(query, [id]);
  return rows[0] || null;
}

async function updateMetadata(client, id, { filename }) {
  const query = `
    UPDATE documents
    SET filename = COALESCE($2, filename), updated_at = now()
    WHERE id = $1 AND deleted_at IS NULL
    RETURNING *;
  `;
  const { rows } = await client.query(query, [id, filename]);
  return rows[0] || null;
}

module.exports = {
  createDocument,
  findById,
  markProcessing,
  listByOrganization,
  summarize,
  softDelete,
  updateMetadata,
  findDuplicateByChecksum,
};
