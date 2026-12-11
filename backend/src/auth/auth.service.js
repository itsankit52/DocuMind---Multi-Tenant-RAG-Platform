const jwt = require('jsonwebtoken');
const argon2 = require('argon2');
const userRepo = require('../repositories/user.repository');
const env = require('../config/env');
const AppError = require('../utils/AppError');
const refreshTokens = require('./refresh-tokens');
const securityEvents = require('./security-events');

// Verified against when the email is unknown so login timing does not reveal which accounts exist.
let dummyHashPromise = null;
const dummyHash = () => (dummyHashPromise ||= argon2.hash('documind-timing-equalizer'));

class AuthService {
  async hashPassword(password) {
    return await argon2.hash(password);
  }

  async verifyPassword(hash, password) {
    return await argon2.verify(hash, password);
  }

  signAccessToken(userId) {
    return jwt.sign({ userId, typ: 'access' }, env.JWT_ACCESS_SECRET, {
      algorithm: 'HS256',
      expiresIn: env.JWT_ACCESS_EXPIRATION,
    });
  }

  /** New session: an access token and a recorded refresh token (new family). */
  async generateTokens(user) {
    const { token: refreshToken } = await refreshTokens.issue(user.id);
    return { accessToken: this.signAccessToken(user.id), refreshToken };
  }

  // Password sign-up: ./email-verification.js (Phase 5.2). Accounts are created only from a
  // verified email link, so this service no longer creates users.

  /** `req` (optional) gives the security event its client hints (Phase 5.6). */
  async login(email, password, { req } = {}) {
    const user = await userRepo.findByEmail(email);
    if (!user) {
      await this.verifyPassword(await dummyHash(), password).catch(() => false);
      throw new AppError('Invalid credentials', 401);
    }

    // Google-only accounts have no password (migration 009): same answer and timing as a wrong password
    const isValid = user.password_hash
      ? await this.verifyPassword(user.password_hash, password)
      : await this.verifyPassword(await dummyHash(), password).then(() => false, () => false);
    if (!isValid || user.status !== 'active') {
      // Recorded only for an existing account; the response stays identical to an unknown email.
      // Audit SEC-10: not awaited, so the extra write does not make this answer slower than the
      // unknown-email one (record() never rejects: it logs its own failures).
      if (!isValid) void securityEvents.record(user.id, 'LOGIN_FAILED', { req });
      throw new AppError('Invalid credentials', 401);
    }

    return {
      user: { id: user.id, email: user.email, fullName: user.full_name },
      tokens: await this.generateTokens(user),
    };
  }
}

/**
 * Re-check the signed-in user's password before a sensitive change (linking Google).
 * Accounts without a password cannot use this (they already sign in with Google).
 */
AuthService.prototype.verifyCurrentPassword = async function verifyCurrentPassword(userId, password) {
  const hash = await userRepo.findPasswordHash(userId);
  const ok = hash
    ? await this.verifyPassword(hash, password).catch(() => false)
    : await this.verifyPassword(await dummyHash(), password).then(() => false, () => false);
  // Audit FE-08: the code tells the client this 401 is about the password, not the session.
  if (!ok) throw new AppError('Incorrect password.', 401, 'INCORRECT_PASSWORD');
};

module.exports = new AuthService();
