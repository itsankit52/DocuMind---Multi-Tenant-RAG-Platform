/**
 * Admin audit-log reads (Phase 5.6). Rows are read inside the organization's tenant transaction
 * (documind_app, FORCE RLS), so another organization's entries can never be returned even if a
 * caller passed the wrong id. Newest first, keyset pagination on (created_at, id).
 */

const { pool } = require('../db');
const { withTenantTransaction } = require('../db/transaction');
const AppError = require('../utils/AppError');
const { sanitizeMetadata } = require('./sanitize');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACTION_RE = /^[A-Z_]{3,100}$/;
// Audit DB-05: the cursor keeps the timestamp as UTC text with microseconds. A JS Date cuts it to
// milliseconds, which skipped rows written in the same millisecond as a page boundary (e.g. one
// transaction). Older millisecond cursors still parse.
const CURSOR_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const CURSOR_AT_SQL = `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at`;

function decodeCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === '') return null;
  try {
    const [at, id] = Buffer.from(String(cursor), 'base64url').toString('utf8').split('|');
    if (CURSOR_AT_RE.test(at || '') && !Number.isNaN(new Date(at).getTime()) && UUID_RE.test(id || '')) return { at, id };
  } catch { /* fall through */ }
  throw new AppError('Invalid cursor.', 400);
}

/**
 * Conversations are private to their creator, but entries written before that rule stored the
 * conversation title (= the start of the first question). Never return it to an admin.
 */
function visibleMetadata(action, metadata) {
  const clean = sanitizeMetadata(metadata);
  if (typeof action === 'string' && action.startsWith('CONVERSATION_')) delete clean.title;
  return clean;
}

const encodeCursor = (row) => Buffer.from(`${row.cursor_at || new Date(row.created_at).toISOString()}|${row.id}`).toString('base64url');

/**
 * @param {{ organizationId: string, action?: string, actorId?: string, from?: string, to?: string,
 *           cursor?: string, limit?: number }} q  (validated by the controller)
 */
async function listAuditLogs({ organizationId, action, actorId, from, to, cursor, limit = 50 }) {
  if (action !== undefined && !ACTION_RE.test(action)) throw new AppError('Invalid action filter.', 400);
  if (actorId !== undefined && !UUID_RE.test(actorId)) throw new AppError('Invalid actor filter.', 400);
  const after = decodeCursor(cursor);
  const n = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 50));

  const where = ['organization_id = $1'];
  const params = [organizationId];
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };
  if (action) add('action = ?', action);
  if (actorId) add('actor_id = ?', actorId);
  if (from) add('created_at >= ?', from);
  if (to) add('created_at < ?', to);
  if (after) {
    params.push(after.at, after.id);
    where.push(`(created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  params.push(n + 1);

  const rows = await withTenantTransaction(organizationId, async (client) => (await client.query(
    `SELECT id, actor_id, action, resource_id, metadata, created_at, ${CURSOR_AT_SQL} FROM audit_logs
      WHERE ${where.join(' AND ')}
      ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
    params,
  )).rows);

  const page = rows.slice(0, n);
  const actorIds = [...new Set(page.map(r => r.actor_id).filter(Boolean))];
  const actors = new Map();
  if (actorIds.length) {
    const { rows: users } = await pool.query('SELECT id, email, full_name FROM users WHERE id = ANY($1::uuid[])', [actorIds]);
    for (const u of users) actors.set(u.id, { id: u.id, email: u.email, fullName: u.full_name });
  }

  return {
    entries: page.map(r => ({
      id: r.id,
      action: r.action,
      actor: r.actor_id ? (actors.get(r.actor_id) || { id: r.actor_id }) : null, // null = system/worker
      resourceId: r.resource_id,
      metadata: visibleMetadata(r.action, r.metadata),
      createdAt: r.created_at,
    })),
    nextCursor: rows.length > n ? encodeCursor(page[page.length - 1]) : null,
  };
}

/** Distinct actions recorded for the organization (for the filter menu). */
async function listActions(organizationId) {
  return withTenantTransaction(organizationId, async (client) => (await client.query(
    'SELECT DISTINCT action FROM audit_logs WHERE organization_id = $1 ORDER BY action', [organizationId],
  )).rows.map(r => r.action));
}

module.exports = { listAuditLogs, listActions, decodeCursor, encodeCursor };
