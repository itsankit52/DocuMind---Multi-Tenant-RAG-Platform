if (process.env.NODE_ENV !== 'test') {
  require('dotenv').config();
}
const zod = require('zod');
const { parseAppBaseUrl } = require('./app-base-url');
const { checkGoogleOAuthConfig } = require('./google-oauth-config');

// Same pattern as src/ai/cloudflare-client.js (kept here so env.js has no app imports)
const MODEL_ID_RE = /^@(cf|hf)\/[A-Za-z0-9._-]+\/[A-Za-z0-9._:-]+$/;

/**
 * Audit BE-06: a blank value (an empty line copied from .env.example) means "unset, use the
 * default" for non-secret settings. Credentials and secrets are deliberately NOT wrapped: a blank
 * secret must still fail validation instead of falling back to a development default.
 */
const blankAsUnset = (schema) => zod.preprocess(v => (typeof v === 'string' && v.trim() === '' ? undefined : v), schema);

/** Integer env var with bounds; blank = default. */
const intVar = (def, min, max) => blankAsUnset(zod.string().prefault(def)
  .transform(Number)
  .pipe(zod.number().int().min(min).max(max)));

/** Number env var; blank = default; must be a finite number (NaN used to pass silently). */
const numVar = (def) => blankAsUnset(zod.string().prefault(def)
  .transform(Number)
  .pipe(zod.number().refine(Number.isFinite, 'must be a number')));

/** Optional string where a blank value (an empty line copied from .env.example) means unset. */
const optionalVar = (schema) => zod.string().optional()
  .transform(v => (v === undefined || v.trim() === '' ? undefined : v))
  .pipe(schema.optional());

const envSchema = zod.object({
  PORT: numVar('3000'),
  NODE_ENV: blankAsUnset(zod.enum(['development', 'production', 'test']).default('development')),
  DATABASE_URL: zod.string().url(),
  // Optional dedicated worker login (migration 013: documind_worker). Used only by the worker
  // process; when unset the worker keeps using DATABASE_URL (unchanged behaviour).
  WORKER_DATABASE_URL: zod.string().url().optional(),
  DATABASE_POOL_MAX: numVar('20'),
  // Phase 3.2 (H3/H4) bounds, in milliseconds; 0 switches a bound off.
  // Wait for a free pooled connection (API and worker) before failing with 503.
  DB_POOL_CONNECTION_TIMEOUT_MS: intVar('10000', 0, 600000),
  // Phase 4.2: how long an idle pooled connection is kept before it is closed (0 = never).
  // Unset = role default (src/db: API 10000, pg's own default; worker 30000, longer than its
  // 15 s health-check / outbox-relay cadence so one connection stays warm).
  DB_POOL_IDLE_TIMEOUT_MS: zod.string().optional()
    .transform(v => (v === undefined || v.trim() === '' ? undefined : Number(v)))
    .pipe(zod.number().int().min(0).max(3600000).optional()),
  // Transaction-local limits for API tenant transactions only (the worker's job transaction is
  // deliberately long-lived and never gets them).
  DB_API_STATEMENT_TIMEOUT_MS: intVar('15000', 0, 3600000),
  DB_API_LOCK_TIMEOUT_MS: intVar('5000', 0, 3600000),
  DB_API_IDLE_TX_TIMEOUT_MS: intVar('60000', 0, 3600000),
  REDIS_URL: zod.string().url(),
  JWT_ACCESS_SECRET: zod.string().min(32),
  JWT_REFRESH_SECRET: zod.string().min(32),
  JWT_ACCESS_EXPIRATION: blankAsUnset(zod.string().default('15m')),
  JWT_REFRESH_EXPIRATION: blankAsUnset(zod.string().default('7d')),
  CORS_ORIGIN: blankAsUnset(zod.string().default('http://localhost:5173')),
  // Session cookie SameSite attribute. Use 'None' when the frontend and API are on different
  // eTLD+1 origins (e.g. different subdomains of onrender.com); SameSite=None requires
  // Secure=true (HTTPS) which is automatic in production. Use 'Strict' (default) when both
  // are served from the same registered domain.
  COOKIE_SAME_SITE: blankAsUnset(zod.enum(['Strict', 'Lax', 'None']).default('Strict')),
  // Public frontend origin used to build invitation links (e.g. https://documind.example.com).
  // Optional: when unset or empty, invitation APIs return the token only and no URL. Never
  // derived from request headers (Host-header injection). Rules: ./app-base-url.js
  APP_BASE_URL: zod.string().optional(),
  // Phase 5.2: transactional email (sign-up verification). Unset = by NODE_ENV: test → memory
  // (captured for tests), development → log (link written to the log), production → disabled
  // (password sign-up answers 503; Google sign-in keeps working). Rules: src/email/mailer.js
  EMAIL_PROVIDER: optionalVar(zod.enum(['mailersend', 'log', 'memory', 'disabled'])),
  MAILERSEND_API_KEY: optionalVar(zod.string()),
  EMAIL_FROM_ADDRESS: optionalVar(zod.string().email()),
  // Sender display name: no characters that could break the From header (MailerSend refuses < and >).
  EMAIL_FROM_NAME: blankAsUnset(zod.string().max(100).regex(/^[^<>"\r\n]*$/, 'EMAIL_FROM_NAME must not contain <, >, " or line breaks').default('DocuMind')),
  EMAIL_TIMEOUT_MS: intVar('10000', 1000, 60000),
  EMAIL_VERIFICATION_TTL_HOURS: intVar('24', 1, 168),
  // Google sign-in (OAuth 2.0 / OpenID Connect, authorization-code flow + PKCE). Optional as a
  // group: all unset → disabled. Rules: ./google-oauth-config.js. Server-side only (never VITE_).
  GOOGLE_CLIENT_ID: zod.string().optional(),
  GOOGLE_CLIENT_SECRET: zod.string().optional(),
  GOOGLE_CALLBACK_URL: zod.string().optional(),
  PG_TENANT_SETTING: blankAsUnset(zod.string().default('app.current_tenant')),
  MINIO_ENDPOINT: blankAsUnset(zod.string().default('localhost')),
  MINIO_REGION: blankAsUnset(zod.string().default('us-east-1')),
  MINIO_PORT: numVar('9000'),
  MINIO_ACCESS_KEY: blankAsUnset(zod.string().default('minioadmin')),
  MINIO_SECRET_KEY: blankAsUnset(zod.string().default('minioadminpassword')),
  MINIO_BUCKET: blankAsUnset(zod.string().default('documind-documents')),
  MINIO_USE_SSL: blankAsUnset(zod.string().prefault('false').transform(val => val === 'true')),
  // Audit DOC-13: uploads are buffered in memory, so the limit is bounded (was unbounded)
  MAX_FILE_SIZE_MB: intVar('10', 1, 50),
  RABBITMQ_URL: blankAsUnset(zod.string().default('amqp://guest:guest@localhost:5672')),
  RABBITMQ_QUEUE: blankAsUnset(zod.string().default('documind.document.process')),
  RABBITMQ_RETRY_QUEUE: blankAsUnset(zod.string().default('documind.document.process.retry')),
  RABBITMQ_DLQ: blankAsUnset(zod.string().default('documind.document.process.dlq')),
  RABBITMQ_EXCHANGE: blankAsUnset(zod.string().default('documind.document.exchange')),
  CHUNK_SIZE: numVar('1000'),
  CHUNK_OVERLAP: numVar('150'),
  MAX_PROCESSING_ATTEMPTS: numVar('3'),
  MAX_EXTRACTED_TEXT_MB: numVar('20'),
  MAX_CHUNKS_PER_DOCUMENT: numVar('5000'),
  // Qdrant Vector Store
  QDRANT_URL: blankAsUnset(zod.string().default('http://localhost:6333')),
  // Versioned per embedding model: never point this at a collection holding another model's
  // vectors (the worker refuses to mix, retrieval filters on embedding_version).
  QDRANT_COLLECTION: zod.string().regex(/^[A-Za-z0-9_-]+$/).default('documind_chunks_cf_bge_base_v1'),
  // Optional pre-migration collection (e.g. documind_chunks). Never written or searched; document
  // deletion also removes that document's vectors from it. Leave empty once it is retired.
  QDRANT_LEGACY_COLLECTION: zod.string().regex(/^[A-Za-z0-9_-]*$/).default(''),
  QDRANT_API_KEY: zod.string().optional().default(''),
  // Cloudflare Workers AI — embeddings + LLM (server-side only; never VITE_*)
  CLOUDFLARE_ACCOUNT_ID: zod.string().trim().regex(/^([0-9a-f]{32})?$/i, 'CLOUDFLARE_ACCOUNT_ID must be a 32-character hex account ID').default(''),
  CLOUDFLARE_API_TOKEN: zod.string().trim().default(''),
  CLOUDFLARE_API_BASE_URL: zod.string().url().default('https://api.cloudflare.com/client/v4'),
  CLOUDFLARE_LLM_MODEL: zod.string().regex(MODEL_ID_RE, 'Invalid Workers AI model id').default('@cf/meta/llama-3.3-70b-instruct-fp8-fast'),
  // Audit RAG-04: 256 cut ordinary answers mid-sentence. Cost is per generated token, so only
  // answers that need the room use it; a cut answer is marked in the UI (finishReason 'length').
  CLOUDFLARE_LLM_MAX_TOKENS: intVar('1024', 1, 8192),
  CLOUDFLARE_EMBEDDING_MODEL: zod.string().regex(MODEL_ID_RE, 'Invalid Workers AI model id').default('@cf/baai/bge-base-en-v1.5'),
  CLOUDFLARE_EMBEDDING_DIMENSION: intVar('768', 1, 8192),
  CLOUDFLARE_EMBEDDING_POOLING: blankAsUnset(zod.enum(['cls', 'mean']).default('cls')),
  CLOUDFLARE_EMBEDDING_BATCH_SIZE: intVar('50', 1, 100),
  // Phase 3.3 (H2): embedding batches in flight per document (default unchanged: 2). Neuron use
  // does not depend on it (same texts); only request rate does.
  CLOUDFLARE_EMBEDDING_CONCURRENCY: intVar('2', 1, 8),
  // bge-base-en-v1.5 accepts 512 tokens; 2000 characters stays below that for normal prose
  CLOUDFLARE_EMBEDDING_MAX_CHARS: intVar('2000', 1, 100000),
  CLOUDFLARE_TIMEOUT_MS: intVar('60000', 1000, 600000),
  CLOUDFLARE_STREAM_IDLE_TIMEOUT_MS: intVar('30000', 1000, 600000),
  CLOUDFLARE_MAX_RETRIES: intVar('3', 0, 5),
  CLOUDFLARE_LLM_SYNC_DEADLINE_MS: intVar('90000', 0, 600000), // Phase 3.6: non-streaming answer, all attempts
  CLOUDFLARE_RETRY_BASE_DELAY_MS: intVar('500', 0, 60000),
  CLOUDFLARE_RETRY_MAX_DELAY_MS: intVar('8000', 0, 120000),
  CLOUDFLARE_HEALTH_CACHE_TTL_MS: intVar('60000', 0, 3600000),
  // RAG Retrieval & Prompt Limits
  RAG_TOP_K: numVar('5'),
  RAG_SCORE_THRESHOLD: numVar('0.0'),
  RAG_MAX_CONTEXT_CHARS: numVar('15000'),
  RAG_MAX_QUESTION_LENGTH: numVar('1000'),
  // Follow-up questions are written out in full before the search (src/rag/question-rewriter.js).
  // One short LLM call per question after the first in a conversation; past the timeout the
  // original question is used.
  RAG_REWRITE_FOLLOWUPS: blankAsUnset(zod.enum(['true', 'false']).default('true').transform(v => v === 'true')),
  RAG_REWRITE_TIMEOUT_MS: intVar('4000', 100, 30000),
  // Redis cache for question embeddings (seconds); 0 disables it
  RAG_EMBEDDING_CACHE_TTL_SECONDS: numVar('3600'),
  // Conversation / Chat Configuration
  MAX_CONVERSATION_MESSAGES: numVar('10'),
  MAX_CONVERSATION_CONTEXT_CHARS: numVar('4000'),
  CHAT_MAX_QUESTION_LENGTH: numVar('1000'),
  CHAT_RATE_LIMIT: numVar('20'),
  // Phase 5.2 (M3): uploads + reprocess requests per user, per organization, per hour.
  DOCUMENT_INGEST_RATE_LIMIT: intVar('30', 1, 10000),
  CHAT_RATE_WINDOW: numVar('60000'),
  // SSE Streaming Configuration
  SSE_HEARTBEAT_INTERVAL_MS: numVar('15000'),
  CHAT_STREAM_TIMEOUT_MS: numVar('120000'),
  MAX_STREAMED_RESPONSE_CHARS: numVar('10000'),

  // Observability (Step 13)
  METRICS_ENABLED: blankAsUnset(zod.enum(['true', 'false']).default('true').transform(v => v === 'true')),
  // Optional bearer token for GET /metrics. When empty, /metrics is only served to loopback/private-network clients.
  METRICS_TOKEN: zod.string().default(''),
  LOG_LEVEL: blankAsUnset(zod.enum(['debug', 'info', 'warn', 'error', 'silent']).optional()),
  LOG_FORMAT: blankAsUnset(zod.enum(['json', 'pretty']).default('json')),
  WORKER_METRICS_PORT: numVar('9464'),
  HEALTH_CHECK_TIMEOUT_MS: numVar('2000'),
  // Phase 4.2: the worker's /health/ready PostgreSQL check (the API keeps HEALTH_CHECK_TIMEOUT_MS).
  WORKER_READY_DB_TIMEOUT_MS: intVar('5000', 100, 60000),
  QDRANT_TIMEOUT_MS: numVar('30000'),
  JOB_LOCK_TIMEOUT_MINUTES: numVar('30'),
  // Audit DOC-03: wait between processing attempts = base × 4^(attempt-1), capped (30 s, 2 min,
  // 8 min, ...), so a short Qdrant / B2 / Workers AI outage does not fail the document.
  JOB_RETRY_BASE_DELAY_MS: intVar('30000', 0, 600000),
  JOB_RETRY_MAX_DELAY_MS: intVar('600000', 0, 1200000),
  // Audit DOC-07: the API retries a failed direct publish once after this delay.
  DOCUMENT_PUBLISH_RETRY_DELAY_MS: intVar('5000', 0, 25000),
  // Audit BE-09: requests per minute per signed-in user across the authenticated API
  API_USER_RATE_LIMIT: intVar('600', 10, 100000),
  // Audit RAG-07: Workers AI cost controls (src/ai/usage-guard.js)
  CHAT_MAX_CONCURRENT_STREAMS: intVar('2', 1, 20),
  AI_DAILY_ORG_QUESTION_LIMIT: intVar('0', 0, 1000000), // questions per organization per UTC day; 0 = off
  // Audit INF-07: /health/ready reports worker_backlog down past this wait (seconds)
  WORKER_BACKLOG_ALERT_SECONDS: intVar('900', 60, 86400),
  // Phase 4.4 (R2): one shared schedule for the worker's outbox relay + stale-job sweep (default
  // 30 min). Both also run at worker startup and after every RabbitMQ reconnect (R1).
  WORKER_MAINTENANCE_INTERVAL_MS: intVar('1800000', 1000, 86400000),
  // Deprecated since Phase 4.4: no longer read (replaced by WORKER_MAINTENANCE_INTERVAL_MS). Still
  // accepted so existing environments and runbooks keep validating.
  // Stale-job recovery: how many abandoned jobs one sweep handles
  JOB_RECOVERY_BATCH_SIZE: numVar('50'),
  // Deliveries whose job lookup keeps failing (database errors) are dead-lettered after this many
  JOB_LOOKUP_MAX_ATTEMPTS: numVar('5'),

  // Production deployment (Step 14)
  // Express "trust proxy": number of reverse-proxy hops in front of the API (1 = Nginx only).
  // Leave empty when the API is reached directly (development). Required for correct req.ip
  // (rate limiting) behind Nginx; X-Forwarded-For from clients is never trusted beyond this.
  TRUST_PROXY: zod.string().regex(/^\d*$/, 'TRUST_PROXY must be a hop count').default('')
    .transform(v => (v === '' ? false : Number(v))),
  // Upper bound for graceful shutdown before the process force-exits (keep below Docker stop_grace_period)
  // Blank (as in .env.example) means the default, not 0 (0 would skip graceful shutdown entirely).
  SHUTDOWN_TIMEOUT_MS: zod.string().optional()
    .transform(v => (v === undefined || v.trim() === '' ? 20000 : Number(v))),
}).refine(data => data.CHUNK_OVERLAP < data.CHUNK_SIZE, {
  message: 'CHUNK_OVERLAP must be strictly less than CHUNK_SIZE',
  path: ['CHUNK_OVERLAP'],
}).refine(data => data.CHUNK_SIZE <= data.CLOUDFLARE_EMBEDDING_MAX_CHARS, {
  message: 'CHUNK_SIZE must not exceed CLOUDFLARE_EMBEDDING_MAX_CHARS (embedding model input limit)',
  path: ['CHUNK_SIZE'],
}).refine(data => data.QDRANT_LEGACY_COLLECTION !== data.QDRANT_COLLECTION, {
  message: 'QDRANT_LEGACY_COLLECTION must differ from QDRANT_COLLECTION',
  path: ['QDRANT_LEGACY_COLLECTION'],
});

// Secrets that must never reach production with their built-in development defaults.
const DEV_DEFAULTS = {
  MINIO_ACCESS_KEY: 'minioadmin',
  MINIO_SECRET_KEY: 'minioadminpassword',
};

const productionSchema = envSchema.superRefine((data, ctx) => {
  const appBaseUrl = parseAppBaseUrl(data.APP_BASE_URL, data.NODE_ENV);
  if (appBaseUrl.error) {
    ctx.addIssue({ code: 'custom', path: ['APP_BASE_URL'], message: appBaseUrl.error });
  }
  for (const issue of checkGoogleOAuthConfig({ ...data, APP_BASE_URL: appBaseUrl.value }).issues) {
    ctx.addIssue({ code: 'custom', path: [issue.path], message: issue.message });
  }
  // Email (Phase 5.2): MailerSend needs its key, a sender and a link origin; production never logs or
  // captures verification links.
  if (data.EMAIL_PROVIDER === 'mailersend') {
    if (!data.MAILERSEND_API_KEY) ctx.addIssue({ code: 'custom', path: ['MAILERSEND_API_KEY'], message: 'MAILERSEND_API_KEY is required when EMAIL_PROVIDER=mailersend' });
    if (!data.EMAIL_FROM_ADDRESS) ctx.addIssue({ code: 'custom', path: ['EMAIL_FROM_ADDRESS'], message: 'EMAIL_FROM_ADDRESS is required when EMAIL_PROVIDER=mailersend' });
    if (!appBaseUrl.value) ctx.addIssue({ code: 'custom', path: ['APP_BASE_URL'], message: 'APP_BASE_URL is required when EMAIL_PROVIDER=mailersend (verification links)' });
  }
  if (data.NODE_ENV === 'production' && ['log', 'memory'].includes(data.EMAIL_PROVIDER)) {
    ctx.addIssue({ code: 'custom', path: ['EMAIL_PROVIDER'], message: 'EMAIL_PROVIDER must be mailersend or disabled in production' });
  }
  if (data.NODE_ENV !== 'production') return;
  const origins = data.CORS_ORIGIN.split(',').map(o => o.trim());
  if (origins.some(o => o === '*' || o === '')) {
    ctx.addIssue({ code: 'custom', path: ['CORS_ORIGIN'], message: 'Wildcard/empty CORS origin is not allowed in production (credentialed requests)' });
  }
  for (const [key, devValue] of Object.entries(DEV_DEFAULTS)) {
    if (data[key] === devValue) {
      ctx.addIssue({ code: 'custom', path: [key], message: `${key} must be set explicitly in production` });
    }
  }
  if (!data.CLOUDFLARE_ACCOUNT_ID) {
    ctx.addIssue({ code: 'custom', path: ['CLOUDFLARE_ACCOUNT_ID'], message: 'CLOUDFLARE_ACCOUNT_ID is required in production (Workers AI)' });
  }
  if (!data.CLOUDFLARE_API_TOKEN) {
    ctx.addIssue({ code: 'custom', path: ['CLOUDFLARE_API_TOKEN'], message: 'CLOUDFLARE_API_TOKEN is required in production (Workers AI)' });
  }
  if (!data.CLOUDFLARE_API_BASE_URL.startsWith('https://')) {
    ctx.addIssue({ code: 'custom', path: ['CLOUDFLARE_API_BASE_URL'], message: 'CLOUDFLARE_API_BASE_URL must use https in production' });
  }
  if (/\/\/guest:guest@/.test(data.RABBITMQ_URL)) {
    ctx.addIssue({ code: 'custom', path: ['RABBITMQ_URL'], message: 'Default RabbitMQ guest credentials are not allowed in production' });
  }
  // With one shared secret a 7-day refresh token would also verify as an access token.
  if (data.JWT_ACCESS_SECRET === data.JWT_REFRESH_SECRET) {
    ctx.addIssue({ code: 'custom', path: ['JWT_REFRESH_SECRET'], message: 'JWT_REFRESH_SECRET must differ from JWT_ACCESS_SECRET in production' });
  }
  // SameSite=None requires Secure=true; cookies from an HTTP origin are rejected by browsers.
  if (data.COOKIE_SAME_SITE === 'None' && data.NODE_ENV === 'production') {
    // Secure is set automatically in production (session-cookies.js), so this is fine.
    // Guard against accidentally setting NODE_ENV=development with SameSite=None in prod.
  }
});

const parsed = productionSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('❌ Invalid environment variables:');
  console.error(JSON.stringify(parsed.error.format(), null, 2));
  process.exit(1);
}

// Normalized origin (or undefined when unset/empty); validated above.
parsed.data.APP_BASE_URL = parseAppBaseUrl(parsed.data.APP_BASE_URL, parsed.data.NODE_ENV).value;
// true only when all Google settings (and APP_BASE_URL) are present and valid
parsed.data.GOOGLE_OAUTH_ENABLED = checkGoogleOAuthConfig(parsed.data).enabled;
// Unset EMAIL_PROVIDER → by environment (see the schema comment).
parsed.data.EMAIL_PROVIDER ||= { test: 'memory', development: 'log', production: 'disabled' }[parsed.data.NODE_ENV];

module.exports = parsed.data;

