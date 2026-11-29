// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';

import { MAX_TICK_DELTA_SECONDS, PlaybackMeter } from '../src/client/playback-meter.js';

test('continuous playback accumulates watch time from position deltas', () => {
  const meter = new PlaybackMeter({ durationSeconds: 60 });
  meter.start(0);
  meter.tick(1);
  meter.tick(2);
  meter.tick(3);
  assert.equal(meter.watched, 3);
  assert.equal(meter.snapshot().watched_percent, 5);
});

test('a forward seek is not watch time', () => {
  const meter = new PlaybackMeter({ durationSeconds: 60 });
  meter.start(0);
  meter.tick(2);
  const added = meter.tick(40);
  assert.equal(added, 0);
  assert.equal(meter.watched, 2);
  assert.equal(meter.maxPosition, 40);
  assert.equal(meter.seeks, 1);
  // Playback continues from the new position.
  meter.tick(41);
  assert.equal(meter.watched, 3);
});

test('a backwards jump is not watch time', () => {
  const meter = new PlaybackMeter({ durationSeconds: 60 });
  meter.start(10);
  meter.tick(11);
  meter.tick(4);
  assert.equal(meter.watched, 1);
  assert.equal(meter.lastPosition, 4);
});

test('pause, buffering and explicit seeking ticks add nothing', () => {
  const meter = new PlaybackMeter({ durationSeconds: 30 });
  meter.start(0);
  meter.tick(1);
  assert.equal(meter.tick(2, { paused: true }), 0);
  assert.equal(meter.tick(3, { stalled: true }), 0);
  assert.equal(meter.tick(4, { seeking: true }), 0);
  assert.equal(meter.tick(5), 1);
  assert.equal(meter.watched, 2);
});

test('watch time is capped by the video length', () => {
  const meter = new PlaybackMeter({ durationSeconds: 5, maxTickDeltaSeconds: 10 });
  meter.start(0);
  meter.tick(3);
  meter.tick(5);
  assert.equal(meter.watched, 5);
  meter.tick(6);
  assert.equal(meter.watched, 5);
});

test('completing a view never invents watch time', () => {
  const meter = new PlaybackMeter({ durationSeconds: 10 });
  meter.start(0);
  meter.tick(1);
  meter.tick(2);
  meter.complete();
  const snapshot = meter.snapshot();
  assert.equal(snapshot.watched, 2);
  assert.equal(snapshot.progress_percent, 100);
  assert.equal(snapshot.watched_percent, 20);
  assert.equal(snapshot.completed, true);
  assert.equal(meter.tick(11), 0);
});

test('seek() moves the reference point without counting the jump', () => {
  const meter = new PlaybackMeter({ durationSeconds: 100 });
  meter.start(0);
  meter.tick(1);
  meter.seek(50);
  assert.equal(meter.watched, 1);
  meter.tick(51);
  assert.equal(meter.watched, 2);
});

test('replaying a view resets its accounting', () => {
  const meter = new PlaybackMeter({ durationSeconds: 10 });
  meter.start(0);
  meter.tick(1);
  meter.tick(2);
  meter.start(0);
  assert.equal(meter.watched, 0);
  assert.equal(meter.completed, false);
  assert.equal(meter.maxPosition, 0);
});

test('max tick delta is the seek heuristic', () => {
  assert.equal(MAX_TICK_DELTA_SECONDS, 3);
  const meter = new PlaybackMeter({ durationSeconds: 30 });
  meter.start(0);
  assert.equal(meter.tick(MAX_TICK_DELTA_SECONDS + 0.5), 0);
  assert.equal(meter.watched, 0);
});

test('invalid positions and durations are ignored safely', () => {
  const meter = new PlaybackMeter({ durationSeconds: Number.NaN });
  assert.equal(meter.duration, 0);
  meter.start(Number.NaN);
  assert.equal(meter.lastPosition, 0);
  meter.tick(Number.NaN);
  assert.equal(meter.watched, 0);
  meter.setDuration(20);
  meter.start(0);
  meter.tick(2);
  assert.equal(meter.snapshot().duration, 20);
});
