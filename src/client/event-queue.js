// @ts-check
/**
 * Small batched event queue with retry, persistence and page-unload support.
 *
 * Design goals:
 * - one request per batch (default 20 events / 8 seconds), not one per event;
 * - tracking never throws into the caller;
 * - pending events survive a reload via localStorage when available;
 * - `sendBeacon` is used on pagehide so interrupted sessions are still sent.
 */

const DEFAULT_STORAGE_KEY = 'glassnik:analytics:queue:v1';
const MAX_BEACON_BYTES = 60 * 1024;

/**
 * @param {string} text
 * @returns {number}
 */
function byteLength(text) {
  try {
    return new TextEncoder().encode(text).length;
  } catch {
    return text.length;
  }
}

export class EventQueue {
  /**
   * @param {{
   *   endpoint?: string,
   *   batchSize?: number,
   *   flushIntervalMs?: number,
   *   maxRetries?: number,
   *   maxStored?: number,
   *   storage?: any,
   *   storageKey?: string,
   *   fetchImpl?: any,
   *   beaconImpl?: any,
   *   clock?: () => number,
   *   onError?: (error: unknown) => void
   * }} [options]
   */
  constructor(options = {}) {
    this.endpoint = options.endpoint ?? '/api/events';
    this.batchSize = Math.max(1, Math.min(200, options.batchSize ?? 20));
    this.flushIntervalMs = Math.max(1000, options.flushIntervalMs ?? 8000);
    this.maxRetries = Math.max(0, options.maxRetries ?? 3);
    this.maxStored = Math.max(10, options.maxStored ?? 400);
    this.storage = options.storage ?? null;
    this.storageKey = options.storageKey ?? DEFAULT_STORAGE_KEY;
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    // Browsers brand-check `window.fetch`: calling the stored reference as
    // `this.fetchImpl(...)` throws "Illegal invocation" unless it is bound.
    this.fetchImpl = typeof fetchImpl === 'function' && fetchImpl === globalThis.fetch
      ? fetchImpl.bind(globalThis)
      : fetchImpl;
    this.beaconImpl = options.beaconImpl ?? (
      typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function'
        ? navigator.sendBeacon.bind(navigator)
        : undefined
    );
    this.clock = options.clock ?? (() => Date.now());
    this.onError = options.onError ?? (() => {});

    /** @type {Array<Record<string, any>>} */
    this.queue = this._load();
    /** @type {Promise<{sent: number, failed: boolean}> | null} */
    this.inFlight = null;
    this.flushAgain = false;
    this.attempts = 0;
    /** @type {any} */
    this.timer = null;
    /** @type {any} */
    this.retryTimer = null;
    this.dropped = 0;
  }

  /** @returns {Array<Record<string, any>>} */
  _load() {
    if (!this.storage) return [];
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((event) => event && typeof event === 'object' && typeof event.event_id === 'string')
        .slice(-this.maxStored);
    } catch {
      return [];
    }
  }

  _persist() {
    if (!this.storage) return;
    try {
      this.storage.setItem(this.storageKey, JSON.stringify(this.queue));
    } catch {
      // Storage can be full or blocked; the in-memory queue still works.
    }
  }

  /** Start the periodic flush. Safe to call more than once. */
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.flush(); }, this.flushIntervalMs);
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
  }

  /** Stop the periodic flush and any pending retry. */
  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.timer = null;
    this.retryTimer = null;
  }

  /** @returns {number} */
  get size() {
    return this.queue.length;
  }

  /** @returns {Array<Record<string, any>>} */
  pending() {
    return this.queue.slice();
  }

  /**
   * @param {Record<string, any>} event
   * @returns {boolean} whether the event was queued
   */
  enqueue(event) {
    if (!event || typeof event !== 'object' || typeof event.event_id !== 'string') return false;
    if (this.queue.some((queued) => queued.event_id === event.event_id)) return false;
    this.queue.push(event);
    if (this.queue.length > this.maxStored) {
      const overflow = this.queue.length - this.maxStored;
      this.queue = this.queue.slice(overflow);
      this.dropped += overflow;
    }
    this._persist();
    if (this.queue.length >= this.batchSize) void this.flush();
    return true;
  }

  /**
   * Send pending events, draining the queue in batches.
   * @param {{beacon?: boolean}} [options]
   * @returns {Promise<{sent: number, failed: boolean}>}
   */
  async flush(options = {}) {
    if (this.inFlight) {
      this.flushAgain = true;
      return this.inFlight;
    }
    if (this.queue.length === 0) return { sent: 0, failed: false };

    const run = (async () => {
      let sent = 0;
      let failed = false;
      let rounds = 0;
      while (this.queue.length > 0 && rounds < 10) {
        rounds += 1;
        const result = await this._send(options);
        sent += result.sent;
        if (result.failed) {
          failed = true;
          break;
        }
        if (result.sent === 0) break;
        if (options.beacon) break; // one beacon payload per unload
      }
      return { sent, failed };
    })();

    this.inFlight = run;
    try {
      return await run;
    } finally {
      this.inFlight = null;
      if (this.flushAgain) {
        this.flushAgain = false;
        void this.flush(options);
      }
    }
  }

  /**
   * @param {{beacon?: boolean}} options
   * @returns {Promise<{sent: number, failed: boolean}>}
   */
  async _send(options) {
    const batch = this.queue.slice(0, this.batchSize);
    const sentIds = new Set(batch.map((event) => event.event_id));
    const body = JSON.stringify({ events: batch });

    const removeSent = () => {
      this.queue = this.queue.filter((event) => !sentIds.has(event.event_id));
      this._persist();
    };

    try {
      const useBeacon = options.beacon === true &&
        typeof this.beaconImpl === 'function' &&
        byteLength(body) <= MAX_BEACON_BYTES;

      if (useBeacon) {
        const ok = this.beaconImpl(this.endpoint, new Blob([body], { type: 'application/json' }));
        if (!ok) throw new Error('sendBeacon refused the payload.');
      } else {
        if (typeof this.fetchImpl !== 'function') throw new Error('fetch is unavailable.');
        const response = await this.fetchImpl(this.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          keepalive: true,
          credentials: 'same-origin'
        });
        if (!response || !response.ok) {
          throw new Error(`Analytics collector returned ${response?.status ?? 'no response'}.`);
        }
      }
      removeSent();
      this.attempts = 0;
      return { sent: batch.length, failed: false };
    } catch (error) {
      this.attempts += 1;
      this.onError(error);
      if (this.attempts <= this.maxRetries && !options.beacon) {
        const delay = Math.min(60000, 1000 * (2 ** (this.attempts - 1)));
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          void this.flush();
        }, delay);
        if (this.retryTimer && typeof this.retryTimer.unref === 'function') this.retryTimer.unref();
      }
      return { sent: 0, failed: true };
    }
  }

  /** Clear in-memory and persisted queue. Used only by local admin tools. */
  clear() {
    this.queue = [];
    this._persist();
  }
}
