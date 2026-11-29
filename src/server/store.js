// @ts-check
import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * Append-only NDJSON event store for local development.
 *
 * - One JSON event per line, so partial/corrupt lines can be skipped on load.
 * - Event ids are deduplicated in memory and across reloads.
 * - Writes are serialised through a promise chain so concurrent batches never
 *   interleave and a failed append never leaves a half-written record.
 *
 * This is a development store, not a production database. See
 * docs/integration.md for the suggested production replacement.
 */
export class EventStore {
  /** @param {{filePath?: string}} [options] */
  constructor(options = {}) {
    this.filePath = options.filePath ?? path.join(process.cwd(), 'data', 'events.ndjson');
    /** @type {Array<Record<string, any>>} */
    this.events = [];
    /** @type {Set<string>} */
    this.seen = new Set();
    /** @type {Promise<unknown>} */
    this.writeChain = Promise.resolve();
    this.loaded = false;
    /** @type {{loaded: number, skipped: number, wasMissing: boolean} | null} */
    this.lastLoad = null;
  }

  /** @returns {Promise<{wasMissing: boolean, loaded: number, skipped: number}>} */
  async load() {
    let raw;
    let wasMissing = false;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if (error && typeof error === 'object' && /** @type {any} */ (error).code === 'ENOENT') {
        raw = '';
        wasMissing = true;
      } else {
        throw error;
      }
    }

    let loaded = 0;
    let skipped = 0;
    this.events = [];
    this.seen = new Set();

    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (!event || typeof event !== 'object' || typeof event.event_id !== 'string') {
          skipped += 1;
          continue;
        }
        if (this.seen.has(event.event_id)) {
          skipped += 1;
          continue;
        }
        this.seen.add(event.event_id);
        this.events.push(event);
        loaded += 1;
      } catch {
        skipped += 1;
      }
    }

    this.loaded = true;
    this.lastLoad = { loaded, skipped, wasMissing };
    return this.lastLoad;
  }

  /**
   * Append normalised events. Duplicate ids and malformed records are
   * reported separately so callers can distinguish a retry from bad input.
   * @param {Array<Record<string, any>>} incoming
   * @returns {Promise<{accepted: number, duplicates: number, rejected: number, events: Array<Record<string, any>>}>}
   */
  async addMany(incoming) {
    const run = this.writeChain.then(() => this._addMany(incoming));
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  /**
   * @param {Array<Record<string, any>>} incoming
   * @returns {Promise<{accepted: number, duplicates: number, rejected: number, events: Array<Record<string, any>>}>}
   */
  async _addMany(incoming) {
    if (!this.loaded) await this.load();
    const accepted = [];
    let duplicates = 0;
    let rejected = 0;
    const batchSeen = new Set();

    for (const event of Array.isArray(incoming) ? incoming : []) {
      if (!event || typeof event !== 'object' || Array.isArray(event)) {
        rejected += 1;
        continue;
      }
      if (typeof event.event_id !== 'string' || !event.event_id ||
        typeof event.event_type !== 'string' || !event.event_type) {
        rejected += 1;
        continue;
      }
      if (this.seen.has(event.event_id) || batchSeen.has(event.event_id)) {
        duplicates += 1;
        continue;
      }
      batchSeen.add(event.event_id);
      accepted.push(event);
    }

    if (accepted.length > 0) {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const lines = accepted.map((event) => JSON.stringify(event)).join('\n');
      await fs.appendFile(this.filePath, `${lines}\n`, 'utf8');
      for (const event of accepted) {
        this.seen.add(event.event_id);
        this.events.push(event);
      }
    }

    return { accepted: accepted.length, duplicates, rejected, events: accepted };
  }

  /** @returns {Promise<void>} */
  async reset() {
    const run = this.writeChain.then(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.writeFile(this.filePath, '', 'utf8');
      this.events = [];
      this.seen = new Set();
      this.loaded = true;
      this.lastLoad = { loaded: 0, skipped: 0, wasMissing: false };
    });
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  /** Wait for queued writes to finish. */
  async flush() {
    await this.writeChain;
  }

  /** @returns {Array<Record<string, any>>} */
  snapshot() {
    return this.events.slice();
  }

  /** @returns {number} */
  get size() {
    return this.events.length;
  }

  /** @returns {Record<string, number>} */
  countsByType() {
    /** @type {Record<string, number>} */
    const counts = {};
    for (const event of this.events) {
      const type = typeof event.event_type === 'string' ? event.event_type : 'unknown';
      counts[type] = (counts[type] ?? 0) + 1;
    }
    return counts;
  }
}
