const express = require('express');
const crypto = require('crypto');
const zod = require('zod');
const authService = require('../auth/auth.service');
const emailVerification = require('./email-verification');
const securityEvents = require('./security-events');
const refreshTokens = require('./refresh-tokens');
const logger = require('../observability/logger');
const AppError = require('../utils/AppError');
const authMiddleware = require('../middleware/auth');
const orgRepo = require('../repositories/org.repository');
const userRepo = require('../repositories/user.repository');
const rateLimiter = require('../middleware/rate-limiter');
const { apiUserRateLimiter } = require('../middleware/user-rate-limit');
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

const passwordSchema = zod.string()
  .min(8, 'Password must be at least 8 characters long')
  .max(128, 'Password must be at most 128 characters long');

// No password at sign-up (audit SEC-02): it is chosen on the verification link, so only the
// mailbox holder can set it. A `password` field sent by an older client is ignored.
const registerSchema = zod.object({
  email: zod.string().trim().toLowerCase().max(254, 'Email address is too long')
    .email('Please provide a valid email address'),
  fullName: zod.string().trim().max(200, 'Full name is too long').optional(),
});

const loginSchema = zod.object({
  email: zod.string().trim().toLowerCase().email('Please provide a valid email address'),
  password: zod.string().min(1, 'Password is required').max(128, 'Invalid credentials'),
});

// Phase 5.2 (H1/L1): sign-up only records a pending registration and emails a link
// (email-verification.js). The answer is the same whether or not the address has an account.
router.post('/register', registerRateLimiter, async (req, res, next) => {
  try {
    const parseResult = registerSchema.safeParse(req.body);
    if (!parseResult.success) {
      return next(AppError.fromZod(parseResult.error));
    }

    await emailVerification.startRegistration(parseResult.data);
    res.status(202).json({
      status: 'success',
      data: {
        verificationRequired: true,
        message: 'Check your email for a link to confirm your address and finish creating your account.',
      },
    });
  } catch (err) {
    next(AppError.from(err));
  }
});

const verifyEmailRateLimiter = rateLimiter({
  windowMs: AUTH_WINDOW_MS,
  max: 30,
  memoryFallback: true,
  keyGenerator: (req) => `ratelimit:auth:verify-email:${req.ip}`,
});

const verifyEmailSchema = zod.object({ token: zod.string().min(1).max(100), password: passwordSchema });

// Uses a verification link and sets the password chosen on that page. No session is started:
// the user then signs in with that password.
router.post('/verify-email', verifyEmailRateLimiter, async (req, res, next) => {
  try {
    const parseResult = verifyEmailSchema.safeParse(req.body);
    if (!parseResult.success) {
      const tokenProblem = parseResult.error.issues.some(i => i.path[0] === 'token');
      return next(tokenProblem
        ? new AppError('This verification link is invalid or has expired.', 400)
        : AppError.fromZod(parseResult.error));
    }
    const { created, userId } = await emailVerification.verifyEmail(parseResult.data.token, parseResult.data.password);
    if (created) await securityEvents.record(userId, 'ACCOUNT_CREATED', { req });
    res.status(200).json({ status: 'success', data: { verified: true, created } });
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
    const { user, tokens } = await authService.login(email, password, { req });
    setSessionCookies(res, tokens); // same session as Google sign-in (session-cookies.js)
    await securityEvents.record(user.id, 'LOGIN_SUCCEEDED', { req });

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
      if (err.reason === 'reused') {
        logger.warn('Refresh token reuse detected; token family revoked', { operation: 'auth_refresh' });
        await securityEvents.record(err.userId, 'REFRESH_TOKEN_REUSE', { req });
      }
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
    const revoked = await refreshTokens.revokeFamily(presented).catch((err) => {
      logger.warn('Logout could not revoke the refresh token', { operation: 'auth_logout', error: err });
      return false;
    });
    if (revoked) await securityEvents.record(refreshTokens.userIdOf(presented), 'LOGOUT', { req });
  }
  const isProduction = env.NODE_ENV === 'production';
  const sameSite = env.COOKIE_SAME_SITE || 'Strict';
  const secure = isProduction || sameSite === 'None';
  const cookieOpts = { httpOnly: true, secure, sameSite };
  res.clearCookie('accessToken', cookieOpts);
  res.clearCookie('refreshToken', cookieOpts);
  res.status(200).json({ status: 'success', message: 'Logged out successfully' });
});

// Phase 5.6: the signed-in user's own recent authentication events (account page).
router.get('/security-events', authMiddleware, apiUserRateLimiter, async (req, res, next) => {
  try {
    const events = await securityEvents.listForUser(req.user.id, req.query.limit);
    res.status(200).json({ status: 'success', data: { events } });
  } catch (err) {
    next(AppError.from(err));
  }
});

router.get('/me', authMiddleware, apiUserRateLimiter, async (req, res, next) => {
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

