// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';

import { generateDemoEvents } from '../src/server/demo-data.js';
import { EVENT_TYPES, VIDEO_EVENT_TYPES } from '../src/shared/event-schema.js';
import { buildReport, buildViews } from '../src/shared/metrics.js';
import { EXPERIENCES, NOW } from './helpers.js';

function generate(options = {}) {
  return generateDemoEvents({ experiences: EXPERIENCES, now: NOW, sessionCount: 24, seed: 20261124, ...options });
}

test('the same seed and anchor time produce an identical dataset', () => {
  const first = generate();
  const second = generate();
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.ok(first.length > 100, `expected a meaningful dataset, got ${first.length} events`);
});

test('a different seed produces a different dataset', () => {
  const first = generate();
  const other = generate({ seed: 7 });
  assert.notEqual(JSON.stringify(first), JSON.stringify(other));
});

test('every canonical event type appears in the demo data', () => {
  const types = new Set(generate().map((event) => event.event_type));
  for (const type of EVENT_TYPES) {
    assert.ok(types.has(type), `missing demo event type ${type}`);
  }
});

test('every stored event satisfies the shared schema', () => {
  for (const event of generate()) {
    assert.ok(EVENT_TYPES.includes(event.event_type));
    assert.equal(event.schema_version, 1);
    assert.equal(typeof event.session_id, 'string');
    assert.ok(['android', 'ios', 'web'].includes(event.device_platform));
    assert.equal(event.occurred_date, event.occurred_at.slice(0, 10));
    if (VIDEO_EVENT_TYPES.includes(event.event_type)) {
      assert.equal(typeof event.experience_id, 'string');
      assert.equal(typeof event.view_id, 'string');
      assert.equal(typeof event.watch_duration_seconds, 'number');
      assert.equal(typeof event.video_duration_seconds, 'number');
      assert.equal(typeof event.progress_percent, 'number');
      assert.ok(event.watch_duration_seconds <= event.video_duration_seconds + 0.001);
      assert.ok(event.progress_percent >= 0 && event.progress_percent <= 100);
    }
  }
});

test('the dataset contains no private fields', () => {
  const serialized = JSON.stringify(generate());
  for (const field of ['email', 'full_name', 'ip_address', 'latitude', 'longitude', 'device_serial', 'stack_trace']) {
    assert.equal(serialized.includes(`"${field}"`), false, `${field} leaked into demo data`);
  }
});

test('the dataset exercises completion, seeks, replays and errors', () => {
  const events = generate();
  const views = buildViews(events, { experiences: EXPERIENCES });
  const report = buildReport(events, { experiences: EXPERIENCES, range: 'all', now: NOW });
  const overview = report.overview;

  assert.ok(overview.starts > 0);
  assert.ok(overview.completed_views > 0, 'expected some completed views');
  assert.ok(overview.completed_views < overview.starts, 'expected some incomplete views');
  assert.ok(overview.replays > 0, 'expected replays');
  assert.ok(overview.engagement.total > 0, 'expected engagement');
  assert.ok(overview.errors.views_with_error > 0, 'expected error views');

  // A seek to the end without enough playback is present and not completed.
  const seeks = views.filter(
    (view) => view.progress >= 95 && view.watchedPercent < 90 && !view.completedEvent
  );
  assert.ok(seeks.length > 0, 'expected at least one seek-to-end view');
  for (const view of seeks) assert.equal(view.completed, false);

  // Watch time can never exceed duration for any view.
  for (const view of views) {
    assert.ok(view.watch <= view.duration + 0.001, `${view.view_id} watched more than its duration`);
  }

  // Rapidly switched sessions exist: two views of different Experiences within seconds.
  const bySession = new Map();
  for (const view of views) {
    const list = bySession.get(view.session_id) ?? [];
    list.push(view);
    bySession.set(view.session_id, list);
  }
  const switched = [...bySession.values()].filter((list) => list.some((view, index) => {
    if (index === 0) return false;
    return view.experience_id !== list[index - 1].experience_id &&
      view.startedAt - list[index - 1].startedAt < 5000;
  }));
  assert.ok(switched.length > 0, 'expected at least one rapid experience switch');
});

test('all three platforms are represented', () => {
  const platforms = new Set(generate().map((event) => event.device_platform));
  assert.ok(platforms.has('web'));
  assert.ok(platforms.has('android'));
  assert.ok(platforms.has('ios'));
});

test('anonymous sessions exist without a viewer id', () => {
  const events = generate();
  assert.ok(events.some((event) => event.viewer_id === undefined));
  assert.ok(events.some((event) => typeof event.viewer_id === 'string'));
});

test('deliberate duplicates are present for collector dedupe tests', () => {
  const events = generate();
  const ids = events.map((event) => event.event_id);
  assert.ok(ids.length > new Set(ids).size, 'expected duplicate event ids in the raw demo data');
});

test('the demo includes music state, startup/stall quality and never-played views', () => {
  const events = generate();
  assert.ok(events.some((event) => event.music_enabled === true));
  assert.ok(events.some((event) => event.music_enabled === false));
  assert.ok(events.some((event) => Number.isFinite(event.time_to_first_play_ms)));
  assert.ok(events.some((event) => Number(event.stall_count) > 0));
  const report = buildReport(events, { experiences: EXPERIENCES, range: 'all', now: NOW });
  assert.ok(report.overview.quality.average_startup_ms > 0);
  assert.ok(report.overview.quality.stall_views > 0);
  assert.ok(report.overview.opened_never_played > 0);
  assert.ok(report.overview.funnel.length === 4);
});
