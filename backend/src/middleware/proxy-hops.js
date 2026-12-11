/**
 * Audit SEC-06: TRUST_PROXY must equal the number of proxies in front of the API, or req.ip (used
 * for rate limits and sign-in activity) is a proxy's address or a client-chosen value. Whether
 * Render adds one hop or more cannot be known from the code, so the first proxied request after
 * each start logs how many X-Forwarded-For entries arrived, next to the configured hop count.
 * Only counts are logged, never addresses.
 *
 * Reading it: with N entries per request from a real browser, the client is the first entry and
 * there are N proxy hops that appended. TRUST_PROXY should be N (clients can prepend fake
 * entries, which is why the count is taken from the right).
 */
const logger = require('../observability/logger');

function createProxyHopsProbe({ trustProxy }) {
  let logged = false;
  return function proxyHopsProbe(req, res, next) {
    if (!logged) {
      const xff = req.headers['x-forwarded-for'];
      if (typeof xff === 'string' && xff.trim()) {
        logged = true;
        logger.info('proxy.hops.observed', {
          forwardedForEntries: xff.split(',').filter(s => s.trim()).length,
          trustProxyHops: trustProxy === '' ? null : Number(trustProxy),
        });
      }
    }
    next();
  };
}

module.exports = { createProxyHopsProbe };
