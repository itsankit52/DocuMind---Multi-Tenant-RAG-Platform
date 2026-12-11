#!/usr/bin/env node
/**
 * READ-ONLY storage report: bucket objects against document rows (audit DOC-12).
 *
 *   node scripts/storage-orphan-report.js                      # every organization
 *   node scripts/storage-orphan-report.js --org <uuid>         # one organization
 *   node scripts/storage-orphan-report.js --min-age-minutes 60 # ignore younger objects (default 60)
 *
 * An upload stores the object first and then commits the document row. A crash in between leaves
 * an object no row points to. Reported:
 *   - orphanObjects: objects under organizations/<org>/documents/ that no document row (deleted
 *     or not) references, older than --min-age-minutes (younger ones may be uploads in progress);
 *   - missingObjects: live (not deleted) documents whose object is not in the bucket.
 * Deleted documents whose cleanup is still pending are left to the worker's cleanup retries.
 *
 * Writes nothing and deletes nothing: remove orphans only after checking them. Output: ids and
 * counts only (no filenames, no content). Exit code 1 when anything is reported, 2 on error.
 * Runs with the API's environment (DATABASE_URL, MINIO_*); each organization's rows are read
 * inside its own tenant transaction (RLS).
 * Cost: one bucket list request per 1000 objects (B2: class C transactions).
 */

const path = require('path');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^organizations\/([0-9a-f-]{36})\/documents\/([0-9a-f-]{36})\//i;

function parseArgs(argv) {
  const args = { minAgeMinutes: 60 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--org') args.org = argv[++i];
    else if (argv[i] === '--min-age-minutes') args.minAgeMinutes = Number(argv[++i]);
    else throw new Error(`Unknown argument ${argv[i]}`);
  }
  if (args.org && !UUID_RE.test(args.org)) throw new Error('--org must be an organization id');
  if (!Number.isInteger(args.minAgeMinutes) || args.minAgeMinutes < 0 || args.minAgeMinutes > 10080) {
    throw new Error('--min-age-minutes must be 0..10080');
  }
  return args;
}

/**
 * Pure comparison. objects: [{ name, lastModified }]; rows: [{ id, storage_key, deleted_at }].
 * Returns ids only (the object key contains the file name).
 */
function compareStorage(objects, rows, { now = Date.now(), minAgeMs = 0 } = {}) {
  const referenced = new Set(rows.map(r => r.storage_key));
  const present = new Set(objects.map(o => o.name));
  const orphanObjects = objects
    .filter(o => !referenced.has(o.name) && now - new Date(o.lastModified).getTime() >= minAgeMs)
    .map((o) => {
      const m = KEY_RE.exec(o.name);
      return m ? { organizationId: m[1], documentId: m[2] } : { organizationId: null, documentId: null };
    });
  const missingObjects = rows
    .filter(r => !r.deleted_at && !present.has(r.storage_key))
    .map(r => ({ documentId: r.id }));
  return { orphanObjects, missingObjects };
}

/** Every object under a prefix. */
function listObjects(minioClient, bucket, prefix) {
  return new Promise((resolve, reject) => {
    const out = [];
    const stream = minioClient.listObjectsV2(bucket, prefix, true);
    stream.on('data', (o) => { if (o && o.name) out.push({ name: o.name, lastModified: o.lastModified }); });
    stream.on('error', reject);
    stream.on('end', () => resolve(out));
  });
}

/** Report for the given organizations (dependencies passed in, so tests use the real services). */
async function buildReport({ pool, withTenantTransaction, minioClient, bucket, org, minAgeMinutes = 60, now = Date.now() }) {
  const orgs = org
    ? [org]
    : (await pool.query('SELECT id FROM organizations ORDER BY created_at')).rows.map(r => r.id);
  const totals = { organizations: orgs.length, objects: 0, documents: 0, orphanObjects: 0, missingObjects: 0 };
  const findings = [];
  for (const organizationId of orgs) {
    const objects = await listObjects(minioClient, bucket, `organizations/${organizationId}/documents/`);
    const rows = await withTenantTransaction(organizationId, async (client) => (await client.query(
      'SELECT id, storage_key, deleted_at FROM documents WHERE organization_id = $1', [organizationId])).rows);
    const { orphanObjects, missingObjects } = compareStorage(objects, rows, { now, minAgeMs: minAgeMinutes * 60000 });
    totals.objects += objects.length;
    totals.documents += rows.length;
    totals.orphanObjects += orphanObjects.length;
    totals.missingObjects += missingObjects.length;
    for (const o of orphanObjects) findings.push({ orphanObject: { organizationId, documentId: o.documentId } });
    for (const m of missingObjects) findings.push({ missingObject: { organizationId, documentId: m.documentId } });
  }
  return { totals, findings };
}

async function main() {
  process.chdir(path.join(__dirname, '..'));
  const args = parseArgs(process.argv.slice(2));
  const { pool } = require('../src/db');
  const { withTenantTransaction } = require('../src/db/transaction');
  const minio = require('../src/storage/minio.service');
  const { totals, findings } = await buildReport({
    pool, withTenantTransaction, minioClient: minio.client, bucket: minio.defaultBucket, org: args.org, minAgeMinutes: args.minAgeMinutes,
  });
  for (const f of findings) console.log(JSON.stringify(f));
  console.log(JSON.stringify({ bucket: minio.defaultBucket, minAgeMinutes: args.minAgeMinutes, ...totals }));
  await pool.end().catch(() => {});
  return totals.orphanObjects || totals.missingObjects ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((err) => {
    const { redactString } = require('../src/observability/logger');
    console.error(`storage-orphan-report failed: ${err.name}: ${redactString(err.message)}`);
    process.exit(2);
  });
}

module.exports = { parseArgs, compareStorage, buildReport };
