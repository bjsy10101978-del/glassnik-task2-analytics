// @ts-check
import { normalizeEvent } from '../src/shared/event-schema.js';

export const NOW = new Date('2026-11-23T12:00:00.000Z');
export const BASE_TIME = Date.parse('2026-11-23T10:00:00.000Z');

export const EXPERIENCES = [
  { id: 'exp-a', title: 'Experience A', duration_seconds: 100, category_id: 'cat-a', place_id: 'place-a', destination_id: 'dest-a', videographer_id: 'vid-a', creator_label: 'Creator A' },
  { id: 'exp-b', title: 'Experience B', duration_seconds: 60, category_id: 'cat-b', place_id: 'place-b', destination_id: 'dest-b', videographer_id: 'vid-b', creator_label: 'Creator B' }
];

/** @param {number} seconds */
export function at(seconds) {
  return new Date(BASE_TIME + seconds * 1000).toISOString();
}

/**
 * Build one normalised event, defaulting to a web view of Experience A.
 * @param {Record<string, any>} partial
 * @param {{now?: Date, experiences?: Array<Record<string, any>>}} [options]
 * @returns {Record<string, any>}
 */
export function makeEvent(partial, options = {}) {
  const { event } = normalizeEvent({
    event_type: 'experience_started',
    session_id: 'session-1',
    viewer_id: 'viewer-1',
    experience_id: 'exp-a',
    view_id: 'view-1',
    device_platform: 'web',
    video_duration_seconds: 100,
    occurred_at: at(0),
    ...partial
  }, {
    now: options.now ?? NOW,
    experiences: options.experiences ?? EXPERIENCES
  });
  return event;
}

/** @returns {any} */
export function memoryStorage() {
  /** @type {Map<string, string>} */
  const map = new Map();
  return {
    map,
    getItem: (/** @type {string} */ key) => (map.has(key) ? map.get(key) : null),
    setItem: (/** @type {string} */ key, /** @type {any} */ value) => { map.set(key, String(value)); },
    removeItem: (/** @type {string} */ key) => { map.delete(key); },
    clear: () => map.clear()
  };
}
