/**
 * Jest setupFiles entry: runs in every test worker process before each suite.
 *
 * Responsibilities
 * ────────────────
 * 1. JWT / cookie secrets: when NODE_ENV=test, env.js deliberately skips dotenv.config() so
 *    that test suites which remove or override specific variables are not contaminated by .env
 *    values. However JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be available
 *    for token signing/verification. Load them from .env only when unset in the shell.
 *
 * 2. APP_BASE_URL isolation: explicitly removed from process.env so that invitation tests which
 *    expect inviteUrl=null are not broken by shell environments that have this variable set.
 *
 * 3. Google OAuth isolation: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_CALLBACK_URL
 *    are removed so that child-process tests in app_base_url.test.js do not trigger the
 *    "APP_BASE_URL is required when Google sign-in is configured" validation error. Those tests
 *    build a minimal child env from { ...process.env } and expect env.js to exit 0 for a
 *    valid APP_BASE_URL — but if Google OAuth vars are present and APP_BASE_URL is missing, the
 *    child exits 1 instead. Removing them here ensures the child env is clean.
 *
 * 4. RabbitMQ test-queue enforcement: RABBITMQ_QUEUE, RABBITMQ_RETRY_QUEUE and RABBITMQ_DLQ
 *    must contain "test" to satisfy the safety guards in rabbitmq_reliability.test.js and
 *    job_recovery.test.js. If the shell already set isolated test-queue names they are kept;
 *    otherwise the standard test names are set here. The shell NEVER needs to pre-set these.
 *
 * What is NOT loaded here
 * ───────────────────────
 * - APP_BASE_URL: intentionally absent (see point 2 above).
 * - Google OAuth credentials: intentionally absent (see point 3 above).
 * - DATABASE_URL / REDIS_URL: must be explicitly set by the caller (guard-test-db.js enforces
 *   this). Loading them here would defeat the guard's purpose of refusing dev database runs.
 */

const fs = require('fs');
const path = require('path');

const ENV_FILE = path.join(__dirname, '..', '.env');

// ─── 1. Load JWT / cookie secrets from .env when missing ──────────────────────

const SECRETS_TO_LOAD = ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'];

function loadSecretsIfMissing() {
  const missing = SECRETS_TO_LOAD.filter(k => !process.env[k]);
  if (missing.length === 0) return;

  let dotenvFile;
  try {
    dotenvFile = fs.readFileSync(ENV_FILE, 'utf8');
  } catch {
    return; // No .env file — the caller must set the vars explicitly.
  }

  // Parse .env manually (key=value, skip comments and blanks) to avoid dotenv's side effects.
  for (const line of dotenvFile.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!missing.includes(key) || process.env[key] !== undefined) continue;
    // Strip optional surrounding quotes (single or double).
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadSecretsIfMissing();

// ─── 2. Remove APP_BASE_URL so invitation tests see inviteUrl = null ──────────

delete process.env.APP_BASE_URL;

// ─── 3. Remove Google OAuth vars so child-process env tests exit 0 ───────────
//
// app_base_url.test.js spawns child processes with { ...process.env } to test env.js
// validation. If GOOGLE_CLIENT_ID/SECRET/CALLBACK_URL are present in process.env, the child's
// google-oauth-config check requires APP_BASE_URL as well (since Google sign-in is "partially
// configured"). Those tests delete APP_BASE_URL from the child env, which then fails validation
// with "APP_BASE_URL is required when Google sign-in is configured" (exit 1). Removing the
// Google vars here prevents that cascade without changing any test assertions.

delete process.env.GOOGLE_CLIENT_ID;
delete process.env.GOOGLE_CLIENT_SECRET;
delete process.env.GOOGLE_CALLBACK_URL;

// ─── 4. Enforce test-safe RabbitMQ queue names ───────────────────────────────
//
// The safety guards in rabbitmq_reliability.test.js and job_recovery.test.js refuse to purge
// any queue whose name does not contain "test". If the shell has not set these variables (or
// has set them to development values from .env), enforce the standard test queue names.

const TEST_QUEUE          = 'documind.test.document.process';
const TEST_RETRY_QUEUE    = 'documind.test.document.process.retry';
const TEST_DLQ            = 'documind.test.document.process.dlq';
const TEST_EXCHANGE       = 'documind.test.document.exchange';

function isTestQueue(name) {
  return typeof name === 'string' && /test/i.test(name);
}

if (!isTestQueue(process.env.RABBITMQ_QUEUE))       process.env.RABBITMQ_QUEUE       = TEST_QUEUE;
if (!isTestQueue(process.env.RABBITMQ_RETRY_QUEUE)) process.env.RABBITMQ_RETRY_QUEUE = TEST_RETRY_QUEUE;
if (!isTestQueue(process.env.RABBITMQ_DLQ))         process.env.RABBITMQ_DLQ         = TEST_DLQ;
if (!isTestQueue(process.env.RABBITMQ_EXCHANGE))    process.env.RABBITMQ_EXCHANGE    = TEST_EXCHANGE;

// ─── 5. Enforce a test-only Qdrant collection ────────────────────────────────
//
// The suites upsert and delete vectors. Never let them touch a development collection
// inherited from .env: unless the shell already selected a collection whose name contains
// "test", use the dedicated versioned test collection.

if (!/test/i.test(process.env.QDRANT_COLLECTION || '')) {
  process.env.QDRANT_COLLECTION = 'documind_test_chunks_cf_bge_base_v1';
}
delete process.env.QDRANT_LEGACY_COLLECTION;

// ─── 6. Enforce a test-only storage bucket (audit CI-03) ─────────────────────
//
// The suites upload and delete objects. Unless the shell already selected a bucket whose name
// contains "test", use the dedicated test bucket (never a development or production one).

if (!/test/i.test(process.env.MINIO_BUCKET || '')) {
  process.env.MINIO_BUCKET = 'documind-test';
}
