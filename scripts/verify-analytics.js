#!/usr/bin/env node
// @ts-check
/**
 * Verify the analytics rules against the stored NDJSON data.
 *
 * Usage: npm run seed && npm run verify:analytics
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { EventStore } from '../src/server/store.js';
import { buildReport, buildViews, COMPLETION_PROGRESS_THRESHOLD, COMPLETION_WATCH_THRESHOLD } from '../src/shared/metrics.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');

const experiences = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'experiences.json'), 'utf8'));
const store = new EventStore({ filePath: path.join(DATA_DIR, 'events.ndjson') });
const load = await store.load();
const events = store.snapshot();

const failures = [];
/** @param {boolean} condition @param {string} message */
const check = (condition, message) => {
  if (!condition) failures.push(message);
};

check(events.length > 0, 'No events stored. Run `npm run seed` first.');
check(load.skipped === 0, `${load.skipped} stored lines were unreadable/duplicate.`);

const views = buildViews(events, { experiences });
const report = buildReport(events, { experiences, range: 'all', now: new Date() });

// 1 view = 1 view_id with an experience_started event.
const startedViewIds = new Set(
  events.filter((event) => event.event_type === 'experience_started').map((event) => event.view_id)
);
check(report.overview.starts === views.length, 'Overview starts differ from built views.');
check(views.length === startedViewIds.size, 'A view exists without exactly one started view id.');

// Watch time is a maximum, never a sum of heartbeats.
for (const view of views) {
  check(view.watch <= view.duration + 0.001, `View ${view.view_id} watched ${view.watch}s > duration ${view.duration}s.`);
  const maxHeartbeat = events
    .filter((event) => event.view_id === view.view_id && event.event_type === 'experience_progress')
    .reduce((max, event) => Math.max(max, event.watch_duration_seconds ?? 0), 0);
  check(
    view.watch + 0.001 >= maxHeartbeat,
    `View ${view.view_id} watch time ${view.watch}s is below its largest cumulative heartbeat ${maxHeartbeat}s.`
  );
}

// Completion rules: event, or >=95% progress AND >=90% watched.
for (const view of views) {
  if (!view.completed) continue;
  if (view.completion_basis === 'event') continue;
  check(
    view.progress >= COMPLETION_PROGRESS_THRESHOLD && view.watchedPercent >= COMPLETION_WATCH_THRESHOLD,
    `View ${view.view_id} completed below threshold (${view.progress}% progress, ${view.watchedPercent}% watched).`
  );
}
const seekViews = views.filter(
  (view) => view.progress >= COMPLETION_PROGRESS_THRESHOLD &&
    view.watchedPercent < COMPLETION_WATCH_THRESHOLD &&
    !view.completedEvent
);
check(
  seekViews.every((view) => view.completed === false),
  'A seek to the end without enough watch time was counted as completed.'
);

// Replays are extra views of the same Experience by the same viewer/session.
const groups = new Map();
for (const view of views) {
  const identity = view.viewer_id ?? view.session_id;
  const key = `${identity}|${view.experience_id}`;
  groups.set(key, (groups.get(key) ?? 0) + 1);
}
const expectedReplays = [...groups.values()].reduce((sum, count) => sum + Math.max(0, count - 1), 0);
check(report.overview.replays === expectedReplays, 'Replay count does not match extra views.');

// Errors and engagement are counted from events, and can never exceed starts.
check(report.overview.errors.views_with_error <= report.overview.starts, 'More views with errors than starts.');
check(report.overview.errors.fatal_views <= report.overview.starts, 'More failed views than starts.');
check(report.overview.engagement.total >= report.overview.engagement.engaged_views, 'Engagement totals are inconsistent.');

// Daily totals must add up to the overview.
const dailyStarts = report.daily.reduce((sum, row) => sum + row.starts, 0);
check(dailyStarts === report.overview.starts, `Daily starts ${dailyStarts} != overview ${report.overview.starts}.`);

// No private data may be stored.
const forbidden = /"(?:email|e_mail|full_name|first_name|last_name|phone|ip|ip_address|latitude|longitude|device_serial|user_agent|stack|stack_trace)"/;
const raw = JSON.stringify(events);
check(!forbidden.test(raw), 'Sensitive field names were found in the event log.');

console.log('\nGlassnik analytics verification');
console.log(`Events stored            ${String(events.length).padStart(14)}`);
console.log(`Views (starts)           ${String(report.overview.starts).padStart(14)}`);
console.log(`Completed views          ${String(report.overview.completed_views).padStart(14)}`);
console.log(`Completion rate          ${String(`${report.overview.completion_percent}%`).padStart(14)}`);
console.log(`Total watch time         ${String(`${report.overview.total_watch_seconds}s`).padStart(14)}`);
console.log(`Average view duration    ${String(`${report.overview.average_watch_seconds}s`).padStart(14)}`);
console.log(`Average % of Experience  ${String(`${report.overview.average_watched_percent}%`).padStart(14)}`);
console.log(`Replays                  ${String(report.overview.replays).padStart(14)}`);
console.log(`Engagement actions       ${String(report.overview.engagement.total).padStart(14)}`);
console.log(`Views with errors        ${String(report.overview.errors.views_with_error).padStart(14)}`);
console.log(`Failure rate             ${String(`${(report.overview.errors.failure_rate * 100).toFixed(1)}%`).padStart(14)}`);
console.log('\nPer Experience');
for (const row of report.experiences) {
  if (!row.starts) continue;
  console.log(
    `  ${row.title.padEnd(34)} starts ${String(row.starts).padStart(4)}` +
    `  completed ${String(row.completed_views).padStart(4)}` +
    `  avg ${String(`${row.average_watched_percent}%`).padStart(6)}` +
    `  replays ${String(row.replays).padStart(3)}` +
    `  errors ${String(row.errors.total).padStart(3)}`
  );
}

if (failures.length > 0) {
  console.error(`\n${failures.length} verification failure(s):`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log('\nAll analytics invariants passed.');
