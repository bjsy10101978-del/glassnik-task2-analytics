# Glassnik Video Analytics — combined handoff for review

**Ask:** review this Phase 1 prototype and produce (a) what is still missing for a
strong internship deliverable and (b) concrete improvements with rationale.

**Constraints to respect:** standalone Node.js (≥ 20.11), **zero third-party
dependencies**, single-process local prototype, native ES modules, no build step.
The metric rules in §5 are requirements, not suggestions. Anything not implemented
below (dashboard, auth, production database, native SDKs) is new scope — say so
explicitly rather than assuming it exists.

---

## 1. Snapshot

| Item | Value |
|---|---|
| Location | `/Users/bjp1978/Library/CloudStorage/GoogleDrive-bjsy10101978@gmail.com/My Drive/glassnik project 2` (also `~/Google Drive/My Drive/glassnik project 2`) |
| Runtime | Node 26.12 verified; `engines.node: ">=20.11"` |
| Dependencies | none (`dependencies` / `devDependencies` absent) |
| Build step | none; ESM in browser via `/src/**` served in development |
| Files | see the §7 tree (src, web pages, docs, scripts, tests) + 3 sample MP4s + 1 generated NDJSON log |
| Version control | none initialised in this folder |
| Storage | append-only `data/events.ndjson` (gitignored) |

| Check | Result |
|---|---|
| `npm test` | **129 / 129 pass** across 9 test files |
| `npm run check` | exit 0 (`node --check` all sources) |
| `npm run seed` ×2 | byte-identical output (deterministic) |
| `npm run verify:analytics` | all invariants pass |
| Browser (Chromium) | served player ran a real session; background pause stored with `reason=background` |

Seeded dataset: **284 events, 44 views, 15 completed (34.1 %), 180.9 s watch,
4.1 s average view, 3.5 s median / 9.6 s p90, 51.8 % average watched, 12 replays,
32 engagement actions, 10 views with errors, 11.4 % failure rate, 1,108 ms
average startup, 13 stalled views (29.5 %)**.

Phase 1.2 adds the watched-time funnel, abandoned and never-played views with
a startup + interval inactivity sweeper and completion-race protection,
playback-quality percentiles/startup/stalls, music on/off comparison,
category/place/destination filters and comparison tables. The final revision
adds creator-scoped reports (`/api/creator/report`, `/creator`), the mobile
handover and OpenAPI document, and an evidence generator.

---

## 2. Starting point and what was added

**Originally present (6 logic files):** `src/shared/event-schema.js`,
`src/shared/metrics.js`, `src/server/store.js`, `src/server/demo-data.js`,
`src/client/playback-meter.js`, `src/client/event-queue.js`, plus
`data/experiences.json`, `package.json`, three sample videos, empty `tests/`,
`scripts/`, `web/`, `docs/`.

**Missing and now built:** HTTP collector (`src/server/server.js`), browser
tracker + DOM adapter (`src/client/index.js`), player (`web/player.html`),
dashboard (`web/dashboard.html`) with placeholder posters, four scripts, nine
test files + helpers, integration and data-structure docs, CI, these handoff
notes, `README.md`.

**Bugs found and fixed during the audit**

- Schema copied unknown fields; now allowlist-only with PII stripping + free-text scrubbing.
- `PlaybackMeter.complete()` set `watched = duration`, inflating watch time; now measured only.
- Catalogue duration was not authoritative, diluting completion percentages; fixed.
- A reused `view_id` could merge two Experiences into one view; now rejected.
- Queue flush stopped after one batch (45 events left 25 unsent); now drains.
- `sendBeacon` payloads over 60 KB had no fallback; now fall back to `fetch`.
- **Browser-only blocker:** stored `window.fetch` invoked as `this.fetchImpl(...)` threw
  `Illegal invocation` in Chromium, so no event ever left a real browser; now bound,
  with a regression test.
- **Adapter crash:** `ensureView()` returned `start()`'s summary instead of the view,
  throwing right after `experience_started`; fixed.
- Loop replay could double-fire; now rate-limited and per-view idempotent.
- Background pauses were labelled `reason=user`; now `reason=background`.
- Dead/excessive code removed: unused schema exports, tracker `_seenIds` /
  `replayEmitted`, meter `stalls`, styled server page, `/assets` route.

---

## 3. Architecture

```
<video>  play/playing/pause/ended/timeupdate/seeking/waiting/error/metadata
  │
  ▼  ExperienceTracker (src/client/index.js)
     one view_id per playback · rerender/loop/switch guards · 5 %/15 s throttling
     · privacy-normalises every event
  │
  ▼  EventQueue (src/client/event-queue.js)
     20 events / 8 s · localStorage · retry with backoff · sendBeacon on pagehide/hidden
  │  POST /api/events { events: [...] }
  ▼  Collector (src/server/server.js)
     parseBatch ≤ 200 · normalizeEvent per event · privacy scrub · dedupe by event_id
     · stamps received_at
  │
  ▼  EventStore (src/server/store.js)
     append-only data/events.ndjson · serialised writes · reload dedupe
  │
  ▼  metrics.buildReport (src/shared/metrics.js)
     view records → overview / per-Experience / per-platform / daily
  │
  ▼  GET /api/report (JSON | CSV)
```

Shared schema and metrics modules are imported by browser, server and tests, so
client and server cannot disagree about names or field types.

Integration API:

```js
import { createTracker } from '/src/client/index.js';

const { tracker, queue } = createTracker({ endpoint: '/api/events' });
const detach = tracker.attachVideo(video, { experienceId: 'exp-tokyo-ramen-run' });
// experienceId may be () => id when the element swaps source
tracker.engage('like');
tracker.categorySelected('dining');
tracker.premiumPageViewed();
detach();           // removes every listener
queue.stop();       // stops the interval timer
```

---

## 4. Event contract

### 4.1 Canonical types

**Playback** (require `experience_id` + `view_id`):
`experience_started`, `experience_progress`, `experience_completed`,
`experience_replayed`, `experience_paused`, `experience_resumed`,
`experience_error`, `experience_engagement`, `experience_skipped`.

**Navigation** (no playback fields required):
`category_selected`, `place_selected`, `destination_selected`, `music_enabled`,
`music_disabled`, `playlist_started`, `premium_page_viewed`.

**Engagement actions:** `like`, `unlike`, `share`, `save`, `unsave`, `comment`,
`reaction`.

Legacy aliases canonicalised (`play`, `heartbeat`, `video_complete`, `replay`,
`like`, `music_on`, …). Unknown types rejected per event. Batch cap **200**.

### 4.2 Fields

Every event: `event_id`, `schema_version: 1`, `event_type`, `occurred_at` (ISO),
`occurred_date` (UTC `YYYY-MM-DD`), `session_id` (required), optional `viewer_id`,
`device_platform` (`android`/`ios`/`web`), `sequence`, `context`
(`category_id`, `place_id`, `destination_id`), `reason`.

Playback events add: `experience_id`, `view_id`, `video_duration_seconds`,
`watch_duration_seconds` (cumulative), `position_seconds`, `progress_percent`
(derived from position when omitted), optional `replay_of_view_id`, and
`error{type,message,code,fatal}` / `engagement{action,value|has_text}`.

### 4.3 Privacy (enforced)

- Events rebuilt from an allowlist; unknown keys never copied.
- Stripped anywhere in the payload: names, emails, phones, IPs, latitude/longitude,
  city/country, device serials, IMEI/IDFA/UDID, raw user agents, tokens,
  passwords, stack traces. Reported as `privacy:` warnings.
- Free text scrubbed of emails, phones, IPs, card-like numbers, URL query strings,
  JS stack frames, then length-capped.
- `reason` is an enum (unknown values become `other`) and `engagement.value` is a
  short token or emoji, so neither can carry free text.
- Comment text **never stored**; only `engagement.has_text`.
- IDs must match `[A-Za-z0-9._:-]+`, so an email cannot become a `viewer_id`.
- Collector re-normalises everything before writing, so crafted requests cannot bypass this.

### 4.4 Duplicate prevention

1. Tracker: rerender guard, one completion/skip/replay per view, loop rate limit,
   throttled heartbeats.
2. Queue: refuses an `event_id` already queued.
3. Store: dedupes `event_id` in memory, per batch and across reloads.

---

## 5. Metric rules (requirements)

1. **View = one `view_id` with an `experience_started` event.** No start, no view.
   A `view_id` reused for a different Experience is ignored, not merged.
2. **Watch time = maximum cumulative `watch_duration_seconds` per view.** Never the
   sum of heartbeats; never implied by completion; capped at video length; seeks,
   backwards jumps, pauses and buffering add nothing.
3. **Completion = `experience_completed` event OR (progress ≥ 95 % AND watched
   ≥ 90 %).** A seek to the end with little playback is incomplete.
   `completion_basis` reports `event` or `threshold`.
4. **Replay = extra view of the same Experience by the same viewer**
   (`viewer_id`, else `session_id`). Rapid switching between different Experiences
   is not a replay.

| Metric | Definition |
|---|---|
| Total video starts | number of views |
| Total completed views | views satisfying rule 3 |
| Total watch time | Σ per-view maximum watch seconds |
| Average viewing duration | total watch ÷ starts |
| Average % of each Experience watched | mean of per-view watched ÷ duration |
| Video completion rate | completed views ÷ starts |
| Replay count | Σ (views per viewer+Experience − 1) |
| Viewer engagement counts | total, per action, engaged views, engagement rate, viewers |
| Playback errors / failure rate | error events, views with errors, fatal views, error rate, failure rate |

Also reported: average progress %, platform breakdown, unique sessions/viewers,
returning viewers, daily starts/completions/watch, per-Experience rows, recent
events, CSV.

```
GET /api/report?range=30d|all|Nd&platform=web|android|ios|all&format=json|csv
GET /api/report?category=markets&place=bangkok&destination=thailand&music=on
GET /api/report?from=ISO&to=ISO
```

Top-level shape: `schema_version, generated_at, abandon_after_seconds, range,
filters, filter_options, event_count, view_count, views_in_range, funnel,
overview, experiences[], daily[], platforms[], categories[], places[],
destinations[], errors[], recent[]`.

Seeded verification output: 284 events / 44 views / 15 completed / 34.1 % /
180.9 s / 4.1 s avg / 3.5 s median / 9.6 s p90 / 51.8 % avg watched /
12 replays / 32 engagement / 10 error views / 11.4 % failure.

---

## 6. Collector and storage

| Method | Path | Behaviour |
|---|---|---|
| POST | `/api/events` | Single event, array, or `{events:[…]}` (≤ 200). 202 if anything accepted or duplicated; 422 if all rejected; 400 bad JSON / too many; 413 too large; 415 wrong content type |
| GET | `/api/report` | JSON report or `format=csv` |
| GET | `/api/creator/report` | Creator-scoped report; `x-videographer-id` header (preferred) or `videographer_id` query; `400` when missing/malformed; `all` is not a wildcard |
| GET | `/api/experiences` | Catalogue |
| GET | `/api/health` | ok, schema version, events, uptime, admin flag, batch cap, abandonment timeout, swept views, last sweep |
| POST | `/api/admin/seed` | `{sessions?, seed?, reset?}` |
| POST | `/api/admin/reset` | Truncate store |
| POST | `/api/admin/sweep` | Run an abandoned-view sweep now; `403` when admin is disabled |
| GET | `/player`, `/dashboard`, `/creator`, `/` | Player, dashboard, Creator Insights, status page |
| GET | `/assets/*` | Posters from `web/assets` (traversal-guarded) |
| GET | `/media/*`, `/src/*` | Sample media; tracker modules (dev only) |

Storage: append-only NDJSON, one JSON per line; serialised promise-chain writes;
invalid records rejected before append; `event_id` deduped in memory/batch/reloads;
corrupt lines skipped and counted; reset truncates; seed rewrites deterministically.
CORS enabled, 512 KB body limit, `no-store` JSON, graceful SIGINT/SIGTERM flush,
no logging of bodies/UAs/IPs.

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `4173` | Collector port |
| `HOST` | `127.0.0.1` | Bind address |
| `DATA_DIR` | `data` | Catalogue + event log folder |
| `AUTO_SEED` | `true` | Seed when the store is empty |
| `ALLOW_ADMIN` | `true` | Enable admin seed/reset/sweep |
| `CORS_ORIGIN` | `*` | CORS origin |
| `NODE_ENV` | unset | `production` disables `/src/**` and therefore `/player` |

Env vars come from the shell; there is no dotenv.

---

## 7. File layout

```
package.json                  ESM, Node ≥ 20.11, 10 scripts, zero deps
.env.example                  documented env vars
.gitignore                    ignores data/events.ndjson, .env, logs
README.md                     full handoff incl. test walkthrough
docs/integration.md           architecture + production-store guidance
docs/data-structures.md       JSON schemas for Event, View, Report
docs/mobile-integration-kazi.md  Android/iOS handover: contract, queue, curl
docs/openapi.yaml             OpenAPI 3.1 for events, reports and catalogue
docs/GEMINI-HANDOFF.md        this combined brief
.github/workflows/ci.yml      Node 22 check/test/seed/verify
data/experiences.json         7 Experiences (id, title, duration, category/place/destination, video)
data/events.ndjson            GENERATED event log (284 seeded, 305 after the startup sweep; gitignored)
public/media/                 flower.mp4 (5 s), sintel.mp4, big-buck-bunny.mp4
web/player.html               minimal player served at /player
web/dashboard.html            analytics dashboard served at /dashboard
web/creator.html              Creator Insights served at /creator
web/assets/posters/*.svg      placeholder poster per Experience
src/shared/event-schema.js    vocabulary, normalisation, privacy, batch parsing
src/shared/metrics.js         views, watch, completion, replays, report, CSV
src/server/server.js          HTTP collector, report API, static files, CLI
src/server/store.js           append-only NDJSON store with dedupe
src/server/demo-data.js       deterministic dataset generator
src/client/index.js           ExperienceTracker, attachVideo, page lifecycle
src/client/event-queue.js     batching, retry, persistence, sendBeacon
src/client/playback-meter.js  watch-time accounting
scripts/seed-demo.js          deterministic seed
scripts/reset-data.js         truncate log
scripts/verify-analytics.js   assert metric invariants, print summary
scripts/generate-evidence.js  npm run evidence
scripts/simulate-session.js   post a scripted session through the real queue
tests/helpers.js              fixed clock/catalogue, in-memory storage
tests/schema.test.js          event types, fields, privacy, limits
tests/metrics.test.js         the four rules + all nine metrics
tests/playback-meter.test.js  deltas, seeks, pause/buffer, completion
tests/event-queue.test.js     batching, retry, persistence, beacon, fetch binding
tests/store.test.js           NDJSON, dedupe, corrupt lines, concurrency
tests/tracker.test.js         dedupe guards, throttling, toggles, lifecycle
tests/video-adapter.test.js   real <video> event sequences, errors, pause reasons
tests/server.test.js          HTTP ingest, privacy at rest, report, admin gating
tests/demo-data.test.js       determinism, event/scenario coverage, no PII
```

---

## 8. Commands

| Command | Purpose |
|---|---|
| `npm test` | Run all 129 tests (Node test runner) |
| `npm run test:watch` | Tests in watch mode |
| `npm run check` | `node --check` on every source file |
| `npm run seed` | Rewrite the NDJSON log with deterministic demo data |
| `npm run reset` | Truncate the NDJSON log |
| `npm run verify:analytics` | Assert all metric invariants, print the summary |
| `npm run evidence` | Seed, run tests + verification, write evidence and the CSV export |
| `npm start` | Start the collector (default `http://127.0.0.1:4173`) |
| `npm run dev` | Collector with restart-on-change |
| `npm run simulate` | Post a scripted 24-event session to a running collector |

---

## 9. Evidence and coverage

- Test files run serially (`--test-concurrency=1`) so the wall-clock tracker
  performance budget is not distorted by CPU contention from other suites.
- 129 tests across 9 files: schema/privacy, metric rules, playback accounting,
  queue batching/retry/persistence/beacon, store durability/dedupe, tracker guards,
  DOM adapter, HTTP collector, dashboard/poster routes, demo determinism, and a
  1,000-tick tracker performance budget (< 50 ms).
- Browser verification in Chromium against the served `/player`: real playback
  produced `experience_started` → 5 % progress heartbeats with cumulative watch →
  `experience_completed` (4.98 s watched, 100 %); replay click produced
  `experience_replayed` + new `view_id`; hidden-tab pause stored
  `reason=background` at 1.28 s watched / 26 % progress.
- Live smoke: collector on an ephemeral port; `npm run simulate` sent 24 events in
  batches of 5, queue drained to 0, store 284 → 308; JSON/CSV/platform/category/music filters correct.
- Seed is byte-identical across runs; privacy is asserted at rest (no PII strings in
  the NDJSON) and through HTTP.
- Known verification limits: no CI, no E2E suite in the repo, browser checks manual;
  a backgrounded preview tab can throttle video, and native `ended` was not reached
  in that specific tab (completion-by-threshold was verified instead).

---

## 10. Known limitations (input for "what is left")

**Product / UI**
- The dashboard is read-only: no saved views, drill-down or authentication.
- No resume-from-position or playlist behaviour beyond `playlist_started`.

**Server / scale**
- Single-process file store: whole log in memory, no rotation/compaction/`fsync`,
  no retention, no multi-instance safety.
- No auth, tenant isolation, rate limiting or request signing; admin endpoints on
  by default for local use.
- No schema migrations beyond `schema_version: 1`; no deployment packaging or CI.

**Privacy / compliance**
- No consent gate, DNT/GPC handling, data-subject deletion or retention policy.
- Error \`message\` and \`code\` are still pattern-scrubbed free text; a name typed
  there could survive if it matches no known pattern. \`reason\` and engagement
  \`value\` no longer accept free text.

**Analytics semantics**
- Completion trusts a client `experience_completed` event even with low watch
  (by spec; exposed via `completion_basis`).
- Watch time counts media seconds, so 2× playback accrues 2× watch per wall second.
- `replays` (extra views) and `replay_events` (client-observed) can differ.
- The abandoned-view sweeper runs once at startup and then every 60 seconds, so
  a restart closes stale views before the collector serves. A completion that
  races a sweep always wins: the sweep re-checks after flushing in-flight writes,
  and a completed view is never classified as abandoned or `abandoned_closed`.
- Events sent for a swept `view_id` still join that closed view; clients should
  start a new view after the inactivity timeout.
- No semantic dedupe of identical heartbeats with different `event_id`s.

**Client**
- One active view per tracker; two simultaneous videos unsupported.
- `sequence` resets per page load; no native Android/iOS SDKs.
- No bundler/TypeScript build; JSDoc `@ts-check` exists but `tsc` is not run.

**Engineering**
- Tests are unit/integration only; no Playwright/E2E, lint, coverage or CI.
- `npm run simulate` is a demo, not a load test.

---

## 11. Suggested next work

1. **Dashboard follow-ups**: per-Experience drill-down, chart export, cached
   report snapshots; Phase 1 reads `/api/report` directly.
2. **Production sink** behind the same `addMany` interface (object storage or
   warehouse) with retention/rotation.
3. **Consent & opt-out** (DNT/GPC, consent gate, deletion path).
4. **Ingest hardening** (auth/tenant keys, rate limits, idempotency keys, migrations).
5. **Scheduled sweeper**: move the timer to a cron/queue job and add a manual
   sweep endpoint for restarts and serverless deployments.
6. **Native SDK parity** emitting the same schema with offline queues.
7. **Engineering hygiene**: git history, CI (`test` + `check` + `verify:analytics`),
   lint/typecheck, Playwright smoke test of `/player`.

---

## 12. Quick troubleshooting reference

| Symptom | Cause / fix |
|---|---|
| `EADDRINUSE` | Port busy → `PORT=4180 npm start` |
| `/player` module error | `NODE_ENV=production` disables `/src/**` |
| No autoplay | Browser policy → press play manually |
| Fewer events than expected | Queue batches 20 / 8 s → Flush queue |
| `verify:analytics` empty | Run `npm run seed` first |
| Pause not labelled `background` | Browser kept audible video playing; no pause event exists |
| Tests fail | Node < 20.11 |

---

## 13. What to evaluate

- Are the four metric rules fully and correctly implemented, including seeks,
  partial views, repeated views and rapid switching?
- Does the event schema cover every field the task requires, and is anything
  redundant or missing?
- Are the privacy guarantees sufficient, and where can PII still leak?
- Is the collector/storage design acceptable for a prototype, and what is the
  smallest credible production replacement?
- Which gaps in §10 are essential for the deliverable versus nice-to-have?
- What are the highest-value improvements that keep the zero-dependency,
  standalone-Node constraint?
