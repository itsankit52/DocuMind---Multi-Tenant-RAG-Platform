const express = require('express');
const crypto = require('crypto');
const zod = require('zod');
const authService = require('../auth/auth.service');
const refreshTokens = require('./refresh-tokens');
const logger = require('../observability/logger');
const AppError = require('../utils/AppError');
const authMiddleware = require('../middleware/auth');
const orgRepo = require('../repositories/org.repository');
const userRepo = require('../repositories/user.repository');
const rateLimiter = require('../middleware/rate-limiter');
const env = require('../config/env');
const oauthRepo = require('../repositories/oauth.repository');
const { setSessionCookies } = require('./session-cookies');

const router = express.Router();

// Fixed key per route (never derived from the request path, which Express matches
// case-insensitively and with an optional trailing slash). Memory fallback keeps the limits
// in force, per process, while Redis is unreachable.
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const loginRateLimiter = rateLimiter({
  windowMs: AUTH_WINDOW_MS,
  max: 20,
  memoryFallback: true,
  keyGenerator: (req) => `ratelimit:auth:login:${req.ip}`,
});

// Second limit per target account, so guessing one password from many IP addresses is bounded
// too. Keyed by a hash of the normalized email (no address in Redis keys or logs).
const emailKey = (raw) => (typeof raw === 'string' && raw.trim()
  ? crypto.createHash('sha256').update(raw.trim().toLowerCase()).digest('hex')
  : null);
const loginAccountRateLimiter = rateLimiter({
  windowMs: AUTH_WINDOW_MS,
  max: 30,
  memoryFallback: true,
  keyGenerator: (req) => `ratelimit:auth:login-account:${emailKey(req.body && req.body.email) || `none:${req.ip}`}`,
});

const registerRateLimiter = rateLimiter({
  windowMs: AUTH_WINDOW_MS,
  max: 20,
  memoryFallback: true,
  keyGenerator: (req) => `ratelimit:auth:register:${req.ip}`,
});

const refreshRateLimiter = rateLimiter({
  windowMs: AUTH_WINDOW_MS,
  max: 120,
  memoryFallback: true,
  keyGenerator: (req) => `ratelimit:auth:refresh:${req.ip}`,
});

const registerSchema = zod.object({
  email: zod.string().trim().toLowerCase().email('Please provide a valid email address'),
  password: zod.string()
    .min(8, 'Password must be at least 8 characters long')
    .max(128, 'Password must be at most 128 characters long'),
  fullName: zod.string().trim().max(200, 'Full name is too long').optional(),
});

const loginSchema = zod.object({
  email: zod.string().trim().toLowerCase().email('Please provide a valid email address'),
  password: zod.string().min(1, 'Password is required').max(128, 'Invalid credentials'),
});

router.post('/register', registerRateLimiter, async (req, res, next) => {
  try {
    const parseResult = registerSchema.safeParse(req.body);
    if (!parseResult.success) {
      return next(AppError.fromZod(parseResult.error));
    }

    const user = await authService.register(parseResult.data);
    res.status(201).json({
      status: 'success',
      data: {
        user: {
          id: user.id,
          email: user.email,
          fullName: user.full_name,
          status: user.status,
          createdAt: user.created_at,
        },
      },
    });
  } catch (err) {
    next(AppError.from(err));
  }
});

router.post('/login', loginRateLimiter, loginAccountRateLimiter, async (req, res, next) => {
  try {
    const parseResult = loginSchema.safeParse(req.body);
    if (!parseResult.success) {
      return next(AppError.fromZod(parseResult.error));
    }

    const { email, password } = parseResult.data;
    const { user, tokens } = await authService.login(email, password);
    setSessionCookies(res, tokens); // same session as Google sign-in (session-cookies.js)

    res.status(200).json({
      status: 'success',
      data: {
        user: {
          id: user.id,
          email: user.email,
          fullName: user.fullName,
        },
        accessToken: tokens.accessToken,
      },
    });
  } catch (err) {
    next(AppError.from(err, 'Login failed.', 500));
  }
});

router.post('/refresh', refreshRateLimiter, async (req, res, next) => {
  try {
    const refreshToken = (req.cookies && req.cookies.refreshToken) || (req.body && req.body.refreshToken);

    if (!refreshToken) {
      return next(new AppError('Refresh token is required.', 400));
    }

    if (typeof refreshToken !== 'string' || refreshToken.length > 4096) {
      return next(new AppError('Invalid or expired refresh token.', 401));
    }

    // Consumes the presented token (single use) and issues its successor (refresh-tokens.js).
    const rotated = await refreshTokens.rotate(refreshToken);
    const user = await userRepo.findById(rotated.userId);

    if (!user || user.status !== 'active') {
      await refreshTokens.revokeAllForUser(rotated.userId);
      return next(new AppError('Invalid refresh token or user is no longer active.', 401));
    }

    const tokens = { accessToken: authService.signAccessToken(user.id), refreshToken: rotated.token };

    setSessionCookies(res, tokens);

    res.status(200).json({
      status: 'success',
      data: {
        accessToken: tokens.accessToken,
      },
    });
  } catch (err) {
    if (err instanceof refreshTokens.RefreshTokenError) {
      if (err.reason === 'reused') logger.warn('Refresh token reuse detected; token family revoked', { operation: 'auth_refresh' });
      return next(new AppError('Invalid or expired refresh token.', 401));
    }
    // Database or other server failure: not the client's fault, and the session stays valid.
    logger.error('Token refresh failed', { operation: 'auth_refresh', error: err });
    next(new AppError('Could not refresh the session. Please try again.', 503));
  }
});

router.post('/logout', refreshRateLimiter, async (req, res) => {
  // Revoke the server-side session (the refresh-token family) as well as the cookies. Failure to
  // revoke never blocks logout.
  const presented = (req.cookies && req.cookies.refreshToken) || (req.body && req.body.refreshToken);
  if (typeof presented === 'string' && presented.length <= 4096) {
    await refreshTokens.revokeFamily(presented).catch((err) => {
      logger.warn('Logout could not revoke the refresh token', { operation: 'auth_logout', error: err });
    });
  }
  const isProduction = env.NODE_ENV === 'production';
  const sameSite = env.COOKIE_SAME_SITE || 'Strict';
  const secure = isProduction || sameSite === 'None';
  const cookieOpts = { httpOnly: true, secure, sameSite };
  res.clearCookie('accessToken', cookieOpts);
  res.clearCookie('refreshToken', cookieOpts);
  res.status(200).json({ status: 'success', message: 'Logged out successfully' });
});

router.get('/me', authMiddleware, async (req, res, next) => {
  try {
    const orgs = await orgRepo.findMembershipsByUser(req.user.id);
    const authMethods = await oauthRepo.getAuthMethods(req.user.id);
    res.status(200).json({
      status: 'success',
      data: {
        user: {
          id: req.user.id,
          email: req.user.email,
          fullName: req.user.full_name,
          status: req.user.status,
          authMethods, // { password: boolean, google: boolean } — account page only
        },
        organizations: orgs,
        googleSignInEnabled: env.GOOGLE_OAUTH_ENABLED,
      },
    });
  } catch (err) {
    next(AppError.from(err));
  }
});

module.exports = router;

