/**
 * Audit BE-09: a general per-user limit on every authenticated API route (documents,
 * conversations, organizations, invitations, RAG, /auth/me, /auth/security-events), on top of
 * the stricter per-action limiters. Generous by design: it only stops runaway clients and
 * scripted abuse of an account. Must run after authMiddleware (keyed by req.user.id). Keeps
 * counting in memory while Redis is unreachable.
 */
const env = require('../config/env');
const rateLimiter = require('./rate-limiter');

const apiUserRateLimiter = rateLimiter({
  windowMs: 60 * 1000,
  max: env.API_USER_RATE_LIMIT,
  memoryFallback: true,
  keyGenerator: (req) => `ratelimit:api-user:${req.user.id}`,
});

/**
 * Audit SEC-12: password re-checks by a signed-in user (link Google, change password) are also
 * limited per account, shared by both routes. Their per-IP limits alone let a stolen session
 * guess the password from many addresses. Must run after authMiddleware.
 */
const passwordRecheckLimiter = rateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  memoryFallback: true,
  keyGenerator: (req) => `ratelimit:auth:password-recheck:${req.user.id}`,
});

module.exports = { apiUserRateLimiter, passwordRecheckLimiter };
