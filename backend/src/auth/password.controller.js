/**
 * Password reset and change routes (audit SEC-04), mounted at /api/auth:
 *
 *   POST /api/auth/password-reset/request   { email }            → 202, same answer for any address
 *   POST /api/auth/password-reset/confirm   { token, password }  → 200; every session ends
 *   POST /api/auth/password/change          { currentPassword, newPassword } (signed in)
 *                                            → 200; other sessions end, this browser gets a new one
 */

const crypto = require('crypto');
const express = require('express');
const zod = require('zod');
const AppError = require('../utils/AppError');
const authMiddleware = require('../middleware/auth');
const rateLimiter = require('../middleware/rate-limiter');
const { passwordRecheckLimiter } = require('../middleware/user-rate-limit'); // audit SEC-12
const authService = require('./auth.service');
const securityEvents = require('./security-events');
const passwordReset = require('./password-reset');
const { setSessionCookies } = require('./session-cookies');

const router = express.Router();
const WINDOW_MS = 15 * 60 * 1000;

const emailKey = (raw) => (typeof raw === 'string' && raw.trim()
  ? crypto.createHash('sha256').update(raw.trim().toLowerCase()).digest('hex')
  : null);

const requestIpLimiter = rateLimiter({
  windowMs: WINDOW_MS, max: 10, memoryFallback: true,
  keyGenerator: (req) => `ratelimit:auth:password-reset:${req.ip}`,
});
// Per address as well, so one mailbox cannot be flooded from many IP addresses.
const requestAccountLimiter = rateLimiter({
  windowMs: WINDOW_MS, max: 5, memoryFallback: true,
  keyGenerator: (req) => `ratelimit:auth:password-reset-account:${emailKey(req.body && req.body.email) || `none:${req.ip}`}`,
});
const confirmLimiter = rateLimiter({
  windowMs: WINDOW_MS, max: 30, memoryFallback: true,
  keyGenerator: (req) => `ratelimit:auth:password-reset-confirm:${req.ip}`,
});
const changeLimiter = rateLimiter({
  windowMs: WINDOW_MS, max: 10, memoryFallback: true,
  keyGenerator: (req) => `ratelimit:auth:password-change:${req.ip}`,
});

const passwordSchema = zod.string()
  .min(8, 'Password must be at least 8 characters long')
  .max(128, 'Password must be at most 128 characters long');

const requestSchema = zod.object({
  email: zod.string().trim().toLowerCase().max(254, 'Email address is too long')
    .email('Please provide a valid email address'),
});
const confirmSchema = zod.object({ token: zod.string().min(1).max(100), password: passwordSchema });
const changeSchema = zod.object({
  currentPassword: zod.string().min(1, 'Enter your current password').max(128, 'Incorrect password.'),
  newPassword: passwordSchema,
});

router.post('/password-reset/request', requestIpLimiter, requestAccountLimiter, async (req, res, next) => {
  try {
    const parsed = requestSchema.safeParse(req.body);
    if (!parsed.success) return next(AppError.fromZod(parsed.error));
    await passwordReset.requestReset(parsed.data.email);
    res.status(202).json({
      status: 'success',
      data: { message: 'If an account exists for this address, we sent it a link to choose a new password.' },
    });
  } catch (err) {
    next(AppError.from(err));
  }
});

router.post('/password-reset/confirm', confirmLimiter, async (req, res, next) => {
  try {
    const parsed = confirmSchema.safeParse(req.body);
    if (!parsed.success) {
      const tokenProblem = parsed.error.issues.some(i => i.path[0] === 'token');
      return next(tokenProblem
        ? new AppError('This password reset link is invalid or has expired.', 400)
        : AppError.fromZod(parsed.error));
    }
    const { userId } = await passwordReset.resetPassword(parsed.data.token, parsed.data.password);
    await securityEvents.record(userId, 'PASSWORD_RESET', { req });
    res.status(200).json({ status: 'success', data: { reset: true } });
  } catch (err) {
    next(AppError.from(err));
  }
});

router.post('/password/change', changeLimiter, authMiddleware, passwordRecheckLimiter, async (req, res, next) => {
  try {
    const parsed = changeSchema.safeParse(req.body);
    if (!parsed.success) return next(AppError.fromZod(parsed.error));
    await passwordReset.changePassword(req.user.id, parsed.data.currentPassword, parsed.data.newPassword, {
      verifyCurrentPassword: (id, pw) => authService.verifyCurrentPassword(id, pw),
    });
    // Every session was revoked; keep this browser signed in with a fresh one.
    setSessionCookies(res, await authService.generateTokens(req.user));
    await securityEvents.record(req.user.id, 'PASSWORD_CHANGED', { req });
    res.status(200).json({ status: 'success', data: { changed: true } });
  } catch (err) {
    next(AppError.from(err));
  }
});

module.exports = router;
