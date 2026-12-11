const { pool } = require('./index');
const env = require('../config/env');
const { metrics, safe } = require('../observability/metrics');

// Strict shapes for the only two values interpolated into the one-round-trip preamble (P1-1).
const TENANT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SETTING_NAME_RE = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;

/**
 * The transaction preamble as ONE simple-protocol query (P1-1): BEGIN, SET LOCAL ROLE and the
 * transaction-local tenant setting travel in a single round trip instead of three. A query string
 * cannot carry bind parameters, so this form is used only when the tenant id is a canonical UUID
 * and the setting name a plain `namespace.name` identifier; both are additionally quoted with
 * escapeLiteral. Anything else returns null and the caller keeps the parameterised 3-statement path,
 * so a malformed tenant id behaves exactly as before (and is never spliced into SQL).
 */
function combinedPreamble(client, settingName, tenantId, limitStatements = []) {
  if (typeof tenantId !== 'string' || !TENANT_UUID_RE.test(tenantId)) return null;
  if (typeof settingName !== 'string' || !SETTING_NAME_RE.test(settingName)) return null;
  if (typeof client.escapeLiteral !== 'function') return null;
  const limits = limitStatements.map(s => `${s}; `).join('');
  return `BEGIN; SET LOCAL ROLE documind_app; ${limits}`
    + `SELECT set_config(${client.escapeLiteral(settingName)}, ${client.escapeLiteral(tenantId)}, true)`;
}

// Phase 3.2 (H3/H4): transaction-local limits for API tenant transactions. SET LOCAL ends with the
// transaction (COMMIT or ROLLBACK), so a limit can never carry over to the next user of a pooled
// connection. Only non-negative safe integers from the validated config are ever spliced into
// SQL; 0 (or anything else) leaves that setting at the server default, exactly as before.
const API_LIMIT_SETTINGS = [
  ['statement_timeout', 'DB_API_STATEMENT_TIMEOUT_MS'],
  ['lock_timeout', 'DB_API_LOCK_TIMEOUT_MS'],
  ['idle_in_transaction_session_timeout', 'DB_API_IDLE_TX_TIMEOUT_MS'],
];

// PostgreSQL stores these timeouts as a 32-bit millisecond count.
const MAX_TIMEOUT_MS = 2147483647;

/**
 * The SET LOCAL statements for a tenant transaction in this process.
 *
 * The worker's job transaction deliberately stays open across downloads, embedding and Qdrant
 * calls (the row lock is the liveness signal for stale-job recovery), so it gets no statement or
 * lock limit. Audit DOC-04: it does get an explicit idle-in-transaction limit of
 * JOB_LOCK_TIMEOUT_MINUTES, so a server default (e.g. a managed provider's) can no longer end a
 * long embedding run, and a hung worker still cannot hold the job open forever.
 */
function transactionLimitStatements(processRole, config) {
  if (processRole === 'worker') {
    const minutes = config.JOB_LOCK_TIMEOUT_MINUTES;
    if (!Number.isSafeInteger(minutes) || minutes <= 0) return [];
    return [`SET LOCAL idle_in_transaction_session_timeout = ${Math.min(minutes * 60000, MAX_TIMEOUT_MS)}`];
  }
  const statements = [];
  for (const [setting, key] of API_LIMIT_SETTINGS) {
    const ms = config[key];
    if (Number.isSafeInteger(ms) && ms > 0) statements.push(`SET LOCAL ${setting} = ${ms}`);
  }
  return statements;
}

/**
 * Executes a block of database operations within a transaction,
 * setting the tenant context for RLS.
 *
 * @param {string} tenantId - The organization ID to set as the tenant context.
 * @param {function} callback - Async function containing the DB operations.
 * @returns {Promise<any>} - Result of the callback.
 */
async function withTenantTransaction(tenantId, callback) {
  const client = await pool.connect();
  try {
    const limits = transactionLimitStatements(process.env.DOCUMIND_PROCESS_ROLE, env);
    const preamble = combinedPreamble(client, env.PG_TENANT_SETTING, tenantId, limits);
    if (preamble) {
      // Same statements, same order, one round trip. If any part fails, the server skips
      // the rest and the transaction is rolled back below, exactly as with separate statements.
      await client.query(preamble);
    } else {
      await client.query('BEGIN');

      // Ensure we run under the non-superuser application role so RLS is strictly enforced
      await client.query('SET LOCAL ROLE documind_app');
      for (const statement of limits) await client.query(statement);

      // Set the tenant context for this transaction
      // Passing true as 3rd parameter makes it transaction-local (equivalent to SET LOCAL).
      await client.query('SELECT set_config($1, $2, true)', [env.PG_TENANT_SETTING, tenantId]);
    }

    const result = await callback(client);

    await client.query('COMMIT');
    return result;
  } catch (error) {
    safe(() => metrics.dbTransactionErrors.inc());
    await client.query('ROLLBACK').catch(() => {}); // audit BE-10: never mask the original error
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  withTenantTransaction,
  combinedPreamble,
  transactionLimitStatements,
};
