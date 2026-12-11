/**
 * Phase 5.2 sign-up for tests: POST /api/auth/register (202, nothing created), then use the
 * verification link captured by the memory email provider (EMAIL_PROVIDER defaults to 'memory'
 * under NODE_ENV=test), which creates the account.
 */
const supertest = require('supertest');
const mailer = require('../../src/email/mailer');

/** Raw token from the newest verification email sent to `email` (normalized), or null. */
function latestVerificationToken(email) {
  const to = String(email).trim().toLowerCase();
  for (let i = mailer.outbox.length - 1; i >= 0; i -= 1) {
    const m = mailer.outbox[i];
    if (m.to !== to) continue;
    const match = /\/verify-email#token=([A-Za-z0-9_-]+)/.exec(m.text);
    if (match) return match[1];
  }
  return null;
}

/** Register, then use the emailed link to choose `password`; resolves to the verify-email response. */
async function registerAndVerify(app, { email, password, fullName }) {
  const reg = await supertest(app).post('/api/auth/register').send({ email, fullName });
  if (reg.status !== 202) throw new Error(`register answered ${reg.status}`);
  const token = latestVerificationToken(email);
  if (!token) throw new Error('no verification email captured');
  return supertest(app).post('/api/auth/verify-email').send({ token, password });
}

module.exports = { latestVerificationToken, registerAndVerify };
