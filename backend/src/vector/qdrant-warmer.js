/**
 * Keeps one Qdrant connection open while people chat (Phase 5).
 *
 * Production Qdrant is in another region: a search on a new connection takes ~860 ms, on an open
 * one ~200 ms, and the pool drops a connection after 75 s idle (POOL_OPTIONS in qdrant.service.js).
 * So the connection is opened when a chat is opened, and kept open while chats are in use:
 *
 *   warm()     — opens the connection if it has gone quiet; one request at most, no follow-up.
 *   activity() — warm(), then one tiny request (GET /healthz: no search, no data) after every
 *                60 s without Qdrant traffic, until 10 minutes after the last activity() call.
 *
 * Never more than one request in flight or one per interval, failed ones included, so an outage is
 * not hammered. Searches do not wait for it: when it fails they connect themselves, as before.
 */

const qdrantService = require('./qdrant.service');

const INTERVAL_MS = 60000; // below the pool's 75 s idle limit
const ACTIVE_MS = 10 * 60000;

class QdrantWarmer {
  constructor(service, { intervalMs = INTERVAL_MS, activeMs = ACTIVE_MS } = {}) {
    this.service = service;
    this.intervalMs = intervalMs;
    this.activeMs = activeMs;
    this.activeUntil = 0;
    this.lastPingAt = 0;
    this.timer = null;
    this.inFlight = null; // AbortController of the running request
    this.stopped = false;
  }

  warm() {
    if (!this.stopped && !this.inFlight && Date.now() >= this._dueAt()) this._ping();
  }

  activity() {
    if (this.stopped) return;
    this.activeUntil = Date.now() + this.activeMs;
    this.warm();
    this._schedule();
  }

  /** Shutdown: no further requests, and a running one must not delay closing the pool. */
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
    if (this.inFlight) this.inFlight.abort();
  }

  /** Any Qdrant response keeps the connection open, so real searches postpone the next request. */
  _dueAt() {
    return Math.max(this.lastPingAt, this.service.lastResponseAt || 0) + this.intervalMs;
  }

  _schedule() {
    if (this.stopped || this.timer || this.inFlight) return;
    const dueAt = this._dueAt();
    if (dueAt > this.activeUntil) return; // chats went quiet: let the connection close
    this.timer = setTimeout(() => {
      this.timer = null;
      this.warm();
      this._schedule(); // a search moved the due time
    }, Math.max(0, dueAt - Date.now()));
    this.timer.unref();
  }

  async _ping() {
    this.lastPingAt = Date.now();
    this.inFlight = new AbortController();
    try {
      await this.service._request('/healthz', { method: 'GET', signal: this.inFlight.signal });
    } catch { /* already logged and counted by the Qdrant instrumentation */ } finally {
      this.inFlight = null;
      this._schedule();
    }
  }
}

module.exports = new QdrantWarmer(qdrantService);
module.exports.QdrantWarmer = QdrantWarmer;
