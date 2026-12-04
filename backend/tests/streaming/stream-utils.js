/**
 * Timing utilities for the streaming tests. No dependency on the app, database or Redis.
 */

/** Poll until predicate() is truthy (for fire-and-forget side effects). */
async function waitFor(predicate, timeoutMs = 5000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return false;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

module.exports = { waitFor, sleep };
