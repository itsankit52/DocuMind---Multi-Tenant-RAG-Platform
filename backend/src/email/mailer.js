/**
 * Transactional email (Phase 5.2). One function: send({ to, subject, text, html }).
 *
 * EMAIL_PROVIDER (src/config/env.js):
 *   brevo    — Brevo HTTPS API (free tier). Needs BREVO_API_KEY and EMAIL_FROM_ADDRESS.
 *   log      — development only: the message (including links) is written to the log.
 *   memory   — tests: messages are kept in `outbox` for assertions; nothing leaves the process.
 *   disabled — nothing can be sent; callers must handle EmailUnavailableError.
 *
 * Never logs recipient addresses or message bodies outside the development `log` provider, and
 * never logs the API key or the provider's raw response.
 */

const env = require('../config/env');
const logger = require('../observability/logger');

const BREVO_URL = 'https://api.brevo.com/v3/smtp/email';

class EmailUnavailableError extends Error {
  constructor(reason) {
    super('Email delivery is unavailable.');
    this.name = 'EmailUnavailableError';
    this.reason = reason; // 'disabled' | 'provider_error' | 'timeout' (logged, never sent to clients)
  }
}

const outbox = []; // memory provider only

async function sendBrevo({ to, subject, text, html }) {
  let res;
  try {
    res = await fetch(BREVO_URL, {
      method: 'POST',
      headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: env.EMAIL_FROM_NAME, email: env.EMAIL_FROM_ADDRESS },
        to: [{ email: to }],
        subject,
        textContent: text,
        htmlContent: html,
      }),
      signal: AbortSignal.timeout(env.EMAIL_TIMEOUT_MS),
    });
  } catch (err) {
    const reason = err && err.name === 'TimeoutError' ? 'timeout' : 'provider_error';
    logger.error('Email send failed', { provider: 'brevo', reason });
    throw new EmailUnavailableError(reason);
  }
  if (!res.ok) {
    logger.error('Email send failed', { provider: 'brevo', reason: 'provider_error', status: res.status });
    throw new EmailUnavailableError('provider_error');
  }
}

async function send(message) {
  switch (env.EMAIL_PROVIDER) {
    case 'brevo':
      return sendBrevo(message);
    case 'memory':
      outbox.push({ ...message, sentAt: new Date() });
      return undefined;
    case 'log':
      logger.info('Email (development log provider)', { to: message.to, subject: message.subject, text: message.text });
      return undefined;
    default:
      throw new EmailUnavailableError('disabled');
  }
}

module.exports = { send, outbox, EmailUnavailableError };
