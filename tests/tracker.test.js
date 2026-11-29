// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';

import { ExperienceTracker, createTracker, installPageLifecycle } from '../src/client/index.js';
import { EXPERIENCES, memoryStorage } from './helpers.js';

class FakeQueue {
  constructor() {
    /** @type {Array<Record<string, any>>} */
    this.events = [];
    /** @type {any[]} */
    this.errors = [];
    this.onError = (/** @type {unknown} */ error) => this.errors.push(error);
    /** @type {any[]} */
    this.flushes = [];
  }

  /** @param {Record<string, any>} event */
  enqueue(event) {
    this.events.push(event);
    return true;
  }

  /** @param {{beacon?: boolean}} [options] */
  flush(options = {}) {
    this.flushes.push(options);
    return Promise.resolve({ sent: 0, failed: false });
  }

  stop() {}

  /** @param {string} type */
  ofType(type) {
    return this.events.filter((event) => event.event_type === type);
  }
}

/** @param {FakeQueue} queue */
function makeTracker(queue) {
  let clock = Date.parse('2026-11-23T12:00:00.000Z');
  return {
    tracker: new ExperienceTracker({
      queue,
      sessionId: 'session-tracker',
      viewerId: 'viewer-tracker',
      platform: 'web',
      experiences: EXPERIENCES,
      now: () => new Date(clock)
    }),
    advance: (/** @type {number} */ ms) => { clock += ms; }
  };
}

test('rerendering the same Experience does not fire a second start', () => {
  const queue = new FakeQueue();
  const { tracker } = makeTracker(queue);
  const first = tracker.start('exp-a');
  const second = tracker.start('exp-a');
  assert.equal(first?.id, second?.id);
  assert.equal(queue.ofType('experience_started').length, 1);
});

test('rapid switching closes the old view and starts a new one', () => {
  const queue = new FakeQueue();
  const { tracker } = makeTracker(queue);
  const first = tracker.start('exp-a', { durationSeconds: 100 });
  tracker.update(1);
  const second = tracker.start('exp-b', { durationSeconds: 60 });
  assert.notEqual(first?.id, second?.id);
  const skipped = queue.ofType('experience_skipped');
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].view_id, first?.id);
  assert.equal(skipped[0].experience_id, 'exp-a');
  assert.equal(skipped[0].reason, 'viewer_switched_experience');
  const started = queue.ofType('experience_started');
  assert.equal(started.length, 2);
  assert.equal(started[1].view_id, second?.id);
  assert.equal(started[1].experience_id, 'exp-b');
});

test('progress heartbeats are throttled instead of firing per tick', () => {
  const queue = new FakeQueue();
  const { tracker } = makeTracker(queue);
  tracker.start('exp-a', { durationSeconds: 100 });
  for (let position = 1; position <= 50; position += 1) tracker.update(position);
  const progress = queue.ofType('experience_progress');
  assert.ok(progress.length >= 1, 'expected at least one heartbeat');
  assert.ok(progress.length < 50, `expected throttling, got ${progress.length}`);
  for (const event of progress) {
    assert.equal(event.view_id, queue.ofType('experience_started')[0].view_id);
    assert.ok(event.watch_duration_seconds <= event.video_duration_seconds);
  }
});

test('a pause and resume pair is emitted once each', () => {
  const queue = new FakeQueue();
  const { tracker } = makeTracker(queue);
  tracker.start('exp-a', { durationSeconds: 100 });
  tracker.update(5);
  tracker.pause('user');
  tracker.pause('user');
  tracker.resume();
  tracker.resume();
  assert.equal(queue.ofType('experience_paused').length, 1);
  assert.equal(queue.ofType('experience_resumed').length, 1);
});

test('completion fires once per view, even when ended repeats', () => {
  const queue = new FakeQueue();
  const { tracker } = makeTracker(queue);
  tracker.start('exp-a', { durationSeconds: 10 });
  tracker.update(10);
  tracker.ended();
  tracker.ended();
  assert.equal(queue.ofType('experience_completed').length, 1);
});

test('looping creates a replay view at most once per loop, not once per tick', () => {
  const queue = new FakeQueue();
  const { tracker, advance } = makeTracker(queue);
  tracker.start('exp-a', { durationSeconds: 10 });
  tracker.update(10);
  tracker.ended();
  const replayView = tracker.loop();
  tracker.loop();
  assert.equal(queue.ofType('experience_replayed').length, 1);
  assert.ok(replayView?.id);
  assert.notEqual(replayView?.id, queue.ofType('experience_started')[0].view_id);

  // A genuinely later loop is allowed, a rapid double loop is not.
  advance(3000);
  tracker.loop();
  assert.equal(queue.ofType('experience_replayed').length, 2);
});

test('like is not double-counted but unlike is recorded', () => {
  const queue = new FakeQueue();
  const { tracker } = makeTracker(queue);
  tracker.start('exp-a', { durationSeconds: 10 });
  tracker.engage('like');
  tracker.engage('like');
  tracker.engage('unlike');
  tracker.engage('like');
  const actions = queue.ofType('experience_engagement').map((event) => event.engagement.action);
  assert.deepEqual(actions, ['like', 'unlike', 'like']);
});

test('repeated errors with the same type inside the dedupe window fire once', () => {
  const queue = new FakeQueue();
  const { tracker } = makeTracker(queue);
  tracker.start('exp-a', { durationSeconds: 10 });
  tracker.error('buffer_stall', 'stalled', { fatal: false });
  tracker.error('buffer_stall', 'stalled', { fatal: false });
  assert.equal(queue.ofType('experience_error').length, 1);
});

test('navigation events dedupe on the same target', () => {
  const queue = new FakeQueue();
  const { tracker } = makeTracker(queue);
  tracker.categorySelected('markets');
  tracker.categorySelected('markets');
  tracker.placeSelected('bangkok');
  tracker.destinationSelected('thailand');
  tracker.musicEnabled();
  tracker.musicDisabled();
  tracker.playlistStarted();
  tracker.premiumPageViewed();
  assert.equal(queue.ofType('category_selected').length, 1);
  assert.equal(queue.ofType('place_selected').length, 1);
  assert.equal(queue.ofType('destination_selected').length, 1);
  assert.equal(queue.ofType('music_enabled').length, 1);
  assert.equal(queue.ofType('music_disabled').length, 1);
  assert.equal(queue.ofType('playlist_started').length, 1);
  assert.equal(queue.ofType('premium_page_viewed').length, 1);
  assert.equal(queue.ofType('category_selected')[0].context.category_id, 'markets');
});

test('the tracker never forwards a non-opaque viewer id or private fields', () => {
  const queue = new FakeQueue();
  const tracker = new ExperienceTracker({
    queue,
    sessionId: 'session-privacy',
    viewerId: 'ada@example.com',
    platform: 'ios',
    experiences: EXPERIENCES
  });
  tracker.start('exp-a', { durationSeconds: 10 });
  tracker.engage('reaction', 'love');
  const serialized = JSON.stringify(queue.events);
  assert.equal(serialized.includes('ada@example.com'), false);
  assert.equal(queue.events[0].viewer_id, undefined);
  assert.equal(queue.events[0].device_platform, 'ios');
});

test('pagehide and visibility changes flush with sendBeacon', () => {
  /** @type {Record<string, any[]>} */
  const listeners = {};
  const windowRef = {
    addEventListener: (/** @type {string} */ type, /** @type {any} */ handler) => {
      (listeners[type] ??= []).push(handler);
    },
    removeEventListener: (/** @type {string} */ type, /** @type {any} */ handler) => {
      listeners[type] = (listeners[type] ?? []).filter((item) => item !== handler);
    }
  };
  const documentRef = {
    visibilityState: 'visible',
    addEventListener: (/** @type {string} */ type, /** @type {any} */ handler) => {
      (listeners[type] ??= []).push(handler);
    },
    removeEventListener: () => {}
  };
  const flushes = [];
  const queue = { flush: (/** @type {any} */ options) => { flushes.push(options); return Promise.resolve({ sent: 0, failed: false }); } };

  const detach = installPageLifecycle(/** @type {any} */ (queue), { windowRef, documentRef });
  for (const handler of listeners.pagehide ?? []) handler();
  documentRef.visibilityState = 'hidden';
  for (const handler of listeners.visibilitychange ?? []) handler();

  assert.deepEqual(flushes, [{ beacon: true }, { beacon: true }]);
  detach();
  assert.equal((listeners.pagehide ?? []).length, 0);
});

test('1,000 quick update ticks stay under 50 ms and never throw', () => {
  const queue = new FakeQueue();
  const { tracker, advance } = makeTracker(queue);
  tracker.start('exp-a', { durationSeconds: 100 });
  const startedAt = performance.now();
  for (let index = 0; index < 1000; index += 1) {
    advance(16);
    tracker.update(Math.min(100, index * 0.1));
  }
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 50, `1,000 update ticks took ${elapsedMs.toFixed(2)}ms`);
  // Reaching the end adds the last 0.1 s, then the meter clamps: no further watch.
  tracker.update(100);
  assert.equal(tracker.update(100), 0);
});

test('music state, startup time and buffering stalls travel on playback events', () => {
  const queue = new FakeQueue();
  const { tracker, advance } = makeTracker(queue);

  tracker.musicEnabled();
  tracker.start('exp-a', { durationSeconds: 100, timeToFirstPlayMs: 450 });
  const started = queue.ofType('experience_started').at(-1);
  assert.equal(started.music_enabled, true);
  assert.equal(started.time_to_first_play_ms, 450);

  tracker.stallStarted();
  advance(1200);
  tracker.stallEnded();
  advance(15000);
  tracker.update(1, { paused: false });

  const progress = queue.ofType('experience_progress').at(-1);
  assert.equal(progress.stall_count, 1);
  assert.equal(progress.buffering_seconds, 1.2);
  assert.equal(progress.music_enabled, true);

  tracker.musicDisabled();
  advance(15000);
  tracker.update(2, { paused: false });
  assert.equal(queue.ofType('experience_progress').at(-1).music_enabled, false);
});

test('persistViewerId reuses the same anonymous id across tracker instances', () => {
  const storage = memoryStorage();
  const first = createTracker({ storage, persistViewerId: true, endpoint: '/api/events' });
  const second = createTracker({ storage, persistViewerId: true, endpoint: '/api/events' });
  try {
    assert.match(first.tracker.viewerId ?? '', /^[A-Za-z0-9._:-]+$/);
    assert.equal(second.tracker.viewerId, first.tracker.viewerId);
    assert.equal(storage.getItem('glassnik:viewer:v1'), first.tracker.viewerId);

    const explicit = createTracker({
      storage,
      persistViewerId: true,
      viewerId: 'viewer-explicit',
      endpoint: '/api/events'
    });
    try {
      assert.equal(explicit.tracker.viewerId, 'viewer-explicit');
    } finally {
      explicit.detach();
      explicit.queue.stop();
    }
  } finally {
    first.detach();
    first.queue.stop();
    second.detach();
    second.queue.stop();
  }
});
