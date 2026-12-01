#!/usr/bin/env node
/**
 * EXPLAIN (ANALYZE, BUFFERS) of the read queries behind the benchmarked endpoints — documind_test ONLY.
 * Every statement runs in a BEGIN READ ONLY transaction that is rolled back.
 * Tenant tables run exactly like src/db/transaction.js: SET LOCAL ROLE documind_app +
 * set_config(PG_TENANT_SETTING, <bench org>, true), so RLS applies. Non-tenant queries
 * (users / memberships / organizations) run under the connection role, as the API does.
 * SQL text is copied from src/repositories/*. Output: docs/perf/results/explain-<ts>.json
 */
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(path.join(ROOT, 'backend', 'package.json'));
const { Client } = require('pg');
const dev = require('dotenv').parse(readFileSync(path.join(ROOT, 'backend', '.env')));
const F = JSON.parse(readFileSync(path.join(ROOT, 'docs', 'perf', 'fixtures.json'), 'utf8'));
const url = new URL(dev.DATABASE_URL);
url.pathname = '/documind_test';
const TENANT_SETTING = dev.PG_TENANT_SETTING || 'app.current_tenant';
const owner = F.userIds[0];

const Q = [
  ['auth: users.findById', false, 'SELECT id, email, full_name, status FROM users WHERE id = $1', [owner]],
  ['auth: getAuthMethods (withAppRole)', false, `SELECT (u.password_hash IS NOT NULL) AS password, EXISTS (SELECT 1 FROM oauth_accounts oa WHERE oa.user_id = u.id AND oa.provider = $2) AS google FROM users u WHERE u.id = $1`, [owner, 'google']],
  ['org: findMembershipsByUser', false, `SELECT m.organization_id, o.name, o.slug, m.role FROM memberships m JOIN organizations o ON m.organization_id = o.id WHERE m.user_id = $1 AND m.status = 'active' AND o.status = 'active'`, [owner]],
  ['tenant: validateMembership', false, `SELECT m.role FROM memberships m JOIN organizations o ON o.id = m.organization_id WHERE m.user_id = $1 AND m.organization_id = $2 AND m.status = 'active' AND o.status = 'active'`, [owner, F.organizationId]],
  ['org: listMembers', false, `SELECT u.id, u.email, u.full_name, m.role, m.status, m.created_at FROM memberships m JOIN users u ON m.user_id = u.id WHERE m.organization_id = $1 AND m.status = 'active' ORDER BY m.created_at ASC`, [F.organizationId]],
  ['invitations: listByOrganization', true, `WITH invitations AS (SELECT id, organization_id, email, role, CASE WHEN status = 'pending' AND expires_at <= now() THEN 'expired' ELSE status END AS status, invited_by, accepted_by, revoked_by, expires_at, accepted_at, revoked_at, created_at, updated_at FROM organization_invitations WHERE organization_id = $1), filtered AS (SELECT * FROM invitations WHERE ($2::text IS NULL OR status = $2::text)), total AS (SELECT count(*) AS total_count FROM filtered) SELECT total.total_count, page_rows.* FROM total LEFT JOIN LATERAL (SELECT * FROM filtered ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4) page_rows ON true ORDER BY page_rows.created_at DESC, page_rows.id DESC`, [F.organizationId, null, 10, 0]],
  ['documents: list', true, 'SELECT *, count(*) OVER() AS total_count FROM documents WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT $1 OFFSET $2', [50, 0]],
  ['documents: findById', true, 'SELECT * FROM documents WHERE id = $1 AND deleted_at IS NULL', [F.documentId]],
  ['jobs: latest for document', true, 'SELECT * FROM document_processing_jobs WHERE document_id = $1 ORDER BY created_at DESC LIMIT 1', [F.documentId]],
  ['chunks: countByDocumentId', true, 'SELECT count(*)::int AS count FROM document_chunks WHERE document_id = $1', [F.documentId]],
  ['conversations: list', true, 'SELECT *, count(*) OVER() AS total_count FROM conversations WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT $1 OFFSET $2', [50, 0]],
  ['conversations: findById', true, 'SELECT * FROM conversations WHERE id = $1 AND deleted_at IS NULL', [F.conversationId]],
  ['messages: by conversation', true, 'SELECT * FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC', [F.conversationId]],
  ['citations: by conversation', true, 'SELECT c.id, c.message_id, c.document_id, c.chunk_id, c.chunk_index, c.document_name, c.page_number, c.relevance_score, c.created_at FROM citations c JOIN messages m ON m.id = c.message_id WHERE m.conversation_id = $1 ORDER BY m.created_at ASC, c.relevance_score DESC NULLS LAST', [F.conversationId]],
];

const c = new Client({ connectionString: url.toString() });
await c.connect();
const { rows: [who] } = await c.query('SELECT current_database() AS db');
if (who.db !== 'documind_test') { console.error(`ABORT: connected to ${who.db}`); process.exit(2); }

const out = [];
for (const [name, tenant, sql, params] of Q) {
  await c.query('BEGIN READ ONLY');
  try {
    if (tenant) {
      await c.query('SET LOCAL ROLE documind_app');
      await c.query('SELECT set_config($1, $2, true)', [TENANT_SETTING, F.organizationId]);
    }
    const { rows: [r] } = await c.query(`SELECT current_user AS role, current_setting($1, true) AS tenant`, [TENANT_SETTING]);
    const { rows } = await c.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
    const plan = rows[0]['QUERY PLAN'][0];
    const nodes = [];
    (function walk(n) { nodes.push(`${n['Node Type']}${n['Index Name'] ? `(${n['Index Name']})` : n['Relation Name'] ? `(${n['Relation Name']})` : ''}`); (n.Plans || []).forEach(walk); })(plan.Plan);
    out.push({ name, role: r.role, rlsTenant: tenant ? r.tenant : null, planningMs: plan['Planning Time'], executionMs: plan['Execution Time'], rows: plan.Plan['Actual Rows'], sharedHit: plan.Plan['Shared Hit Blocks'], sharedRead: plan.Plan['Shared Read Blocks'], nodes });
  } finally {
    await c.query('ROLLBACK');
  }
}
const { rows: idx } = await c.query(`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1, 2`);
const { rows: sizes } = await c.query(`SELECT relname, n_live_tup::int AS rows, seq_scan::int, idx_scan::int FROM pg_stat_user_tables ORDER BY relname`);
await c.end();
const file = path.join(ROOT, 'docs', 'perf', 'results', `explain-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
writeFileSync(file, JSON.stringify({ database: 'documind_test', queries: out, indexes: idx, tables: sizes }, null, 2));
for (const q of out) console.log(`${q.name.padEnd(34)} role=${q.role.padEnd(15)} plan=${q.planningMs.toFixed(3)}ms exec=${q.executionMs.toFixed(3)}ms rows=${q.rows} ${q.nodes.join(' > ')}`);
console.log(`indexes=${idx.length} -> ${path.relative(ROOT, file)}`);
