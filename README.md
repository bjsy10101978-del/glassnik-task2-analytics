# Glassnik Video Analytics — Viewing Events System

A standalone Node.js prototype that records Glassnik Experience playback and
browsing events, stores them append-only on disk, and reports the viewing
metrics the internship task specifies.

- **Zero runtime dependencies** — only Node's standard library and browser APIs.
- **No build step** — native ES modules on both sides.
- **One process, one folder, one NDJSON file** — easy to run and inspect.
- Requires **Node.js ≥ 20.11** (verified on Node 22 and Node 26).

**Latest revision** adds the watched-time playback funnel, hardened
abandoned-view handling (completion-race protection plus a startup sweep),
buffering/startup quality metrics, music-on/off comparison,
category/place/destination filters and comparison tables, a creator-scoped
Videographer Insights module (`/creator`, `/api/creator/report`), Kazi's mobile
handover ([`docs/mobile-integration-kazi.md`](docs/mobile-integration-kazi.md)),
an OpenAPI 3.1 document ([`docs/openapi.yaml`](docs/openapi.yaml)) and an
evidence generator. Phase 1.1 added the dashboard, privacy hardening and CI. The
delta is listed in [§13](#13-what-changed-in-this-revision).

This README is the project handoff: architecture, event and metric rules, file
layout, commands, test steps, current limitations and suggested next work.
Deeper notes live in [`docs/integration.md`](docs/integration.md) and
[`docs/data-structures.md`](docs/data-structures.md). Mobile engineers should
start with [`docs/mobile-integration-kazi.md`](docs/mobile-integration-kazi.md);
the HTTP contract is also in [`docs/openapi.yaml`](docs/openapi.yaml).

---

## 1. Status

| Check | Result |
|---|---|
| `npm test` | **129 / 129 pass** (9 test files) |
| `npm run check` | exit 0 (`node --check` on every source file) |
| `npm run seed` twice | byte-identical output (deterministic) |
| `npm run verify:analytics` | all invariants pass on the seeded dataset |
| Browser session (Chromium) | player served, started → progress → completed; background pause recorded with `reason=background` |
| Dashboard (Chromium) | 12 KPI cards, funnel, category/place/destination comparison tables, music and quality panels, 7d/30d/all plus platform/category/place/destination/music filters, SVG charts, Experience and funnel tables, CSV link; no console errors |

Seeded dataset at a glance: **284 events, 44 views, 15 completed (34.1 %),
180.9 s total watch, 4.1 s average view, 3.5 s median / 9.6 s p90, 51.8 %
average watched, 12 replays, 32 engagement actions, 10 views with errors
(11.4 % failure), 1,108 ms average startup, 13 stalled views (29.5 %)**.
The collector sweeps once at startup and then once a minute, so views left
stale by the seed or by a previous process gain one `experience_skipped`
(`reason=inactivity`) event each; the raw seed itself is still the deterministic
284-event file used by `verify:analytics`.

What is intentionally *not* here is listed in [§10 Known limitations](#10-known-limitations).

---

## 2. Quick start

```bash
git clone https://github.com/bjsy10101978-del/glassnik-task2-analytics.git
cd glassnik-task2-analytics

npm test                 # 129 tests, no install needed
npm run seed             # deterministic demo events
npm run verify:analytics # assert the metric rules
npm start                # collector on http://127.0.0.1:4173
```

Then open:

- `http://127.0.0.1:4173/` — status page
- `http://127.0.0.1:4173/player` — minimal player with a live event log
- `http://127.0.0.1:4173/dashboard` — KPI dashboard with filters and charts
- `http://127.0.0.1:4173/api/report?range=30d` — JSON report
- `http://127.0.0.1:4173/api/report?format=csv` — per-Experience CSV

There is no `npm install` step; the project has no dependencies and no
`node_modules`.

---

## 3. Architecture

```
Browser page
  <video>
    │  play / playing / pause / ended / timeupdate / seeking /
    │  waiting / error / loadedmetadata / durationchange
    ▼
ExperienceTracker            src/client/index.js
  • one view_id per playback of one Experience
  • rerender / loop / rapid-switch dedupe guards
  • progress throttling (5 % or 15 s)
  • privacy-normalises every event before queueing
    ▼
EventQueue                   src/client/event-queue.js
  • 20 events / 8 s by default
  • localStorage persistence, retry with backoff
  • sendBeacon on pagehide / hidden, fetch keepalive otherwise
    │  POST /api/events  { events: [...] }
    ▼
Collector                    src/server/server.js
  • parseBatch (≤ 200) → normalizeEvent per event
  • privacy scrub, per-event accept/reject, dedupe by event_id
  • stamps received_at
    ▼
EventStore                   src/server/store.js
  • append-only data/events.ndjson, one JSON object per line
  • serialised writes, dedupe across reloads
    ▼
metrics.buildReport          src/shared/metrics.js
  • view records → overview / per-Experience / per-platform / daily
    ▼
GET /api/report (JSON or CSV)   ◀── GET /dashboard (web/dashboard.html)
```

The same `src/shared/event-schema.js` and `src/shared/metrics.js` are used by
the browser, the collector and the tests, so client and server cannot disagree
about names or field types.

### Attaching the tracker

```js
import { createTracker } from '/src/client/index.js';

const { tracker, queue } = createTracker({ endpoint: '/api/events' });
const video = document.querySelector('video');

// experienceId may be a function if the element swaps sources.
const detach = tracker.attachVideo(video, {
  experienceId: 'exp-tokyo-ramen-run'
});

tracker.engage('like');
tracker.categorySelected('dining');
tracker.premiumPageViewed();

// detach() removes every listener; queue.stop() stops the interval.
```

The collector serves `/src/**` in development (`NODE_ENV !== 'production'`) so a
plain page can import the tracker without a bundler.

---

## 4. Event model

### 4.1 Canonical event types

**Playback** (require `experience_id` + `view_id`):

| Event | When |
|---|---|
| `experience_started` | one playback of one Experience starts (one per `view_id`) |
| `experience_progress` | throttled heartbeat with cumulative watch, position, progress |
| `experience_completed` | playback reached the end |
| `experience_replayed` | a loop/restart created a new view of the same Experience |
| `experience_paused` | viewer pause (`reason=user`) or hidden page (`reason=background`) |
| `experience_resumed` | playback resumed after a pause |
| `experience_error` | media/network/decode failure with `error.type`, `message`, `code`, `fatal` |
| `experience_engagement` | `like`, `unlike`, `share`, `save`, `unsave`, `comment`, `reaction`; optional `value` is a short token or emoji |
| `experience_skipped` | viewer moved to another Experience before the end |

**Navigation** (no playback fields required):

`category_selected`, `place_selected`, `destination_selected`,
`music_enabled`, `music_disabled`, `playlist_started`, `premium_page_viewed`.

Legacy aliases are accepted and canonicalised: `play` → `experience_started`,
`heartbeat` → `experience_progress`, `video_complete` → `experience_completed`,
`replay`, `pause`, `resume`, `skip`, `like`, `music_on`, `category_clicked`, …

Unknown event types are rejected per event; a batch may contain at most **200**
events.

### 4.2 Fields on every event

| Field | Notes |
|---|---|
| `event_id` | opaque, unique; the dedupe key (client or `evt-<uuid>`) |
| `schema_version` | `1` |
| `event_type` | canonical name |
| `occurred_at` | ISO-8601 timestamp; invalid/future values fall back to server time |
| `occurred_date` | UTC `YYYY-MM-DD` derived from `occurred_at` |
| `session_id` | required per session (anonymous is fine) |
| `viewer_id` | optional; present when the user is known |
| `device_platform` | `android` \| `ios` \| `web` (unknown UA is reported as `web` by the tracker) |
| `sequence` | optional client ordering hint |
| `context` | optional `category_id`, `place_id`, `destination_id` |
| `reason` | optional enum: `ended`, `user`, `background`, `viewer_switched_experience`, `seek`, `error`, `unload`, `loop`, `inactivity`, `other`; unknown values become `other` (the collector writes `inactivity` when it sweeps a stale view) |

### 4.3 Fields on playback events

| Field | Notes |
|---|---|
| `experience_id` | Glassnik Experience (video) id |
| `view_id` | one playback attempt; never reused for a different Experience |
| `video_duration_seconds` | catalogue length preferred, otherwise client-reported |
| `watch_duration_seconds` | **cumulative** seconds actually watched in this view |
| `position_seconds` | furthest playhead position reached |
| `progress_percent` | 0–100, derived from position when the client omits it |
| `replay_of_view_id` | set on the new view created by a replay |

### 4.4 Privacy rules (enforced, not just documented)

- Events are rebuilt from an allowlist. Unknown keys are never copied.
- **Stripped:** names, emails, phone numbers, IP addresses, latitude/longitude,
  city/country, device serials, IMEI/IDFA/UDID, raw user agents, tokens,
  passwords, stack traces — including in nested `context`, `error` and
  `engagement` objects. Strips are reported as `privacy:` warnings.
- **Free text is scrubbed** of emails, phone numbers, IPs, card-like numbers,
  URL query strings and JavaScript stack frames, then length-capped. Only error
  `message` and `code` remain free text, and both are capped.
- **`reason` is an enum:** unknown values become `other` with a warning, so a
  name or a sentence cannot be stored there.
- **`engagement.value` is a label, not text:** a lowercase single token of at
  most 16 characters (`^[a-z0-9][a-z0-9._:-]{0,15}$`) or an emoji sequence of at
  most 8 code points. Names, sentences, emails and long strings are dropped.
- **Comment text is never stored** — only `engagement.has_text: true`.
- Identifiers must match `[A-Za-z0-9._:-]+`, so an email cannot become a
  `viewer_id` or `session_id`.
- The collector normalises every event again before writing, so a hand-crafted
  request cannot bypass these rules.

### 4.5 Duplicate prevention

Three layers, each with a different job:

1. **Tracker guards** — a rerender of the same Experience does not start a second
   view; `experience_completed` / `experience_skipped` / `experience_replayed`
   fire at most once per view; loop restarts are rate-limited; heartbeats are
   throttled to 5 % progress or 15 s.
2. **Queue** — an event whose `event_id` is already queued is not queued again.
3. **Store** — `event_id` is deduplicated in memory, within a batch, and across
   reloads of `data/events.ndjson`, so retries or double posts never double-count.

---

## 5. Metric rules

### 5.1 The four hard rules

1. **1 view = 1 `view_id` with an `experience_started` event.**
   A heartbeat without a start never creates a view. A `view_id` reused for a
   different Experience is ignored rather than merged.
2. **Watch time = the maximum cumulative `watch_duration_seconds` in a view.**
   Progress heartbeats are never summed. Completion never invents watch time.
   Watch is capped at the video length. Seeks and buffering add nothing.
3. **Completion = `experience_completed` event, OR
   (`progress ≥ 95 %` AND `watched ≥ 90 %`).**
   A seek to the end with little playback is **not** complete. The report
   exposes `completion_basis` (`event` or `threshold`).
4. **Replay = an extra view of the same Experience by the same viewer.**
   Identity is `viewer_id`, or `session_id` for anonymous viewers. Switching
   rapidly between *different* Experiences is not a replay.

### 5.2 The reported metrics

| Metric | Definition |
|---|---|
| Total video starts | number of views |
| Total completed views | views satisfying rule 3 |
| Total watch time | Σ per-view maximum watch seconds |
| Average viewing duration | total watch ÷ starts |
| Average % of each Experience watched | mean of per-view `watched / duration` |
| Video completion rate | completed views ÷ starts |
| Replay count | Σ (views per viewer+Experience − 1) |
| Viewer engagement counts | totals, per-action counts, engaged views, engagement rate, engaging viewers |
| Playback errors / failure rate | error events, views with errors, fatal views, error rate, failure rate |
| Playback funnel | views reaching ≥ 25/50/75/95 % of the Experience **by observed watch time**, so a seek to the end does not inflate a bucket |
| Abandoned views | no completion or fatal error, and no event for 30 minutes (`abandonAfterMs`). The collector sweeper appends an `experience_skipped` with `reason=inactivity`, so the view is closed in the store as well as classified by the report; manual skips are excluded, and a completed view is never abandoned even if a closure event was appended first |
| Opened, never played | started views with no watch time or position |
| Playback quality | median and p90 watch time, average time-to-first-play, stalled views/stalls, total and average buffering seconds |
| Music comparison | starts, completion, average watch and engagement for `music_enabled: true` vs `false`; views without the flag are `unknown` and excluded from the delta, and the delta is null unless both sides have at least one view |

Extras in the report: average progress %, platform breakdown, category/place/
destination comparison rows, unique sessions, unique viewers, returning viewers,
daily starts/completions/watch, per-Experience rows (each with its own funnel,
quality and music blocks), recent events, filter options, and CSV export.

### 5.3 Output shape

```
GET /api/report?range=30d|all|Nd&platform=web|android|ios|all&format=json|csv
GET /api/report?category=markets&place=bangkok&destination=thailand&music=on|off|unknown
GET /api/report?from=2026-11-01T00:00:00Z&to=2026-11-30T23:59:59Z
```

```
{
  schema_version, generated_at, abandon_after_seconds, range { label, from, to },
  filters { platform, category, place, destination, music },
  filter_options { categories, places, destinations },
  event_count, view_count, views_in_range, funnel,
  overview: { starts, completed_views, completion_rate, completion_percent,
              total_watch_seconds, average_watch_seconds,
              average_progress_percent, average_watched_percent,
              replays, replay_events, abandoned_views, abandoned_closed_views,
              abandoned_rate, opened_never_played, funnel, quality {...},
              music {...}, engagement {...}, errors {...}, platforms,
              unique_sessions, unique_viewers, returning_viewers },
  experiences: [ { experience_id, title, duration_seconds, starts, funnel, quality, music, ... } ],
  daily: [ { date, starts, completed_views, watch_seconds } ],
  platforms: [ { platform, starts, completed_views, watch_seconds, completion_rate } ],
  categories: [ { id, starts, completed_views, completion_percent,
                  average_watch_seconds, average_watched_percent,
                  replays, abandoned_views, engagement_total } ],
  places: [ ... same shape ... ],
  destinations: [ ... same shape ... ],
  errors: [ { type, count, fatal_count, views } ],
  recent: [ ... last N events ... ]
}
```

---

## 6. File layout

```
.
├── package.json                  ESM, Node ≥ 20.11, scripts, zero dependencies
├── .env.example                  documented environment variables
├── .gitignore                    ignores data/events.ndjson, .env, logs
├── .github/workflows/ci.yml      Node 22 CI: check, test, seed, verify
├── README.md                     this handoff document
├── docs/
│   ├── data-structures.md        JSON schemas for Event, View and Report
│   ├── integration.md            architecture + production-store guidance
│   ├── mobile-integration-kazi.md  Android/iOS event contract, queue and curl
│   └── openapi.yaml              OpenAPI 3.1 for events, reports and catalogue
├── data/
│   ├── experiences.json          the 7 Experiences (id, title, duration, ids, video)
│   └── events.ndjson             GENERATED event log (gitignored)
├── public/media/                 flower.mp4 (5 s), sintel.mp4, big-buck-bunny.mp4
├── web/
│   ├── assets/posters/*.svg      one placeholder poster per Experience
│   ├── creator.html              Creator Insights served at /creator
│   ├── dashboard.html            analytics dashboard served at /dashboard
│   └── player.html               minimal player served at /player
├── src/
│   ├── shared/
│   │   ├── event-schema.js       vocabulary, normalisation, privacy, batch parsing
│   │   └── metrics.js            views, watch, completion, replays, report, CSV
│   ├── server/
│   │   ├── server.js             HTTP collector, report API, static files, CLI
│   │   ├── store.js              append-only NDJSON store with dedupe
│   │   └── demo-data.js          deterministic dataset generator
│   └── client/
│       ├── index.js              ExperienceTracker, attachVideo, lifecycle
│       ├── event-queue.js        batching, retry, persistence, sendBeacon
│       └── playback-meter.js     watch-time accounting
├── scripts/
│   ├── seed-demo.js              npm run seed
│   ├── reset-data.js             npm run reset
│   ├── verify-analytics.js       npm run verify:analytics
│   ├── generate-evidence.js      npm run evidence
│   └── simulate-session.js       npm run simulate
└── tests/
    ├── helpers.js                fixed clock/catalogue, in-memory storage
    ├── schema.test.js            event types, fields, privacy, limits
    ├── metrics.test.js           the four hard rules + all nine metrics
    ├── playback-meter.test.js    deltas, seeks, pause/buffer, completion
    ├── event-queue.test.js       batching, retry, persistence, beacon, binding
    ├── store.test.js             NDJSON, dedupe, corrupt lines, concurrency
    ├── tracker.test.js           dedupe guards, throttling, toggles, lifecycle
    ├── video-adapter.test.js     real <video> event sequences, errors, pause reasons
    ├── server.test.js            HTTP ingest, privacy at rest, report, admin
    └── demo-data.test.js         determinism, coverage, no PII
```

`data/events.ndjson` is generated: run `npm run seed` to create it, `npm run
reset` to empty it. It is deliberately gitignored.

---

## 7. Commands

| Command | What it does |
|---|---|
| `npm test` | Run all 129 tests with the Node test runner |
| `npm run test:watch` | Same, in watch mode |
| `npm run check` | `node --check` on every source file (syntax gate) |
| `npm run seed` | Rewrite `data/events.ndjson` with the deterministic demo dataset |
| `npm run reset` | Truncate `data/events.ndjson` |
| `npm run verify:analytics` | Assert every metric invariant and print a summary |
| `npm run evidence` | Seed, run the suite and verification, and write `test-evidence/*.txt` plus `exports/analytics-report.csv` |
| `npm start` | Start the collector (default `http://127.0.0.1:4173`) |
| `npm run dev` | Same, restarting on file changes |
| `npm run simulate` | Post a scripted 24-event session to a running collector |

### Configuration

Environment variables are read from the shell (there is no dotenv file):

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4173` | Collector port |
| `HOST` | `127.0.0.1` | Bind address |
| `DATA_DIR` | `data` | Folder holding the catalogue and the event log (`data/experiences.json`, `data/events.ndjson`) |
| `AUTO_SEED` | `true` | Seed demo events when the store is empty |
| `ALLOW_ADMIN` | `true` | Enable `POST /api/admin/seed` and `/reset` |
| `CORS_ORIGIN` | `*` | `Access-Control-Allow-Origin` value |
| `NODE_ENV` | unset | `production` disables `/src/**` serving (and therefore `/player`) |

---

## 8. Collector API

| Method | Path | Notes |
|---|---|---|
| POST | `/api/events` | One event, an array, or `{events:[…]}` (≤ 200). Per-event accept/reject; 202 if anything was accepted or was a duplicate, 422 if every event was rejected, 400 bad JSON / too many, 413 too large, 415 wrong content type |
| GET | `/api/report` | JSON report; `format=csv` for the per-Experience table; accepts `range`, `platform`, `category`, `place`, `destination`, `music` |
| GET | `/api/creator/report` | Creator-scoped report; `x-videographer-id` (verified header, wins) or `videographer_id` query; `400` when missing or malformed (`all` is not a wildcard); same filters and `format=csv` |
| GET | `/api/experiences` | The catalogue |
| GET | `/api/health` | `ok`, schema version, stored events, uptime, admin flag, batch cap, abandonment timeout, swept-view count and last sweep time |
| POST | `/api/admin/seed` | `{ sessions?, seed?, reset? }` |
| POST | `/api/admin/reset` | Truncate the store |
| POST | `/api/admin/sweep` | Run an abandoned-view sweep now; `403` when admin is disabled |
| GET | `/player` | The minimal player page |
| GET | `/dashboard` | Analytics dashboard (HTML) |
| GET | `/creator` | Creator Insights dashboard (HTML) |
| GET | `/assets/*` | Posters under `web/assets` (traversal-guarded) |
| GET | `/` | Status page with counts |
| GET | `/media/*` | Sample media (`video/mp4`) |
| GET | `/src/*` | Tracker modules for the player (development only) |

The collector also applies CORS, a 512 KB body limit, `Cache-Control: no-store`
on JSON, and a graceful `SIGINT`/`SIGTERM` shutdown that flushes pending writes.
It never logs request bodies, user agents or IP addresses.

### Storage

`data/events.ndjson` is append-only: one JSON event per line. Writes are
serialised through a promise chain, invalid records are rejected before the
append, and `event_id` is deduplicated in memory, per batch and across reloads.
Corrupt lines are skipped on load and counted. `npm run reset` truncates;
`npm run seed` rewrites deterministically. This is a development store — see
`docs/integration.md` for the production replacement path.

---

## 9. Testing the prototype step by step

Run these from the project root in Terminal (macOS). Node 26 is installed;
anything ≥ 20.11 works.

### Step 0 — clone the project

```bash
git clone https://github.com/bjsy10101978-del/glassnik-task2-analytics.git
cd glassnik-task2-analytics
```

### Step 1 — automated tests

```bash
npm test
```

Test files run serially (`--test-concurrency=1`) so the wall-clock 1,000-tick
performance budget is measured without the other suites competing for CPU.

Expected: `tests 112`, `pass 112`, `fail 0`.
Optional syntax gate:

```bash
npm run check
```

Expected: exit code 0, no output.

### Step 2 — demo data and metric invariants

```bash
npm run seed
npm run verify:analytics
```

Expected seed output begins:

```
Seeded 349 events (5 duplicates dropped) into .../data/events.ndjson
Anchor time: <today>T12:00:00.000Z  sessions: 24  seed: 20261124
```

Expected verify output ends with:

```
All analytics invariants passed.
```

### Step 3 — start the collector

```bash
npm start
```

Expected:

```
Glassnik analytics collector listening on http://127.0.0.1:4173
Store: .../data/events.ndjson (284 events + one closure per stale seeded view)
```

The startup sweep may append `experience_skipped` events before the collector
serves, so the stored count can exceed the seeded 284.

Leave this terminal running. If the port is busy: `PORT=4180 npm start`.

### Step 4 — open the pages

- Status: `http://127.0.0.1:4173/`
- Player: `http://127.0.0.1:4173/player`
- Dashboard: `http://127.0.0.1:4173/dashboard`

On the dashboard, verify:

1. Twelve KPI cards match the seeded numbers (44 starts, 15 completed, 34.1 %,
   180.9 s, 4.1 s, 3.5 s median, 51.8 %, 12 replays, 32 engagement, 21
   abandoned, 4 opened/never played, 11.4 % failure).
2. The funnel shows fewer views at each threshold (26 → 23 → 15 → 14) and never
   more than starts; the per-Experience funnel table agrees with it.
3. The category, place and destination comparison tables list one row per
   catalogue value, with starts, completion, average watch and abandonment.
4. Switching **Date range**, **Platform**, **Category**, **Place**,
   **Destination** or **Music** re-fetches `/api/report`; the status line and
   every card, table and chart update.
5. Music on/off cards show starts, completion, watch and engagement, plus the
   observational delta.
6. Playback quality shows startup, median/p90 watch, stalled views and
   buffering time.
7. Clicking a column header re-sorts the Experience table; the arrow and
   `aria-sort` follow.
8. **Export CSV** downloads the per-Experience table with every active filter in
   the URL.
9. The daily chart shows one bar pair per day, platform bars show start shares,
   and the error table lists the seeded error types.

### Step 5 — watch a full foreground session

1. Pick an Experience (default: *Bangkok Flower Market at Dawn*).
2. Press play.
3. The log fills with `experience_started` then `experience_progress — …s watched · N%`.
4. Pause and resume → `experience_paused` / `experience_resumed`.
5. Let it end → `experience_completed — reason=ended`.
6. Tick **Loop (records a replay)** and press **Restart clip**; on the loop you
   should see `experience_replayed` and a new `experience_started` with a new
   `view_id`.
7. Click **Like / Share / Save / Comment / Toggle music** for engagement and
   navigation events.
8. **Quick Switch (Next)** loads the next Experience, closes the previous view
   with `experience_skipped` (`viewer_switched_experience`) and starts a new
   `view_id`; the poster shown before playback comes from `/assets/posters/`.
9. **Simulate Error** dispatches a media error; the log shows
   `experience_error` with `error=media_error`.
10. Start playback and switch tabs during it: if the browser pauses the video
    while the page is hidden, the pause is recorded with `reason=background`
    (visible-tab pauses are `reason=user`).
11. **Flush queue** sends immediately; the status line shows `queued N · stored M`.

Note for short clips: completion by threshold also applies, so a clip stopped at
≥ 95 % progress and ≥ 90 % watched counts as completed even without an `ended`
event.

### Step 6 — inspect raw and aggregate output

```bash
head -n 1 data/events.ndjson
```

```bash
curl -s "http://127.0.0.1:4173/api/report?range=30d" | head -n 40
curl -s "http://127.0.0.1:4173/api/report?format=csv" | head -n 3
curl -s "http://127.0.0.1:4173/api/health"
```

### Step 7 — API checks (collector running)

Valid single event → `202`:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:4173/api/events \
  -H 'Content-Type: application/json' \
  -d '{"event_type":"premium_page_viewed","session_id":"manual-test-1"}'
```

Unknown event type → `422`:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:4173/api/events \
  -H 'Content-Type: application/json' \
  -d '{"event_type":"not_a_real_event","session_id":"manual-test-2"}'
```

Privacy check — send PII, confirm it never lands on disk (expect `0`):

```bash
curl -s -o /dev/null -X POST http://127.0.0.1:4173/api/events \
  -H 'Content-Type: application/json' \
  -d '{"event_type":"premium_page_viewed","session_id":"pii-test","full_name":"Ada Lovelace","email":"ada@example.com"}'
grep -c 'ada@example.com' data/events.ndjson
```

### Step 8 — simulate a session without a browser

In a second terminal (collector still running):

```bash
npm run simulate
```

Expected: `Sent 24 events in batches of 5; 0 left in queue.`

### Step 9 — reset or reseed

```bash
npm run reset     # empty the log
npm run seed      # deterministic demo data again
```

### Step 10 — stop

`Ctrl+C` in the `npm start` terminal. The collector flushes pending writes first.

### Optional variations

```bash
npm run dev                              # restart on change
PORT=4180 HOST=127.0.0.1 npm start
DATA_DIR=/tmp/glassnik-test npm start    # isolated event log
AUTO_SEED=false npm start                # start empty
ALLOW_ADMIN=false npm start              # disable admin endpoints
NODE_ENV=production npm start            # note: /player cannot import /src
```

---

## 10. Known limitations

Deliberate non-goals or current limits — useful before extending the project:

**Product / UI**
- The dashboard is read-only and has no saved views, authentication or admin UI.
- No resume-from-position or playlist behaviour beyond the
  `playlist_started` event.

**Server / scale**
- Single-process file store: whole log loaded into memory, no rotation,
  compaction, `fsync`, retention or multi-instance safety.
- No auth, tenant isolation, rate limiting or request signing. Admin endpoints
  are enabled by default for local use.
- No schema migrations beyond `schema_version: 1`.
- No container/deployment packaging (CI runs the checks in GitHub Actions).

**Privacy / compliance**
- No consent gate, Do-Not-Track / Global Privacy Control handling,
  data-subject deletion or retention policy.
- Error `message` and `code` are still pattern-scrubbed free text; a name typed
  there could survive if it matches no known pattern. `reason` and engagement
  `value` no longer accept free text.

**Analytics semantics**
- Completion trusts a client `experience_completed` event even with low watched
  time (by specification; surfaced via `completion_basis`).
- Watch time counts media seconds, so `playbackRate` 2× adds 2× watch per
  wall-clock second (documented assumption).
- `replays` (extra views) and `replay_events` (client-observed replay events)
  can legitimately differ.
- The sweeper runs once at startup and then on a timer (default every 60
  seconds), so a restart closes views left open by the previous process before
  the collector serves. `SWEEP_INTERVAL_MS=0` disables both.
- If a client sends more events for a swept `view_id`, they still join that
  view; clients should start a new view after the inactivity timeout.
- No dedupe of semantically identical heartbeats with different `event_id`s.

**Client**
- One active view per tracker; two simultaneous video elements are unsupported.
- `sequence` resets on page reload.
- No native Android/iOS SDKs, although the schema accepts those platforms.
- No bundler or TypeScript build; JSDoc `@ts-check` is present but `tsc` is not
  run.

**Engineering**
- Tests are unit/integration only; no Playwright/E2E suite in the repo (browser
  checks were manual).
- No linter or coverage reporting; CI runs the check, test, seed and verify chain.
- `npm run simulate` is a demonstration, not a load test.

---

## 11. Suggested next work

Rough priority order for a fuller deliverable:

1. **Dashboard follow-ups** — per-Experience drill-down, chart export and cached
   report snapshots; the Phase 1 dashboard reads `/api/report` directly.
2. **Production sink** — replace the file store behind the same `addMany`
   interface (object storage or warehouse), add retention and rotation.
3. **Consent & opt-out** — honour DNT/GPC, add a consent gate and a deletion path.
4. **Ingest hardening** — auth/tenant keys, rate limits, idempotency keys, schema
   migrations.
5. **Sweeper scheduling** — move the timer into a scheduled job and expose a
   manual sweep endpoint for restarts and serverless deployments.
6. **Native SDK parity** — Android/iOS trackers emitting the same schema,
   including offline queues.
7. **Engineering hygiene** — git history, lint/typecheck, coverage, and a
   Playwright smoke test of `/player` and `/dashboard`; CI already runs
   `check`, `test`, `seed` and `verify:analytics` on Node 22.

---

## 12. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `EADDRINUSE` on start | Port 4173 busy → `PORT=4180 npm start` |
| `/player` shows no events and the console reports a module error | `NODE_ENV=production` disables `/src/**`; run without it for the player |
| Player video will not autoplay | Browser autoplay policy — press play manually (a user gesture) |
| Report shows fewer events than expected | The queue batches 20 events / 8 s; press **Flush queue** or wait |
| `verify:analytics` says no events | Run `npm run seed` first |
| A pause was not recorded as `background` | The browser may keep playing audible video in the background; no `pause` event means no pause to label |
| Tests fail on an old Node | Requires Node ≥ 20.11 (`node --version`) |
| Dashboard says “Could not load the report” | Collector not running, or `/api/report` blocked; check the browser network panel |

---

## 13. What changed in this revision

Phase 1.2 keeps the zero-dependency, no-build constraint and the four metric
rules. The demo dataset was regenerated with music, startup and stall facts, so
its totals changed from Phase 1.1 (349 → 284 events, 49 → 44 views).

| Area | Change |
|---|---|
| **Funnel** | Watched-time reach at 25/50/75/95 % overall and per Experience; based on observed watch, not seek position |
| **Abandonment** | Views with no completion or fatal error and 30 minutes idle are counted as abandoned; a startup sweep and a 60-second timer close stale views with `experience_skipped` (`reason=inactivity`), a completion always beats a stale closure, and started-but-never-played views are reported separately |
| **Quality** | `time_to_first_play_ms`, cumulative `stall_count` and `buffering_seconds` on playback events; report exposes median/p90 watch, average startup, stall rate and buffering totals; the web tracker measures startup and buffering stalls |
| **Music** | `music_enabled` is carried on every video event (last explicit state wins per view); report compares music on/off and the dashboard filters by it |
| **Filters & comparisons** | `category`, `place` and `destination` query filters and dashboard selects, plus compact comparison tables grouped by each dimension |
| **Dashboard** | Funnel, per-Experience funnel table, three comparison tables, music cards and quality cards; 12 KPI cards; CSV includes the new columns |
| **Sweeper** | A startup sweep and a 60-second collector timer append a terminal `experience_skipped` (`reason=inactivity`) for views idle past the timeout; the sweep re-checks in-flight writes first, so a completion is never overturned; `/api/health` exposes `swept_views` and `last_swept_at` |
| **Creator insights** | `videographer_id` + `creator_label` per Experience; `GET /api/creator/report` strictly scopes views, experiences, funnel, overview, daily rows, filter options, recent events and CSV to one creator; `/creator` page with creator selector, range/platform filters, seven KPIs, funnel, per-Experience table and scoped CSV |
| **Mobile & API docs** | `docs/mobile-integration-kazi.md` (Android ExoPlayer / iOS AVPlayer event lifecycle, batching, offline queue, watch-time rules, quality fields, privacy, curl checks) and `docs/openapi.yaml` (OpenAPI 3.1) |
| **Evidence & client polish** | `npm run evidence` writes test/verification output and the all-time CSV; `createTracker({persistViewerId: true})` keeps one opaque anonymous id across sessions; `POST /api/admin/sweep` triggers a sweep on demand |
| **Tests** | 112 → **129** (creator isolation and routes, admin sweep gating, persisted viewer ids, startup/restart sweep, completion-race regression, funnel reach, abandonment and sweeper closure, quality, music, metadata filters/comparisons, demo-data fields) |

### Phase 1.1 summary

| Area | Change |
|---|---|
| **Dashboard** | `web/dashboard.html` served at `/dashboard`: KPI cards, range and platform filters, sortable per-Experience table, inline SVG daily trend, platform split, error table, recent-event log, CSV export, and nav links between Status, Player and Dashboard |
| **Privacy** | `reason` is now an enum with an `other` fallback plus warning; `engagement.value` is limited to a ≤16-character lowercase token or an emoji sequence; new schema tests prove names and sentences cannot persist |
| **Player & assets** | Seven placeholder SVGs for every `poster_url`, served from `/assets/*` with traversal protection; **Quick Switch (Next)**, **Simulate Error**, poster preview and a dashboard link in the player; dashboard link on the status page |
| **Performance** | `tests/tracker.test.js` drives 1,000 `update()` ticks under a 50 ms budget (measured ≈5 ms) and asserts collection never throws or blocks |
| **Docs & CI** | `docs/data-structures.md` (Event, View, Report JSON Schemas and examples); “Future Integration Dependencies” (metadata feed, authenticated viewer IDs, video CDN) in `docs/integration.md`; `.github/workflows/ci.yml` on Node 22 |
| **Tests** | 107 → **112** (dashboard route, poster routes, reason allowlist, engagement value limits, playback performance) |

Phase 1.2 gives the dashboard per-Experience funnel and quality columns, and
the CSV, for videographer-style reporting later. The dependency path remains:
one report endpoint, different interfaces and permissions in front of it.

### Review focus

1. Do the dashboard labels and formulas match the metric definitions in §5 —
   especially failure rate (fatal views ÷ starts) versus error rate?
2. Does the `reason` enum cover every real playback situation, and does mapping
   unknown values to `other` lose useful diagnostics?
3. Is the engagement `value` rule right for reactions and share targets, or too
   strict for real client SDKs?
4. Is `/assets/*` containment plus a local poster route sufficient without a
   CDN, and what should the production replacement be?
5. The dashboard re-reads the full log through `/api/report` on every filter
   change. What is the smallest credible cache or pre-aggregation step before
   the file store is replaced?

---

## Screenshots

Captured from a local run (`npm run seed` then `npm start`) on 30 November 2026,
so every number matches the seeded dataset: 305 events, 44 views, 7 Experiences,
3 creators. Full-resolution originals are not in the repo; these are 1800 px
web copies.

| Page | Page |
|:--|:--|
| ![Status page](docs/screenshots/01-status.jpg) | ![Analytics dashboard](docs/screenshots/02-dashboard-overview.jpg) |
| **Status** — collector health, stored event counts, endpoint list | **Dashboard** — 44 views, 34.1% completion, 180.9 s watched |
| ![Funnel by Experience](docs/screenshots/03-dashboard-funnel-by-experience.jpg) | ![Destinations, music and playback quality](docs/screenshots/04-dashboard-destinations-music-quality.jpg) |
| **Funnel** — per-Experience 25 / 50 / 75 / 95 % stages | **Comparisons** — destination, music on/off, playback quality, daily trend |
| ![Platforms and per-Experience table](docs/screenshots/05-dashboard-platforms-and-experiences.jpg) | ![Recent events](docs/screenshots/06-dashboard-recent-events.jpg) |
| **Platform split** and the per-Experience breakdown | **Recent events** — the raw tail of the event log |
| ![Creator A report](docs/screenshots/07-creator-a.jpg) | ![Creator B report](docs/screenshots/08-creator-b.jpg) |
| **Creator A** — 18 views, 27.8 %, scoped to that creator only | **Creator B** — 13 views, 30.8 %; no other creator's rows appear |
| ![CSV export](docs/screenshots/09-report-csv.jpg) | ![Player event log](docs/screenshots/10-player-event-log.jpg) |
| **CSV export** — 24 columns, one row per Experience | **Player event log** — completion, progress ticks, engagement |
| ![Player](docs/screenshots/11-player.jpg) | ![Test run](docs/screenshots/12-tests.jpg) |
| **Player** — the capture path the mobile app mirrors | **Tests** — 129 pass, 0 fail |

---

## License

MIT — see [LICENSE](LICENSE).

Copyright (c) 2026 Bhargav Jayesh Kumar Patel
