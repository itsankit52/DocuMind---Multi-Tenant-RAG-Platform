/**
 * Audit RAG-07: cost controls for Workers AI (a daily neuron allowance shared by every
 * organization).
 *
 *  - Concurrent streams: at most CHAT_MAX_CONCURRENT_STREAMS open chat streams per user in this
 *    process (429 TOO_MANY_STREAMS before the stream starts).
 *  - Daily budget: at most AI_DAILY_ORG_QUESTION_LIMIT questions per organization per UTC day
 *    (429 AI_DAILY_LIMIT). 0 = off. Counted in Redis; if Redis is unreachable the question is
 *    allowed (the per-user chat and RAG rate limits still apply).
 *  - Provider quota: a Workers AI "daily allocation exhausted" error gets its own message and
 *    code (AI_QUOTA_EXHAUSTED) instead of a generic search/generation failure.
 */
const env = require('../config/env');
const AppError = require('../utils/AppError');
const logger = require('../observability/logger');
const { getRedisClient, withTimeout } = require('../middleware/rate-limiter');

const REDIS_TIMEOUT_MS = 1000;
const QUOTA_MESSAGE = 'The AI service has reached its daily limit. Please try again after 00:00 UTC.';
const DAILY_LIMIT_MESSAGE = "Your organization has used today's AI question allowance. It resets at 00:00 UTC.";
const STREAMS_MESSAGE = 'You already have the maximum number of answers in progress. Wait for one to finish.';

const openStreams = new Map(); // userId -> open streams in this process

/** Reserve a stream slot for the user; returns release() (idempotent). Throws 429 when full. */
function acquireStream(userId) {
  const n = openStreams.get(userId) || 0;
  if (n >= env.CHAT_MAX_CONCURRENT_STREAMS) throw new AppError(STREAMS_MESSAGE, 429, 'TOO_MANY_STREAMS');
  openStreams.set(userId, n + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (openStreams.get(userId) || 1) - 1;
    if (left <= 0) openStreams.delete(userId); else openStreams.set(userId, left);
  };
}

const budgetKey = (organizationId, now = new Date()) => `ai-budget:${organizationId}:${now.toISOString().slice(0, 10)}`;

async function redis() {
  const client = getRedisClient();
  if (!client.isOpen) await withTimeout(client.connect(), REDIS_TIMEOUT_MS, 'connect');
  return client;
}

/**
 * Count one question against the organization's daily budget. Returns refund() for a request
 * that turns out not to spend AI work (an idempotent replay). Throws 429 when over the limit.
 */
async function consumeDailyQuestion(organizationId) {
  const limit = env.AI_DAILY_ORG_QUESTION_LIMIT;
  const none = async () => {};
  if (!limit) return none;
  const key = budgetKey(organizationId);
  let client;
  let used;
  try {
    client = await redis();
    [, used] = await withTimeout(
      client.multi().set(key, '0', { EX: 2 * 24 * 60 * 60, NX: true }).incr(key).exec(),
      REDIS_TIMEOUT_MS, 'ai-budget',
    );
  } catch (err) {
    logger.warn('AI budget counter unavailable; question allowed', { event: 'ai_budget_unavailable', errorType: err && err.name });
    return none;
  }
  const refund = async () => { await withTimeout(client.decr(key), REDIS_TIMEOUT_MS, 'ai-budget').catch(() => {}); };
  if (used > limit) {
    await refund(); // a refused question does not use the allowance
    logger.warn('AI daily question limit reached', { event: 'ai_daily_limit', organizationId, limit });
    throw new AppError(DAILY_LIMIT_MESSAGE, 429, 'AI_DAILY_LIMIT');
  }
  return refund;
}

/** True for a Workers AI daily-allocation error (src/ai/cloudflare-client.js kind 'quota'). */
const isQuotaError = (err) => Boolean(err && (err.kind === 'quota' || err.errorCode === 'AI_QUOTA_EXHAUSTED'));

const quotaError = () => new AppError(QUOTA_MESSAGE, 503, 'AI_QUOTA_EXHAUSTED');

module.exports = {
  acquireStream, consumeDailyQuestion, isQuotaError, quotaError, budgetKey,
  QUOTA_MESSAGE, DAILY_LIMIT_MESSAGE, STREAMS_MESSAGE,
  _openStreams: openStreams, // tests only
};
