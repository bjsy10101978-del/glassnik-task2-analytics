// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCollector } from '../src/server/server.js';
import { buildReport } from '../src/shared/metrics.js';

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'glassnik-server-'));
const eventsFile = path.join(dataDir, 'events.ndjson');
const collector = await createCollector({
  dataDir,
  autoSeed: false,
  allowAdmin: true,
  quiet: true
});
const { url } = await collector.listen({ port: 0 });

test.after(async () => {
  await collector.close();
  await fs.rm(dataDir, { recursive: true, force: true });
});

const experienceId = 'exp-tokyo-ramen-run';
const viewId = 'view-http-1';
const nowIso = new Date().toISOString();

const batch = [
  {
    event_type: 'experience_started',
    event_id: 'http-evt-1',
    session_id: 'http-session-1',
    viewer_id: 'http-viewer-1',
    experience_id: experienceId,
    view_id: viewId,
    device_platform: 'web',
    video_duration_seconds: 10,
    occurred_at: nowIso,
    // Deliberately smuggled private data; the collector must strip it.
    full_name: 'Ada Lovelace',
    email: 'ada@example.com',
    ip_address: '203.0.113.9',
    latitude: 51.5072,
    device_serial: 'SN-42'
  },
  {
    event_type: 'experience_progress',
    event_id: 'http-evt-2',
    session_id: 'http-session-1',
    viewer_id: 'http-viewer-1',
    experience_id: experienceId,
    view_id: viewId,
    device_platform: 'web',
    video_duration_seconds: 10,
    watch_duration_seconds: 4,
    position_seconds: 4,
    occurred_at: nowIso
  }
];

/** @param {string} route @param {RequestInit} [init] */
function request(route, init) {
  return fetch(`${url}${route}`, init);
}

/** @param {string} route @param {unknown} body */
function post(route, body) {
  return request(route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

test('health reports an empty, ready collector', async () => {
  const response = await request('/api/health');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.events, 0);
  assert.equal(body.schema_version, 1);
  assert.equal(body.max_batch_events, 200);
});

test('a batch is accepted, stored and counted', async () => {
  const response = await post('/api/events', { events: batch });
  const body = await response.json();
  assert.equal(response.status, 202);
  assert.equal(body.ok, true);
  assert.equal(body.received, 2);
  assert.equal(body.accepted, 2);
  assert.equal(body.duplicates, 0);
  assert.equal(body.rejected, 0);

  const health = await (await request('/api/health')).json();
  assert.equal(health.events, 2);

  const stored = (await fs.readFile(eventsFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(stored.length, 2);
  assert.equal(stored[0].event_type, 'experience_started');
  assert.equal(stored[0].occurred_date, stored[0].occurred_at.slice(0, 10));
  assert.equal(typeof stored[0].received_at, 'string');
});

test('private data is stripped before it reaches disk and the report', async () => {
  const raw = await fs.readFile(eventsFile, 'utf8');
  for (const secret of ['Ada Lovelace', 'ada@example.com', '203.0.113.9', 'SN-42', '51.5072']) {
    assert.equal(raw.includes(secret), false, `${secret} was persisted`);
  }
  const report = await (await request('/api/report?range=30d')).json();
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes('ada@example.com'), false);
  assert.equal(serialized.includes('Lovelace'), false);
  for (const event of report.recent) {
    assert.equal(Object.hasOwn(event, 'email'), false);
    assert.equal(Object.hasOwn(event, 'ip_address'), false);
  }
  assert.ok(report.recent.some((event) => event.event_type === 'experience_started'));
});

test('retrying the same batch is deduplicated by event_id', async () => {
  const response = await post('/api/events', batch);
  const body = await response.json();
  assert.equal(response.status, 202);
  assert.equal(body.accepted, 0);
  assert.equal(body.duplicates, 2);
  const health = await (await request('/api/health')).json();
  assert.equal(health.events, 2);
});

test('the report applies the view and watch-time rules', async () => {
  const report = await (await request('/api/report?range=30d')).json();
  assert.equal(report.overview.starts, 1);
  assert.equal(report.overview.completed_views, 0);
  // Maximum cumulative watch time, not the sum of heartbeats or a cue jump.
  assert.equal(report.overview.total_watch_seconds, 4);
  assert.equal(report.overview.average_watch_seconds, 4);
  assert.equal(report.overview.average_watched_percent, 40);
  assert.equal(report.overview.replays, 0);
  assert.equal(report.daily.reduce((sum, row) => sum + row.starts, 0), 1);
  assert.ok(report.experiences.some((row) => row.experience_id === experienceId));
});

test('invalid event types are rejected without failing the whole batch', async () => {
  const response = await post('/api/events', {
    events: [
      { event_type: 'not_a_real_event', session_id: 'http-session-2' },
      { ...batch[0], event_id: 'http-evt-3', session_id: 'http-session-2', view_id: 'view-http-2' }
    ]
  });
  const body = await response.json();
  assert.equal(response.status, 202);
  assert.equal(body.accepted, 1);
  assert.equal(body.rejected, 1);
  assert.ok(body.rejected_reasons.length >= 1);
});

test('an entirely invalid batch is a 422', async () => {
  const response = await post('/api/events', {
    events: [{ event_type: 'still_not_real', session_id: 'http-session-3' }]
  });
  assert.equal(response.status, 422);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.accepted, 0);
  assert.equal(body.rejected, 1);
});

test('oversized batches and malformed JSON are rejected', async () => {
  const tooMany = {
    events: Array.from({ length: 201 }, (_unused, index) => ({
      ...batch[0],
      event_id: `bulk-${index}`,
      view_id: `bulk-view-${index}`
    }))
  };
  const response = await post('/api/events', tooMany);
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /at most 200/);

  const malformed = await request('/api/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not json'
  });
  assert.equal(malformed.status, 400);

  const wrongType = await request('/api/events', {
    method: 'POST',
    headers: { 'Content-Type': 'text/csv' },
    body: 'nope'
  });
  assert.equal(wrongType.status, 415);
});

test('the report applies category and music filters from the query string', async () => {
  const dining = await (await request('/api/report?range=30d&category=dining')).json();
  assert.equal(dining.filters.category, 'dining');
  assert.equal(dining.overview.starts, 2); // the valid retry event is a second Tokyo view

  const walking = await (await request('/api/report?range=30d&category=walking')).json();
  assert.equal(walking.overview.starts, 0);

  const unknownMusic = await (await request('/api/report?range=30d&music=unknown')).json();
  assert.equal(unknownMusic.filters.music, 'unknown');
  assert.equal(unknownMusic.overview.starts, 2);

  const unknownMusicOn = await (await request('/api/report?range=30d&music=on')).json();
  assert.equal(unknownMusicOn.overview.starts, 0);
});

test('the report is available as CSV', async () => {
  const response = await request('/api/report?range=all&format=csv');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/csv/);
  const csv = await response.text();
  const lines = csv.trim().split('\n');
  assert.match(lines[0], /^experience_id,title,duration_seconds,starts/);
  assert.ok(lines.length >= 2);
});

test('the player page is served', async () => {
  const response = await request('/player');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/html/);
  const html = await response.text();
  assert.match(html, /\/src\/client\/index\.js/);
  assert.match(html, /attachVideo/);
});

test('the experiences catalogue is served', async () => {
  const body = await (await request('/api/experiences')).json();
  assert.ok(Array.isArray(body.experiences));
  assert.ok(body.experiences.some((experience) => experience.id === experienceId));
  for (const experience of body.experiences) {
    assert.match(experience.videographer_id ?? '', /^[A-Za-z0-9._:-]+$/);
    assert.ok(experience.creator_label, `${experience.id} has no creator_label`);
  }
});

test('admin reset and seed work when admin is enabled', async () => {
  const reset = await post('/api/admin/reset', {});
  assert.equal(reset.status, 200);
  assert.equal((await (await request('/api/health')).json()).events, 0);

  const seed = await post('/api/admin/seed', { sessions: 3, reset: true });
  const body = await seed.json();
  assert.equal(seed.status, 200);
  assert.ok(body.generated > 0);
  assert.ok(body.accepted > 0);
  assert.ok((await (await request('/api/health')).json()).events > 0);
});

test('admin endpoints can be disabled', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'glassnik-admin-'));
  const locked = await createCollector({ dataDir: dir, autoSeed: false, allowAdmin: false, quiet: true });
  const lockedUrl = await locked.listen({ port: 0 });
  try {
    const response = await fetch(`${lockedUrl.url}/api/admin/reset`, { method: 'POST' });
    assert.equal(response.status, 403);
    const health = await (await fetch(`${lockedUrl.url}/api/health`)).json();
    assert.equal(health.admin_enabled, false);
  } finally {
    await locked.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('the collector closes stale views after inactivity', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'glassnik-sweep-'));
  const sweeper = await createCollector({
    dataDir: dir,
    autoSeed: false,
    allowAdmin: false,
    quiet: true,
    abandonAfterMs: 50,
    sweepIntervalMs: 25
  });
  const sweeperUrl = await sweeper.listen({ port: 0 });
  try {
    const response = await fetch(`${sweeperUrl.url}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event_type: 'experience_started',
        event_id: 'sweep-evt-1',
        session_id: 'sweep-session',
        viewer_id: 'sweep-viewer',
        experience_id: 'exp-tokyo-ramen-run',
        view_id: 'sweep-view',
        device_platform: 'web',
        video_duration_seconds: 10,
        occurred_at: new Date(Date.now() - 60_000).toISOString()
      })
    });
    assert.equal(response.status, 202);

    await new Promise((resolve) => setTimeout(resolve, 150));

    const report = await (await fetch(`${sweeperUrl.url}/api/report?range=all`)).json();
    assert.equal(report.overview.starts, 1);
    assert.equal(report.overview.abandoned_views, 1);
    assert.equal(report.overview.abandoned_closed_views, 1);
    const swept = report.recent.find((event) => event.event_type === 'experience_skipped');
    assert.ok(swept, 'expected a terminal inactivity event');
    assert.equal(swept.reason, 'inactivity');

    const health = await (await fetch(`${sweeperUrl.url}/api/health`)).json();
    assert.ok(health.swept_views >= 1);
    assert.equal(health.abandon_after_seconds, 0); // rounded from 50 ms

    const stored = (await fs.readFile(path.join(dir, 'events.ndjson'), 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(stored.length, 2);
    assert.equal(stored[1].event_type, 'experience_skipped');
    assert.equal(stored[1].reason, 'inactivity');
    assert.equal(stored[1].view_id, 'sweep-view');

    await new Promise((resolve) => setTimeout(resolve, 100));
    const after = await (await fetch(`${sweeperUrl.url}/api/report?range=all`)).json();
    assert.equal(after.event_count, 2, 'a closed view should not be swept twice');
  } finally {
    await sweeper.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a completion that races the sweeper is never counted as abandoned', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'glassnik-sweep-race-'));
  const racer = await createCollector({
    dataDir: dir,
    autoSeed: false,
    allowAdmin: false,
    quiet: true,
    abandonAfterMs: 60_000,
    sweepIntervalMs: 0 // sweep manually so the interleaving is deterministic
  });
  await racer.listen({ port: 0 });
  const staleStartedAt = new Date(Date.now() - 5 * 60_000).toISOString();
  /** @param {string} eventId @param {string} viewId */
  const started = (eventId, viewId) => ({
    event_type: 'experience_started',
    event_id: eventId,
    session_id: `race-session-${viewId}`,
    viewer_id: `race-viewer-${viewId}`,
    experience_id: 'exp-tokyo-ramen-run',
    view_id: viewId,
    device_platform: 'web',
    video_duration_seconds: 10,
    occurred_at: staleStartedAt
  });
  /** @param {string} eventId @param {string} viewId */
  const completed = (eventId, viewId) => ({
    event_type: 'experience_completed',
    event_id: eventId,
    session_id: `race-session-${viewId}`,
    viewer_id: `race-viewer-${viewId}`,
    experience_id: 'exp-tokyo-ramen-run',
    view_id: viewId,
    device_platform: 'web',
    video_duration_seconds: 10,
    watch_duration_seconds: 10,
    position_seconds: 10,
    progress_percent: 100,
    occurred_at: new Date().toISOString()
  });

  try {
    await racer.ingest({ events: [started('race-start-1', 'race-view-1')] });

    // The completion is queued but not yet on disk when the sweeper takes its
    // first snapshot; the closure must not overtake it.
    const pendingCompletion = racer.ingest({ events: [completed('race-complete-1', 'race-view-1')] });
    const firstSweep = await racer.sweepStaleViews();
    await pendingCompletion;
    assert.equal(firstSweep.swept, 0);

    // A completion that arrives only after the closure was written still
    // settles the view: completion wins over the stale terminal event.
    await racer.ingest({ events: [started('race-start-2', 'race-view-2')] });
    assert.equal((await racer.sweepStaleViews()).swept, 1);
    await racer.ingest({ events: [completed('race-complete-2', 'race-view-2')] });

    const report = buildReport(racer.store.snapshot(), {
      experiences: racer.experiences,
      range: 'all',
      now: new Date()
    });
    assert.equal(report.overview.starts, 2);
    assert.equal(report.overview.completed_views, 2);
    assert.equal(report.overview.abandoned_views, 0);
    assert.equal(report.overview.abandoned_closed_views, 0);
    assert.equal(
      racer.store.snapshot().filter((event) => event.reason === 'inactivity').length,
      1,
      'only the view without a completion should be closed'
    );
  } finally {
    await racer.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('startup closes stale views immediately and a restart closes nothing more', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'glassnik-startup-sweep-'));
  const staleStart = {
    event_type: 'experience_started',
    event_id: 'startup-sweep-evt-1',
    session_id: 'startup-sweep-session',
    viewer_id: 'startup-sweep-viewer',
    experience_id: 'exp-tokyo-ramen-run',
    view_id: 'startup-sweep-view',
    device_platform: 'web',
    video_duration_seconds: 10,
    occurred_at: new Date(Date.now() - 5 * 60_000).toISOString()
  };
  await fs.writeFile(path.join(dir, 'events.ndjson'), `${JSON.stringify(staleStart)}\n`, 'utf8');

  const options = {
    dataDir: dir,
    autoSeed: false,
    allowAdmin: false,
    quiet: true,
    abandonAfterMs: 60_000,
    sweepIntervalMs: 60_000 // startup sweep only; the interval never fires here
  };

  const first = await createCollector(options);
  const firstUrl = await first.listen({ port: 0 });
  try {
    // No sleep and no manual sweep: the closure happens inside createCollector.
    const health = await (await fetch(`${firstUrl.url}/api/health`)).json();
    assert.equal(health.events, 2);
    assert.equal(health.swept_views, 1);
    const report = await (await fetch(`${firstUrl.url}/api/report?range=all`)).json();
    assert.equal(report.overview.starts, 1);
    assert.equal(report.overview.abandoned_closed_views, 1);
  } finally {
    await first.close();
  }

  const second = await createCollector(options);
  const secondUrl = await second.listen({ port: 0 });
  try {
    const health = await (await fetch(`${secondUrl.url}/api/health`)).json();
    assert.equal(health.events, 2);
    assert.equal(health.swept_views, 0, 'a restart must not sweep an already closed view');
    const stored = (await fs.readFile(path.join(dir, 'events.ndjson'), 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(stored.length, 2);
    assert.equal(stored[1].event_type, 'experience_skipped');
    assert.equal(stored[1].reason, 'inactivity');
  } finally {
    await second.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('unknown routes return JSON 404s', async () => {
  const response = await request('/api/nope');
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error, 'Not found.');
});

test('the dashboard page is served', async () => {
  const response = await request('/dashboard');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/html/);
  const html = await response.text();
  assert.match(html, /\/api\/report/);
  assert.match(html, /data-range/);
});

test('every catalogue poster is served as SVG', async () => {
  const body = await (await request('/api/experiences')).json();
  assert.ok(body.experiences.length >= 7);
  for (const experience of body.experiences) {
    assert.match(experience.poster_url, /^\/assets\/posters\/[a-z-]+\.svg$/);
    const response = await request(experience.poster_url);
    assert.equal(response.status, 200, `${experience.poster_url} returned ${response.status}`);
    assert.match(response.headers.get('content-type') ?? '', /image\/svg\+xml/);
    assert.match(await response.text(), /<svg/);
  }
});

test('the creator page is served and creator reports are strictly scoped', async () => {
  const page = await request('/creator');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  assert.match(await page.text(), /\/api\/creator\/report/);

  const missing = await request('/api/creator/report?range=all');
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).error, /videographer_id/);

  // The verified header must win over a conflicting query value.
  const viaHeader = await request('/api/creator/report?range=all&videographer_id=vid-creator-02', {
    headers: { 'x-videographer-id': 'vid-creator-01' }
  });
  assert.equal(viaHeader.status, 200);
  assert.equal((await viaHeader.json()).filters.videographer_id, 'vid-creator-01');

  const creatorA = await (await request('/api/creator/report?range=all&videographer_id=vid-creator-01')).json();
  assert.equal(creatorA.filters.videographer_id, 'vid-creator-01');
  const creatorAExperiences = new Set(['exp-tokyo-ramen-run', 'exp-kyoto-river-walk', 'exp-broken-stream-test']);
  assert.ok(creatorA.experiences.every((row) => creatorAExperiences.has(row.experience_id)));
  assert.ok(creatorA.recent.every((event) => creatorAExperiences.has(event.experience_id)));
  assert.equal(
    creatorA.experiences.some((row) => row.experience_id === 'exp-bangkok-flower-market'),
    false,
    'Creator B Experience leaked into Creator A'
  );

  const platform = await (await request('/api/report?range=all')).json();
  assert.ok(creatorA.overview.starts <= platform.overview.starts);
  assert.ok(creatorA.event_count < platform.event_count, 'creator event_count must not be the platform total');

  const csv = await (await request('/api/creator/report?range=all&videographer_id=vid-creator-02&format=csv')).text();
  assert.match(csv, /^experience_id,title/);
  assert.equal(csv.includes('exp-tokyo-ramen-run'), false);

  const unknown = await (await request('/api/creator/report?range=all&videographer_id=vid-nobody')).json();
  assert.equal(unknown.overview.starts, 0);
  assert.equal(unknown.event_count, 0);
  assert.deepEqual(unknown.experiences, []);

  const literalAll = await (await request('/api/creator/report?range=all&videographer_id=all')).json();
  assert.equal(literalAll.overview.starts, 0, '"all" must not return platform-wide totals');
  assert.equal(literalAll.event_count, 0);

  const malformed = await request('/api/creator/report?range=all&videographer_id=not%20opaque');
  assert.equal(malformed.status, 400);
});

test('admin sweep closes stale views on demand and respects ALLOW_ADMIN', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'glassnik-sweep-admin-'));
  const admin = await createCollector({
    dataDir: dir,
    autoSeed: false,
    allowAdmin: true,
    quiet: true,
    abandonAfterMs: 1_000,
    sweepIntervalMs: 0 // the POST must be the only sweep
  });
  const adminUrl = await admin.listen({ port: 0 });
  try {
    await admin.ingest({
      events: [{
        event_type: 'experience_started',
        event_id: 'admin-sweep-evt-1',
        session_id: 'admin-sweep-session',
        viewer_id: 'admin-sweep-viewer',
        experience_id: 'exp-tokyo-ramen-run',
        view_id: 'admin-sweep-view',
        device_platform: 'web',
        video_duration_seconds: 10,
        occurred_at: new Date(Date.now() - 5 * 60_000).toISOString()
      }]
    });
    const response = await fetch(`${adminUrl.url}/api/admin/sweep`, { method: 'POST' });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.swept, 1);
    assert.equal(body.events, 2);
    assert.equal(typeof body.last_swept_at, 'string');
  } finally {
    await admin.close();
    await fs.rm(dir, { recursive: true, force: true });
  }

  const lockedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'glassnik-sweep-locked-'));
  const locked = await createCollector({
    dataDir: lockedDir,
    autoSeed: false,
    allowAdmin: false,
    quiet: true,
    sweepIntervalMs: 0
  });
  const lockedUrl = await locked.listen({ port: 0 });
  try {
    const response = await fetch(`${lockedUrl.url}/api/admin/sweep`, { method: 'POST' });
    assert.equal(response.status, 403);
  } finally {
    await locked.close();
    await fs.rm(lockedDir, { recursive: true, force: true });
  }
});
