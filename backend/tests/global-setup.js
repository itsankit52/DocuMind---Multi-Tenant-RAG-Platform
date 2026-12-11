/**
 * Jest globalSetup:
 *   1. guard-test-db: refuses to run unless DATABASE_URL / REDIS_URL point at test resources.
 *   2. Cloudflare Workers AI: by default starts the in-process fake API (tests/helpers/
 *      fake-cloudflare.js) and points CLOUDFLARE_* at it, so the suite never spends real quota
 *      and never needs credentials. With CLOUDFLARE_LIVE_TESTS=1 the real API is used instead and
 *      CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN must be set explicitly.
 * Variables set here are inherited by every test environment.
 */
const guard = require('./guard-test-db');

const COUNTER_PATTERNS = ['ratelimit:*', 'ai-budget:*', 'signup-notice:*'];

/**
 * Audit CI-04: counters left by an earlier (possibly aborted) run must not leak into this one.
 * Runs only after the guard accepted REDIS_URL as a dedicated, non-zero test database.
 */
async function clearTestCounters() {
  const client = require('redis').createClient({ url: process.env.REDIS_URL, socket: { connectTimeout: 3000, reconnectStrategy: false } });
  client.on('error', () => {});
  try {
    await client.connect();
    for (const pattern of COUNTER_PATTERNS) {
      const keys = await client.keys(pattern);
      if (keys.length) await client.del(keys);
    }
  } catch (err) {
    console.warn(`[global-setup] could not clear test counters: ${err.message}`);
  } finally {
    if (client.isOpen) await client.quit().catch(() => {});
  }
}

module.exports = async (globalConfig, projectConfig) => {
  await guard(globalConfig, projectConfig);
  await clearTestCounters();

  if (process.env.CLOUDFLARE_LIVE_TESTS === '1') {
    if (!process.env.CLOUDFLARE_ACCOUNT_ID || !process.env.CLOUDFLARE_API_TOKEN) {
      throw new Error('CLOUDFLARE_LIVE_TESTS=1 requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.');
    }
    delete process.env.CLOUDFLARE_API_BASE_URL; // always the real endpoint in live mode
    return;
  }

  const { startFakeCloudflare, FAKE_ACCOUNT_ID, FAKE_API_TOKEN } = require('./helpers/fake-cloudflare');
  const fake = await startFakeCloudflare();
  globalThis.__DOCUMIND_FAKE_CLOUDFLARE__ = fake;
  process.env.CLOUDFLARE_API_BASE_URL = fake.url;
  process.env.CLOUDFLARE_ACCOUNT_ID = FAKE_ACCOUNT_ID;
  process.env.CLOUDFLARE_API_TOKEN = FAKE_API_TOKEN;
  // Keep provider retries fast against the fake (behaviour is unchanged, only the delays)
  if (process.env.CLOUDFLARE_RETRY_BASE_DELAY_MS === undefined) process.env.CLOUDFLARE_RETRY_BASE_DELAY_MS = '5';
  if (process.env.CLOUDFLARE_RETRY_MAX_DELAY_MS === undefined) process.env.CLOUDFLARE_RETRY_MAX_DELAY_MS = '50';
};
