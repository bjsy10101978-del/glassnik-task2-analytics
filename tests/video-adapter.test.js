// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';

import { ExperienceTracker } from '../src/client/index.js';
import { EXPERIENCES } from './helpers.js';

/**
 * A faithful-enough stand-in for HTMLVideoElement: it keeps the same state
 * properties and fires the same event order a browser does.
 */
class FakeVideo {
  /** @param {{duration?: number}} [options] */
  constructor(options = {}) {
    this.duration = options.duration ?? 10;
    this.currentTime = 0;
    this.paused = true;
    this.ended = false;
    this.seeking = false;
    this.loop = false;
    this.error = null;
    /** @type {Map<string, Function[]>} */
    this.listeners = new Map();
  }

  /** @param {string} type @param {Function} handler */
  addEventListener(type, handler) {
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  /** @param {string} type @param {Function} handler */
  removeEventListener(type, handler) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((item) => item !== handler));
  }

  /** @param {string} type */
  fire(type) {
    for (const handler of [...(this.listeners.get(type) ?? [])]) handler({ type });
  }

  play() {
    this.paused = false;
    this.ended = false;
    this.fire('play');
    this.fire('playing');
  }

  pause() {
    this.paused = true;
    this.fire('pause');
  }

  /** @param {number} time */
  advanceTo(time) {
    this.currentTime = time;
    this.fire('timeupdate');
  }

  /** @param {number} time */
  seekTo(time) {
    this.currentTime = time;
    this.seeking = true;
    this.fire('seeking');
    this.seeking = false;
    this.fire('seeked');
  }

  finish() {
    this.currentTime = this.duration;
    this.paused = true;
    this.ended = true;
    this.fire('ended');
    this.fire('pause');
  }
}

class FakeQueue {
  constructor() {
    /** @type {Array<Record<string, any>>} */
    this.events = [];
    /** @type {any[]} */
    this.errors = [];
    this.onError = (/** @type {unknown} */ error) => this.errors.push(error);
  }

  /** @param {Record<string, any>} event */
  enqueue(event) {
    this.events.push(event);
    return true;
  }

  flush() {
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
  return new ExperienceTracker({
    queue,
    sessionId: 'session-video',
    viewerId: 'viewer-video',
    platform: 'web',
    experiences: EXPERIENCES
  });
}

/**
 * Advance a video in small, browser-sized timeupdate steps.
 * @param {FakeVideo} video
 * @param {number} from
 * @param {number} to
 */
function playThrough(video, from, to) {
  for (let time = from + 0.25; time <= to + 1e-9; time += 0.25) {
    video.advanceTo(Number(time.toFixed(2)));
  }
}

test('a full browser playback produces started, progress, pause, resume and completed', () => {
  const queue = new FakeQueue();
  const tracker = makeTracker(queue);
  const video = new FakeVideo({ duration: 10 });
  const detach = tracker.attachVideo(video, { experienceId: 'exp-a' });

  video.play();
  playThrough(video, 0, 2);
  video.pause();
  video.play();
  playThrough(video, 2, 4);
  video.finish();

  const types = queue.events.map((event) => event.event_type);
  assert.equal(types[0], 'experience_started');
  assert.ok(types.includes('experience_progress'));
  assert.equal(queue.ofType('experience_paused').length, 1);
  assert.equal(queue.ofType('experience_resumed').length, 1);
  assert.equal(queue.ofType('experience_completed').length, 1);
  assert.equal(queue.ofType('experience_started').length, 1);

  const started = queue.ofType('experience_started')[0];
  const completed = queue.ofType('experience_completed')[0];
  assert.equal(started.experience_id, 'exp-a');
  assert.equal(started.video_duration_seconds, 10);
  assert.equal(started.watch_duration_seconds, 0);
  assert.equal(completed.view_id, started.view_id, 'one playback is one view');
  assert.ok(Math.abs(completed.watch_duration_seconds - 4) < 0.01, `watched ${completed.watch_duration_seconds}`);
  assert.equal(completed.position_seconds, 10);
  assert.equal(completed.progress_percent, 100);
  assert.equal(completed.device_platform, 'web');
  assert.equal(completed.session_id, 'session-video');

  // One pause, one resume, in the right order around the second play segment.
  const pausedAt = types.indexOf('experience_paused');
  const resumedAt = types.indexOf('experience_resumed');
  assert.ok(pausedAt < resumedAt);
  assert.deepEqual(queue.errors, [], 'the adapter must not throw during playback');

  detach();
});

test('seeking forward is never counted as watch time', () => {
  const queue = new FakeQueue();
  const tracker = makeTracker(queue);
  const video = new FakeVideo({ duration: 10 });
  tracker.attachVideo(video, { experienceId: 'exp-a' });

  video.play();
  playThrough(video, 0, 1);
  video.seekTo(8);
  playThrough(video, 8, 8.5);

  const last = queue.ofType('experience_progress').at(-1);
  assert.ok(last, 'expected a progress heartbeat');
  // Heartbeats are throttled, so the latest one can trail the position by a
  // tick; what matters is that the 8s jump added no watch time.
  assert.ok(last.watch_duration_seconds <= 1.5, `watched ${last.watch_duration_seconds}`);
  assert.ok(last.progress_percent >= 80, `progress ${last.progress_percent}`);
  // The playhead really moved; only watch time refused to follow it.
  assert.ok(last.position_seconds >= 8.25, `position ${last.position_seconds}`);
  assert.equal(queue.ofType('experience_completed').length, 0);
});

test('a native loop emits one replay and starts a new view', () => {
  const queue = new FakeQueue();
  const tracker = makeTracker(queue);
  const video = new FakeVideo({ duration: 5 });
  video.loop = true;
  tracker.attachVideo(video, { experienceId: 'exp-a' });

  video.play();
  playThrough(video, 0, 4.75);
  // Browsers restart a looping element without firing ended or seeking.
  video.currentTime = 0.1;
  video.fire('timeupdate');

  const started = queue.ofType('experience_started');
  const replayed = queue.ofType('experience_replayed');
  assert.equal(started.length, 2, 'a loop is a second view');
  assert.equal(replayed.length, 1);
  assert.notEqual(started[1].view_id, started[0].view_id);
  assert.equal(replayed[0].view_id, started[1].view_id);
  assert.equal(replayed[0].replay_of_view_id, started[0].view_id);
  assert.deepEqual(queue.errors, [], 'a loop must not throw');

  // The looped view keeps counting from the restart point, not from 4.75s.
  playThrough(video, 0, 0.5);
  const progress = queue.ofType('experience_progress').at(-1);
  assert.ok(progress.watch_duration_seconds < 1, `watched ${progress.watch_duration_seconds}`);
});

test('a pause while the page is hidden is recorded as a background pause', () => {
  const queue = new FakeQueue();
  const tracker = makeTracker(queue);
  const video = new FakeVideo({ duration: 10 });
  let hidden = false;
  tracker.attachVideo(video, {
    experienceId: 'exp-a',
    visibility: () => hidden
  });

  video.play();
  playThrough(video, 0, 1);
  hidden = true;
  video.pause();
  hidden = false;
  video.play();
  playThrough(video, 1, 2);
  video.pause();

  const pauses = queue.ofType('experience_paused');
  assert.deepEqual(pauses.map((event) => event.reason), ['background', 'user']);
  assert.equal(pauses[0].watch_duration_seconds, 1);
});

test('media errors map to error types and record fatality', () => {
  const queue = new FakeQueue();
  const tracker = makeTracker(queue);
  const video = new FakeVideo({ duration: 10 });
  tracker.attachVideo(video, { experienceId: 'exp-a' });

  video.play();
  video.error = { code: 3, message: 'DEMUXER_ERROR' };
  video.fire('error');
  video.error = { code: 1, message: 'ABORTED' };
  video.fire('error');

  const errors = queue.ofType('experience_error');
  assert.equal(errors.length, 2);
  assert.equal(errors[0].error.type, 'decode_error');
  assert.equal(errors[0].error.fatal, true);
  assert.equal(errors[0].error.code, 'media-3');
  assert.equal(errors[0].error.message, 'DEMUXER_ERROR');
  assert.equal(errors[1].error.type, 'aborted');
  assert.equal(errors[1].error.fatal, false);
});

test('duration is taken from metadata, with the catalogue as fallback', () => {
  const queue = new FakeQueue();
  const tracker = makeTracker(queue);
  const video = new FakeVideo({ duration: Number.NaN });
  tracker.attachVideo(video, { experienceId: 'exp-a' });

  video.play();
  const started = queue.ofType('experience_started')[0];
  assert.equal(started.video_duration_seconds, 100, 'catalogue length should be used');

  video.duration = 10;
  video.fire('loadedmetadata');
  playThrough(video, 0, 1);
  const progress = queue.ofType('experience_progress').at(-1);
  assert.equal(progress.video_duration_seconds, 10);
});

test('a source change is picked up when experienceId is a resolver', () => {
  const queue = new FakeQueue();
  const tracker = makeTracker(queue);
  const video = new FakeVideo({ duration: 10 });
  let current = 'exp-a';
  tracker.attachVideo(video, { experienceId: () => current });

  video.play();
  playThrough(video, 0, 1);
  video.pause();
  current = 'exp-b';
  video.play();

  const started = queue.ofType('experience_started');
  const skipped = queue.ofType('experience_skipped');
  assert.equal(started.length, 2);
  assert.equal(started[1].experience_id, 'exp-b');
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].experience_id, 'exp-a');
});

test('attaching to an already-playing element starts tracking immediately', () => {
  const queue = new FakeQueue();
  const tracker = makeTracker(queue);
  const video = new FakeVideo({ duration: 10 });
  video.paused = false;
  video.currentTime = 3;

  tracker.attachVideo(video, { experienceId: 'exp-a' });
  const started = queue.ofType('experience_started');
  assert.equal(started.length, 1);
  assert.equal(started[0].position_seconds, 3);
});

test('detach removes every listener and stops events', () => {
  const queue = new FakeQueue();
  const tracker = makeTracker(queue);
  const video = new FakeVideo({ duration: 10 });
  const detach = tracker.attachVideo(video, { experienceId: 'exp-a' });

  video.play();
  const before = queue.events.length;
  detach();
  video.pause();
  video.advanceTo(2);
  video.finish();

  assert.equal(queue.events.length, before);
  for (const list of video.listeners.values()) assert.equal(list.length, 0);
});

test('attachVideo requires a video element and is idempotent', () => {
  const queue = new FakeQueue();
  const tracker = makeTracker(queue);
  assert.throws(() => tracker.attachVideo(/** @type {any} */ (null)), /video element/);

  const video = new FakeVideo({ duration: 10 });
  const first = tracker.attachVideo(video, { experienceId: 'exp-a' });
  const second = tracker.attachVideo(video, { experienceId: 'exp-a' });
  assert.equal(first, second);
  video.play();
  assert.equal(queue.ofType('experience_started').length, 1);
});
