// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COMPLETION_PROGRESS_THRESHOLD,
  COMPLETION_WATCH_THRESHOLD,
  buildReport,
  buildViews,
  countReplays,
  reportToCsv
} from '../src/shared/metrics.js';
import { EXPERIENCES, NOW, at, makeEvent } from './helpers.js';

/**
 * @param {Array<Record<string, any>>} events
 * @param {Record<string, any>} [options]
 */
function report(events, options = {}) {
  return buildReport(events, { experiences: EXPERIENCES, range: 'all', now: NOW, ...options });
}

test('one view = one view_id with an experience_started event', () => {
  const withStart = [
    makeEvent({ view_id: 'v-1', occurred_at: at(0) }),
    makeEvent({ view_id: 'v-1', event_type: 'experience_progress', watch_duration_seconds: 10, position_seconds: 10, occurred_at: at(5) })
  ];
  const withoutStart = [
    makeEvent({ view_id: 'v-2', event_type: 'experience_progress', watch_duration_seconds: 20, position_seconds: 20, occurred_at: at(5) })
  ];
  assert.equal(buildViews(withStart).length, 1);
  assert.equal(buildViews(withoutStart).length, 0);
  assert.equal(report(withoutStart).overview.starts, 0);
});

test('watch time is the maximum cumulative duration, never the sum of heartbeats', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-watch', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_progress', view_id: 'v-watch', watch_duration_seconds: 30, position_seconds: 30, occurred_at: at(10) }),
    makeEvent({ event_type: 'experience_progress', view_id: 'v-watch', watch_duration_seconds: 60, position_seconds: 60, occurred_at: at(20) }),
    makeEvent({ event_type: 'experience_completed', view_id: 'v-watch', watch_duration_seconds: 60, position_seconds: 60, progress_percent: 100, occurred_at: at(30) })
  ];
  const [view] = buildViews(events, { experiences: EXPERIENCES });
  assert.equal(view.watch, 60);
  assert.equal(view.maxWatch, undefined);
  assert.equal(report(events).overview.total_watch_seconds, 60);
  assert.equal(report(events).overview.average_watch_seconds, 60);
});

test('a completion event never implies watch time that was not observed', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-early', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_progress', view_id: 'v-early', watch_duration_seconds: 5, position_seconds: 5, occurred_at: at(5) }),
    makeEvent({ event_type: 'experience_completed', view_id: 'v-early', watch_duration_seconds: 5, position_seconds: 100, progress_percent: 100, occurred_at: at(10) })
  ];
  const [view] = buildViews(events, { experiences: EXPERIENCES });
  assert.equal(view.watch, 5);
  assert.equal(view.watchedPercent, 5);
  assert.equal(view.completed, true);
  assert.equal(view.completion_basis, 'event');
});

test('completion needs an event or both 95% progress and 90% watched', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-threshold', occurred_at: at(0) }),
    makeEvent({ view_id: 'v-threshold', event_type: 'experience_progress', watch_duration_seconds: 91, position_seconds: 96, progress_percent: 96, occurred_at: at(10) }),

    makeEvent({ event_type: 'experience_started', view_id: 'v-seek', occurred_at: at(20) }),
    makeEvent({ view_id: 'v-seek', event_type: 'experience_progress', watch_duration_seconds: 10, position_seconds: 100, progress_percent: 100, occurred_at: at(30) }),

    makeEvent({ event_type: 'experience_started', view_id: 'v-short', occurred_at: at(40) }),
    makeEvent({ view_id: 'v-short', event_type: 'experience_progress', watch_duration_seconds: 89, position_seconds: 96, progress_percent: 96, occurred_at: at(50) })
  ];
  const views = buildViews(events, { experiences: EXPERIENCES });
  const byId = new Map(views.map((view) => [view.view_id, view]));

  assert.equal(COMPLETION_PROGRESS_THRESHOLD, 95);
  assert.equal(COMPLETION_WATCH_THRESHOLD, 90);

  assert.equal(byId.get('v-threshold').completed, true);
  assert.equal(byId.get('v-threshold').completion_basis, 'threshold');
  // Scrubbed to the end without watching: progress alone is not completion.
  assert.equal(byId.get('v-seek').progress, 100);
  assert.equal(byId.get('v-seek').watchedPercent, 10);
  assert.equal(byId.get('v-seek').completed, false);
  // 96% progress but only 89% watched: not complete.
  assert.equal(byId.get('v-short').completed, false);

  const overview = report(events).overview;
  assert.equal(overview.starts, 3);
  assert.equal(overview.completed_views, 1);
  assert.equal(overview.completion_percent, 33.3);
});

test('a replay is an extra view of the same Experience by the same viewer', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-r1', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-r2', occurred_at: at(60) })
  ];
  assert.equal(countReplays(buildViews(events)), 1);
  assert.equal(report(events).overview.replays, 1);

  // A different viewer is not a replay.
  const differentViewer = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-a', viewer_id: 'viewer-1', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-b', viewer_id: 'viewer-2', occurred_at: at(60) })
  ];
  assert.equal(report(differentViewer).overview.replays, 0);

  // Anonymous viewers are grouped by session id.
  const anonymous = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-c', viewer_id: undefined, session_id: 'anon-1', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-d', viewer_id: undefined, session_id: 'anon-1', occurred_at: at(60) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-e', viewer_id: undefined, session_id: 'anon-2', occurred_at: at(90) })
  ];
  assert.equal(report(anonymous).overview.replays, 1);
  assert.equal(report(anonymous).overview.unique_viewers, 2);
});

test('rapid switching between different Experiences is not a replay', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-switch-1', experience_id: 'exp-a', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_skipped', view_id: 'v-switch-1', experience_id: 'exp-a', reason: 'viewer_switched_experience', occurred_at: at(2) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-switch-2', experience_id: 'exp-b', occurred_at: at(2) })
  ];
  const overview = report(events).overview;
  assert.equal(overview.starts, 2);
  assert.equal(overview.replays, 0);
  assert.equal(overview.platforms.web, 2);
});

test('a reused view_id cannot mix two Experiences into one view', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-mixed', experience_id: 'exp-a', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_progress', view_id: 'v-mixed', experience_id: 'exp-a', watch_duration_seconds: 10, occurred_at: at(5) }),
    makeEvent({ event_type: 'experience_progress', view_id: 'v-mixed', experience_id: 'exp-b', watch_duration_seconds: 90, occurred_at: at(6) })
  ];
  const views = buildViews(events, { experiences: EXPERIENCES });
  assert.equal(views.length, 1);
  assert.equal(views[0].experience_id, 'exp-a');
  assert.equal(views[0].watch, 10);
});

test('average percent watched is per view, including low-watch views', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-full', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_progress', view_id: 'v-full', watch_duration_seconds: 100, position_seconds: 100, progress_percent: 100, occurred_at: at(50) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-none', occurred_at: at(60) })
  ];
  const overview = report(events).overview;
  assert.equal(overview.starts, 2);
  assert.equal(overview.average_watched_percent, 50);
  assert.equal(overview.average_progress_percent, 50);
  assert.equal(overview.completed_views, 1);
});

test('engagement counts every action, including unlike and unsave', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-eng', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_engagement', view_id: 'v-eng', engagement: { action: 'like' }, occurred_at: at(1) }),
    makeEvent({ event_type: 'experience_engagement', view_id: 'v-eng', engagement: { action: 'share' }, occurred_at: at(2) }),
    makeEvent({ event_type: 'experience_engagement', view_id: 'v-eng', engagement: { action: 'unlike' }, occurred_at: at(3) })
  ];
  const overview = report(events).overview;
  assert.equal(overview.engagement.total, 3);
  assert.deepEqual(overview.engagement.by_action, { like: 1, share: 1, unlike: 1 });
  assert.equal(overview.engagement.engaged_views, 1);
  assert.equal(overview.engagement.engagement_rate, 1);
});

test('playback errors and failure rates are counted per start', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-e1', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_error', view_id: 'v-e1', error: { type: 'buffer_stall', fatal: false }, occurred_at: at(1) }),
    makeEvent({ event_type: 'experience_error', view_id: 'v-e1', error: { type: 'network_error', code: '5xx', fatal: true }, occurred_at: at(2) }),

    makeEvent({ event_type: 'experience_started', view_id: 'v-e2', session_id: 's-2', occurred_at: at(3) }),
    makeEvent({ event_type: 'experience_error', view_id: 'v-e2', session_id: 's-2', error: { type: 'decode_error', fatal: true }, occurred_at: at(4) }),

    makeEvent({ event_type: 'experience_started', view_id: 'v-ok1', session_id: 's-3', occurred_at: at(5) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-ok2', session_id: 's-4', occurred_at: at(6) })
  ];
  const overview = report(events).overview;
  assert.equal(overview.starts, 4);
  assert.equal(overview.errors.total, 3);
  assert.equal(overview.errors.views_with_error, 2);
  assert.equal(overview.errors.fatal_views, 2);
  assert.equal(overview.errors.failure_rate, 0.5);
  assert.equal(overview.errors.error_rate, 0.75);
  assert.equal(overview.errors.error_view_rate, 0.5);
  const byType = new Map(overview.errors.by_type.map((row) => [row.type, row]));
  assert.equal(byType.get('network_error').fatal_count, 1);
  assert.equal(byType.get('buffer_stall').fatal_count, 0);
});

test('range and platform filters only include in-range views', () => {
  const old = new Date(NOW.getTime() - 40 * 24 * 60 * 60 * 1000).toISOString();
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-old', occurred_at: old }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-new-web', device_platform: 'web', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-new-android', session_id: 's-2', device_platform: 'android', occurred_at: at(1) })
  ];
  const last30 = report(events, { range: '30d' });
  assert.equal(last30.view_count, 3);
  assert.equal(last30.views_in_range, 2);
  assert.equal(last30.overview.starts, 2);

  const android = report(events, { range: '30d', platform: 'android' });
  assert.equal(android.overview.starts, 1);
  assert.equal(android.filters.platform, 'android');
  assert.equal(android.platforms.length, 1);
  assert.equal(android.platforms[0].platform, 'android');
});

test('daily rows add up to the overview', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-d1', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-d2', session_id: 's-2', occurred_at: at(60) })
  ];
  const built = report(events);
  const dailyStarts = built.daily.reduce((sum, row) => sum + row.starts, 0);
  assert.equal(dailyStarts, built.overview.starts);
  assert.equal(built.experiences[0].starts, 2);
  assert.equal(built.experiences[0].title, 'Experience A');
});

test('per-experience rows carry their own averages and completion rate', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-x1', experience_id: 'exp-a', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_progress', view_id: 'v-x1', experience_id: 'exp-a', watch_duration_seconds: 100, position_seconds: 100, progress_percent: 100, occurred_at: at(10) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-x2', experience_id: 'exp-b', session_id: 's-2', occurred_at: at(20) }),
    makeEvent({ event_type: 'experience_progress', view_id: 'v-x2', experience_id: 'exp-b', session_id: 's-2', watch_duration_seconds: 30, position_seconds: 30, progress_percent: 50, occurred_at: at(30) })
  ];
  const built = report(events);
  const expA = built.experiences.find((row) => row.experience_id === 'exp-a');
  const expB = built.experiences.find((row) => row.experience_id === 'exp-b');
  assert.equal(expA.starts, 1);
  assert.equal(expA.completed_views, 1);
  assert.equal(expA.average_watched_percent, 100);
  assert.equal(expB.starts, 1);
  assert.equal(expB.completed_views, 0);
  assert.equal(expB.average_watched_percent, 50);
  assert.equal(built.experiences.length, 2);
});

test('CSV export includes one row per Experience', () => {
  const events = [makeEvent({ event_type: 'experience_started', occurred_at: at(0) })];
  const csv = reportToCsv(report(events));
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 3); // header + exp-a + exp-b
  assert.match(lines[0], /experience_id,title,duration_seconds,starts/);
  assert.match(csv, /Experience A/);
});

test('empty input yields zeroed metrics instead of NaN', () => {
  const built = report([]);
  assert.equal(built.overview.starts, 0);
  assert.equal(built.overview.completion_rate, 0);
  assert.equal(built.overview.average_watch_seconds, 0);
  assert.equal(built.overview.average_watched_percent, 0);
  assert.equal(built.overview.errors.failure_rate, 0);
  assert.ok(built.daily.length >= 1);
});

test('the funnel counts watched-time reach, so a seek to the end does not inflate it', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-f100', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_progress', view_id: 'v-f100', watch_duration_seconds: 100, position_seconds: 100, progress_percent: 100, occurred_at: at(5) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-f50', session_id: 's-2', occurred_at: at(10) }),
    makeEvent({ event_type: 'experience_progress', view_id: 'v-f50', session_id: 's-2', watch_duration_seconds: 50, position_seconds: 60, progress_percent: 60, occurred_at: at(15) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-f20', session_id: 's-3', occurred_at: at(20) }),
    makeEvent({ event_type: 'experience_progress', view_id: 'v-f20', session_id: 's-3', watch_duration_seconds: 20, position_seconds: 20, progress_percent: 20, occurred_at: at(25) }),
    // Scrubbed to the end after watching 10%: progress is 100 but reach is 10.
    makeEvent({ event_type: 'experience_started', view_id: 'v-fseek', session_id: 's-4', occurred_at: at(30) }),
    makeEvent({ event_type: 'experience_progress', view_id: 'v-fseek', session_id: 's-4', watch_duration_seconds: 10, position_seconds: 100, progress_percent: 100, occurred_at: at(35) })
  ];
  const funnel = report(events).funnel;
  const byThreshold = new Map(funnel.map((row) => [row.threshold, row]));
  assert.equal(byThreshold.get(25).views, 2); // 100% and 50%
  assert.equal(byThreshold.get(50).views, 2);
  assert.equal(byThreshold.get(75).views, 1);
  assert.equal(byThreshold.get(95).views, 1);
  assert.equal(byThreshold.get(25).percent, 50);
});

test('abandoned views need no terminal event and enough idle time; opened views never played', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-abandoned', session_id: 's-old', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_progress', view_id: 'v-abandoned', session_id: 's-old', watch_duration_seconds: 5, position_seconds: 5, occurred_at: at(5) }),

    makeEvent({ event_type: 'experience_started', view_id: 'v-done', session_id: 's-done', occurred_at: at(10) }),
    makeEvent({ event_type: 'experience_completed', view_id: 'v-done', session_id: 's-done', watch_duration_seconds: 100, position_seconds: 100, progress_percent: 100, occurred_at: at(20) }),

    makeEvent({ event_type: 'experience_started', view_id: 'v-skipped', session_id: 's-skip', occurred_at: at(30) }),
    makeEvent({ event_type: 'experience_skipped', view_id: 'v-skipped', session_id: 's-skip', reason: 'viewer_switched_experience', occurred_at: at(31) }),

    makeEvent({ event_type: 'experience_started', view_id: 'v-recent', session_id: 's-recent', occurred_at: new Date(NOW.getTime() - 60_000).toISOString() }),

    makeEvent({ event_type: 'experience_started', view_id: 'v-opened', session_id: 's-opened', occurred_at: at(40) })
  ];
  const built = report(events);
  const byId = new Map(buildViews(events, { experiences: EXPERIENCES, now: NOW }).map((view) => [view.view_id, view]));

  assert.equal(byId.get('v-abandoned').abandoned, true);
  assert.equal(byId.get('v-done').abandoned, false);
  assert.equal(byId.get('v-skipped').abandoned, false);
  assert.equal(byId.get('v-recent').abandoned, false);
  assert.equal(byId.get('v-opened').opened_never_played, true);
  assert.equal(byId.get('v-abandoned').opened_never_played, false);

  assert.equal(built.overview.abandoned_views, 2); // abandoned + opened
  assert.equal(built.overview.opened_never_played, 3); // skipped, recent and opened had no watch time
  assert.equal(built.overview.abandoned_percent, 40);
});

test('quality metrics use median/p90 watch time and cumulative startup/stall facts', () => {
  const events = [];
  const watches = [10, 20, 30, 40, 100];
  watches.forEach((watch, index) => {
    const viewId = `v-q${index}`;
    events.push(makeEvent({
      event_type: 'experience_started',
      view_id: viewId,
      session_id: `s-q${index}`,
      time_to_first_play_ms: 100 * (index + 1),
      occurred_at: at(index * 10)
    }));
    events.push(makeEvent({
      event_type: 'experience_progress',
      view_id: viewId,
      session_id: `s-q${index}`,
      watch_duration_seconds: watch,
      position_seconds: watch,
      progress_percent: watch,
      stall_count: index < 2 ? index + 1 : 0,
      buffering_seconds: index < 2 ? 0.5 * (index + 1) : 0,
      occurred_at: at(index * 10 + 5)
    }));
  });
  const quality = report(events).overview.quality;
  assert.equal(quality.median_watch_seconds, 30);
  assert.equal(quality.p90_watch_seconds, 100);
  assert.equal(quality.average_startup_ms, 300);
  assert.equal(quality.startup_views, 5);
  assert.equal(quality.stall_views, 2);
  assert.equal(quality.stall_rate, 0.4);
  assert.equal(quality.total_stalls, 3);
  assert.equal(quality.total_buffering_seconds, 1.5);
});

test('music-enabled views are compared with music-disabled views and can be filtered', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-m1', session_id: 's-m1', music_enabled: true, occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_completed', view_id: 'v-m1', session_id: 's-m1', music_enabled: true, watch_duration_seconds: 100, position_seconds: 100, progress_percent: 100, occurred_at: at(10) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-m2', session_id: 's-m2', music_enabled: true, occurred_at: at(20) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-m3', session_id: 's-m3', music_enabled: false, occurred_at: at(30) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-m4', session_id: 's-m4', occurred_at: at(40) })
  ];
  const built = report(events);
  assert.equal(built.overview.music.enabled.starts, 2);
  assert.equal(built.overview.music.enabled.completed_views, 1);
  assert.equal(built.overview.music.enabled.completion_percent, 50);
  assert.equal(built.overview.music.disabled.starts, 1);
  assert.equal(built.overview.music.unknown.starts, 1);

  assert.equal(report(events, { music: 'on' }).overview.starts, 2);
  assert.equal(report(events, { music: 'off' }).overview.starts, 1);
  assert.equal(report(events, { music: 'unknown' }).overview.starts, 1);
  assert.equal(report(events, { music: 'on' }).filters.music, 'on');
});

test('category, place and destination filters use catalogue metadata', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-a', experience_id: 'exp-a', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-b', experience_id: 'exp-b', session_id: 's-b', occurred_at: at(10) })
  ];
  assert.equal(report(events, { category: 'cat-a' }).overview.starts, 1);
  assert.equal(report(events, { place: 'place-b' }).overview.starts, 1);
  assert.equal(report(events, { destination: 'dest-a' }).overview.starts, 1);
  assert.equal(report(events, { category: 'cat-a', platform: 'web' }).overview.starts, 1);
  assert.equal(report(events, { category: 'missing' }).overview.starts, 0);

  const built = report(events);
  assert.deepEqual(built.filter_options.categories, ['cat-a', 'cat-b']);
  assert.deepEqual(built.filter_options.places, ['place-a', 'place-b']);
  assert.deepEqual(built.filter_options.destinations, ['dest-a', 'dest-b']);
});

test('a swept view is closed by an inactivity skip and stays abandoned', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-swept', session_id: 's-swept', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_progress', view_id: 'v-swept', session_id: 's-swept', watch_duration_seconds: 5, position_seconds: 5, occurred_at: at(5) }),
    makeEvent({ event_type: 'experience_skipped', view_id: 'v-swept', session_id: 's-swept', reason: 'inactivity', occurred_at: at(6) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-manual-skip', session_id: 's-manual', occurred_at: at(10) }),
    makeEvent({ event_type: 'experience_skipped', view_id: 'v-manual-skip', session_id: 's-manual', reason: 'viewer_switched_experience', occurred_at: at(11) })
  ];
  const byId = new Map(buildViews(events, { experiences: EXPERIENCES, now: NOW }).map((view) => [view.view_id, view]));
  assert.equal(byId.get('v-swept').abandoned, true);
  assert.equal(byId.get('v-swept').abandoned_closed, true);
  assert.equal(byId.get('v-manual-skip').abandoned, false);
  assert.equal(byId.get('v-manual-skip').abandoned_closed, false);
  assert.equal(report(events).overview.abandoned_views, 1);
  assert.equal(report(events).overview.abandoned_closed_views, 1);
});

test('category, place and destination comparison rows aggregate the filtered views', () => {
  const events = [
    makeEvent({ event_type: 'experience_started', view_id: 'v-dim-a', experience_id: 'exp-a', occurred_at: at(0) }),
    makeEvent({ event_type: 'experience_started', view_id: 'v-dim-b', experience_id: 'exp-b', session_id: 's-dim-b', occurred_at: at(10) })
  ];
  const built = report(events);
  assert.deepEqual(built.categories.map((row) => [row.id, row.starts]), [['cat-a', 1], ['cat-b', 1]]);
  assert.deepEqual(built.places.map((row) => row.id), ['place-a', 'place-b']);
  assert.deepEqual(built.destinations.map((row) => row.id), ['dest-a', 'dest-b']);
  assert.equal(built.categories[0].completion_percent, 0);

  const filtered = report(events, { category: 'cat-a' });
  assert.deepEqual(filtered.categories.map((row) => row.id), ['cat-a']);
  assert.equal(filtered.categories[0].starts, 1);
});

test('a creator report is strictly isolated to that videographer', () => {
  const events = [
    makeEvent({ view_id: 'v-creator-a', experience_id: 'exp-a', occurred_at: at(0) }),
    makeEvent({
      view_id: 'v-creator-a',
      experience_id: 'exp-a',
      event_type: 'experience_completed',
      occurred_at: at(10)
    }),
    makeEvent({ view_id: 'v-creator-b', experience_id: 'exp-b', occurred_at: at(0) }),
    makeEvent({
      view_id: 'v-creator-b',
      experience_id: 'exp-b',
      event_type: 'experience_engagement',
      engagement: { action: 'like' },
      occurred_at: at(5)
    })
  ];

  const creatorA = report(events, { videographerId: 'vid-a' });
  assert.equal(creatorA.filters.videographer_id, 'vid-a');
  assert.equal(creatorA.overview.starts, 1);
  assert.equal(creatorA.overview.engagement.total, 0, 'Creator B engagement leaked into Creator A');
  assert.deepEqual(creatorA.experiences.map((row) => row.experience_id), ['exp-a']);
  assert.equal(creatorA.event_count, 2, 'event_count must count only scoped events');
  assert.equal(creatorA.views_in_range, 1);
  assert.equal(creatorA.overview.total_watch_seconds, 0);
  assert.equal(creatorA.filter_options.categories.includes('cat-b'), false);

  const csv = reportToCsv(creatorA);
  assert.match(csv, /exp-a/);
  assert.equal(csv.includes('exp-b'), false, 'Creator B Experience leaked into the CSV');

  const creatorB = report(events, { videographerId: 'vid-b' });
  assert.equal(creatorB.overview.starts, 1);
  assert.equal(creatorB.overview.engagement.by_action.like, 1);
  assert.deepEqual(creatorB.experiences.map((row) => row.experience_id), ['exp-b']);

  const literalAll = report(events, { videographerId: 'all' });
  assert.equal(literalAll.overview.starts, 0, '"all" must not widen a creator scope');
  assert.equal(literalAll.event_count, 0);

  const unknown = report(events, { videographerId: 'vid-nobody' });
  assert.equal(unknown.overview.starts, 0);
  assert.equal(unknown.event_count, 0);
  assert.equal(unknown.overview.engagement.total, 0);
  assert.deepEqual(unknown.experiences, []);
  assert.deepEqual(unknown.filter_options.categories, []);
});
