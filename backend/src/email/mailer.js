/**
 * Transactional email (Phase 5.2). One function: send({ to, subject, text, html }).
 *
 * EMAIL_PROVIDER (src/config/env.js):
 *   mailersend — MailerSend HTTPS API (free tier). Needs MAILERSEND_API_KEY and EMAIL_FROM_ADDRESS
 *                (an address on a domain verified in MailerSend, or its trial domain).
 *   log        — development only: the message (including links) is written to the log.
 *   memory     — tests: messages are kept in `outbox` for assertions; nothing leaves the process.
 *   disabled   — nothing can be sent; callers must handle EmailUnavailableError.
 *
 * Never logs recipient addresses, message bodies, the API key or the provider's raw response
 * (MailerSend's error messages can contain addresses) outside the development `log` provider.
 * Only the HTTP status and MailerSend's error codes (e.g. MS42207) are logged.
 */

const env = require('../config/env');
const logger = require('../observability/logger');

const MAILERSEND_URL = 'https://api.mailersend.com/v1/email';
const USER_AGENT = 'DocuMind-API';

class EmailUnavailableError extends Error {
  constructor(reason) {
    super('Email delivery is unavailable.');
    this.name = 'EmailUnavailableError';
    this.reason = reason; // 'disabled' | 'provider_error' | 'timeout' (logged, never sent to clients)
  }
}

const outbox = []; // memory provider only

// Body as text, at most 64 KiB read; never logged as such.
async function readBody(res) {
  try {
    return (await res.text()).slice(0, 65536);
  } catch {
    return '';
  }
}

// MailerSend error codes only (#MS42207 → "MS42207"), de-duplicated, at most five.
function errorCodes(body) {
  const codes = [...new Set((body.match(/#MS\d{5}/g) || []).map(c => c.slice(1)))].slice(0, 5);
  return codes.length ? codes : undefined;
}

// A 202 whose warnings say every recipient was suppressed means nothing was sent.
function allSuppressed(body) {
  try {
    const parsed = JSON.parse(body);
    return Array.isArray(parsed && parsed.warnings) && parsed.warnings.some(w => w && w.type === 'ALL_SUPPRESSED');
  } catch {
    return false;
  }
}

async function sendMailerSend({ to, subject, text, html }) {
  let res;
  try {
    res = await fetch(MAILERSEND_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.MAILERSEND_API_KEY}`,
        'content-type': 'application/json',
        accept: 'application/json',
        'x-requested-with': 'XMLHttpRequest',
        'user-agent': USER_AGENT,
      },
      body: JSON.stringify({
        from: env.EMAIL_FROM_NAME
          ? { email: env.EMAIL_FROM_ADDRESS, name: env.EMAIL_FROM_NAME }
          : { email: env.EMAIL_FROM_ADDRESS },
        to: [{ email: to }],
        subject,
        text,
        html,
      }),
      signal: AbortSignal.timeout(env.EMAIL_TIMEOUT_MS),
    });
  } catch (err) {
    const reason = err && err.name === 'TimeoutError' ? 'timeout' : 'provider_error';
    logger.error('Email send failed', { provider: 'mailersend', reason });
    throw new EmailUnavailableError(reason);
  }
  if (!res.ok) {
    const body = await readBody(res);
    logger.error('Email send failed', { provider: 'mailersend', reason: 'provider_error', status: res.status, codes: errorCodes(body) });
    throw new EmailUnavailableError('provider_error');
  }
  const body = await readBody(res);
  if (allSuppressed(body)) {
    logger.error('Email send failed', { provider: 'mailersend', reason: 'provider_error', status: res.status, codes: ['ALL_SUPPRESSED'] });
    throw new EmailUnavailableError('provider_error');
  }
  if (res.headers.get('x-send-paused') === 'true') {
    logger.warn('Email accepted but sending is paused on the MailerSend account', { provider: 'mailersend' });
  }
}

async function send(message) {
  switch (env.EMAIL_PROVIDER) {
    case 'mailersend':
      return sendMailerSend(message);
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
