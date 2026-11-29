# Glassnik viewing events — integration notes

Phase 1 is a standalone Node.js prototype: no framework, no runtime dependencies.

## Flow

```
video element
  -> ExperienceTracker   (src/client/index.js)   one view_id per playback, dedupe guards
  -> EventQueue          (src/client/event-queue.js)  20 events / 8 s, localStorage, retry, sendBeacon
  -> POST /api/events    (src/server/server.js)   normalise + privacy scrub + dedupe by event_id
  -> EventStore          (src/server/store.js)    append-only data/events.ndjson
  -> buildReport         (src/shared/metrics.js)  view-level metrics
```

## Attaching to a video element

```js
import { createTracker } from '/src/client/index.js';

const { tracker, detach } = createTracker({ endpoint: '/api/events' });
const video = document.querySelector('video');
const stop = tracker.attachVideo(video, { experienceId: 'exp-tokyo-ramen-run' });
```

`attachVideo` listens to `play`, `playing`, `pause`, `ended`, `timeupdate`,
`seeking`, `waiting`, `error`, `loadedmetadata` and `durationchange`, so a real
browser session emits `experience_started`, throttled `experience_progress`,
`experience_paused`/`experience_resumed`, `experience_completed` (once),
`experience_replayed` on a loop and `experience_error` for media failures.
A pause while the page is hidden is emitted with `reason=background`; a viewer
pause uses `reason=user`.

The collector serves a minimal player at `/player` (and links it from `/`). It
loads the catalogue from `/api/experiences`, attaches the tracker to one
`<video>`, and prints every queued event, so a foreground session can be watched
end to end. Pass
`experienceId` as a function when the same element swaps source between
Experiences. The returned function detaches every listener. During development
the collector serves `/src/**` so a page can import the tracker without a
bundler.

## Canonical events

Playback: `experience_started`, `experience_progress`, `experience_completed`,
`experience_replayed`, `experience_paused`, `experience_resumed`,
`experience_error`, `experience_engagement`, `experience_skipped`.

Navigation: `category_selected`, `place_selected`, `destination_selected`,
`music_enabled`, `music_disabled`, `playlist_started`, `premium_page_viewed`.

Every event carries `event_id`, `schema_version`, `event_type`, `occurred_at`
(ISO timestamp), `occurred_date` (UTC date), `session_id`, `device_platform`
(`android` | `ios` | `web`) and optional `viewer_id`, `sequence`, `context`.
Playback events also carry `experience_id`, `view_id`,
`video_duration_seconds`, `watch_duration_seconds` (cumulative),
`position_seconds` and `progress_percent`.

## Privacy

The collector rebuilds each event from an allowlist; unknown keys are never
copied. On top of that:

- names, emails, phone numbers, IPs, geo coordinates, device serials, raw user
  agents, tokens and stack traces are stripped (and reported in `warnings`);
- free text (`reason`, error `message`/`code`, engagement `value`) is scrubbed
  of emails, phone numbers, IP addresses, card-like numbers, URL query strings
  and stack frames;
- comment text is never stored — only `engagement.has_text`;
- identifiers must be opaque (`[A-Za-z0-9._:-]`), so an email cannot become a
  `viewer_id` or `session_id`.

## Storage

`data/events.ndjson` is append-only, one event per line. Writes are serialised
and ids deduplicated in memory and across reloads. Corrupt lines are skipped on
load. `npm run reset` truncates the file; `npm run seed` rewrites it from the
deterministic demo generator.

This is a development store. For production, replace `EventStore` with a
durable append-only sink (for example object storage or a warehouse table
partitioned by day) behind the same `addMany` interface, and keep the report API
reading from a copy that is rebuilt offline. The event schema and
`src/shared/metrics.js` do not change.

## Environment

See `.env.example`: `PORT`, `HOST`, `DATA_DIR`, `AUTO_SEED`, `ALLOW_ADMIN`,
`CORS_ORIGIN`. Admin endpoints (`/api/admin/seed`, `/api/admin/reset`) should be
disabled outside local development.

## Future Integration Dependencies

Phase 1 reads everything from one static `data/experiences.json` and identifies
viewers with a generated anonymous session. The following integrations are
expected before production; none of them changes the event schema or
`src/shared/metrics.js`.

### Backend metadata feed (`category_id`, `place_id`, `destination_id`)

Today the catalogue file supplies `id`, `title`, `duration_seconds`,
`category_id`, `place_id`, `destination_id`, `video_url` and `poster_url`. A
production backend should own that metadata and push it through a small read
interface:

- `GET /api/experiences` should be served from the catalogue service, with a
  short cache (60 s) and an ETag.
- The collector needs a *duration map* (`id` → `duration_seconds`) at ingest and
  report time, because the catalogue duration is authoritative for completion
  percentages and watch-time caps. Keep the map refreshed on a timer or
  subscribe to catalogue changes; fall back to the client-reported duration and
  surface `unknown_duration_views` when an id is missing.
- `category_id`, `place_id` and `destination_id` are opaque strings. Validate
  them with the same `[A-Za-z0-9._:-]{1,96}` rule used by `normalizeEvent`, and
  never join personal data onto them.
- If IDs are renamed, keep an alias table for historical reports rather than
  rewriting stored events (the log is append-only).

### Authenticated viewer IDs

Anonymous `session_id` is always present; `viewer_id` currently exists only when
a client passes one. Production should supply it from the authenticated session,
never from a request body:

- The tracker should receive `viewer_id` from the server-rendered page (an
  opaque account identifier, not an email or phone number). `normalizeEvent`
  already rejects anything that is not an opaque identifier, so an email cannot
  become a viewer id.
- Prefer a rotating, per-tenant viewer key over a raw account id, and document
  the mapping in the identity service. `countReplays` only needs equality, so a
  stable pseudonym is sufficient.
- Keep `session_id` independent of the viewer so one person across two devices
  is one viewer but two sessions (`returning_viewers` relies on that).
- Do not store IP addresses or user agents to link sessions; the schema strips
  them deliberately. If fraud analysis needs them, keep that in a separate
  security log with its own retention policy.

### Video CDN

`video_url` currently points at `/media/*.mp4` served by the collector. Moving
playback to a CDN should not change analytics:

- Keep `video_url` in the catalogue as an absolute HTTPS URL, and keep
  `/media/*` only as a local fallback.
- The tracker needs the real duration. Prefer catalogue
  `duration_seconds`; the CDN response's `Content-Duration` or the element's
  `durationchange` value is only a fallback.
- Send CORS headers from the CDN for the player origin and allow `Range`
  requests. The tracker never reads video bytes, only the element's events.
- Signed URLs must not be logged: the event schema has no URL field, and error
  messages are scrubbed of query strings. Keep CDN tokens out of `error.code`
  and `error.message` (they are capped and sanitised, but a token is still a
  secret).
- Expect more `network_error`, `buffer_stall` and `src_not_supported` events
  during rollout; the failure-rate KPI and `/dashboard` error table are the
  first place to watch.


## Phase 1.2 integration notes

### Report filters

`GET /api/report` now accepts `platform`, `category`, `place`, `destination`
and `music` in addition to `range`/`from`/`to`. The response also carries
filtered `categories`, `places` and `destinations` comparison rows, so a
consumer can compare dimensions without issuing one request per value. The
dashboard uses the same endpoint, so an internal dashboard and a future
videographer view can share the aggregation and differ only in interface and
access checks.

### Music

Send `music_enabled` as a boolean on every video event (or at least on
`experience_started`). It is view state, not an event count: a toggle mid-view
should update the field on subsequent events, and the last value wins for that
view. Do not send `false` when the app simply has no music feature yet — omit
the field so the report can keep those views in `unknown`.

### Playback quality

Native players should send:

- `time_to_first_play_ms` on the first `experience_started` of a view (time
  from load/ready to first rendered frame or first play);
- cumulative `stall_count` and `buffering_seconds` on progress/completed
  events, or at least on the terminal event.

The collector takes the maximum in each view, so periodic cumulative snapshots
are safe. Capped values are ignored with a warning.

### Abandonment

The collector sweeps once at startup and then every 60 seconds
(`SWEEP_INTERVAL_MS`; set `0` to disable the sweeper) and closes any started
view whose last event is at least `ABANDON_AFTER_MS` old (default 30 minutes).
Closure appends one server-side `experience_skipped` event with
`reason=inactivity`, so downstream storage sees a real terminal event. Before
writing, a sweep waits for in-flight batches and re-checks the committed log, so
a view that just completed is left alone. If a completion still lands after the
closure, the view is reported as completed and never as abandoned. The report
still applies the same idle rule as a fallback for old data, and
`abandoned_closed_views` counts the views the sweeper has closed.

Clients should still send a terminal event on background/unload when they can
(use a real reason such as `background` or `unload`, not `inactivity`, which is
reserved for the sweeper). Once a view has been swept, the client should start
a new `view_id` if playback resumes; late events for a swept view are accepted
but do not reopen it.

`POST /api/admin/sweep` runs the same sweep on demand (useful after a restart
in a serverless deployment). It is gated by `ALLOW_ADMIN` and returns `403`
when admin endpoints are disabled, plus `{ swept, skipped, events,
swept_total, last_swept_at }` on success.

### Creator-scoped reports

Each Experience in `data/experiences.json` declares a `videographer_id` and a
`creator_label`. `GET /api/creator/report` returns the normal report shape
restricted to that creator:

```bash
curl -s 'http://127.0.0.1:4173/api/creator/report?range=30d&videographer_id=vid-creator-01'
curl -s -H 'x-videographer-id: vid-creator-01'   'http://127.0.0.1:4173/api/creator/report?range=30d&format=csv'
```

The query parameter and header are equivalent; the endpoint returns `400` if
neither is present. Unknown ids return zeroed statistics rather than an error,
and never fall back to platform-wide totals. Scoping filters the catalogue
first, so another creator's Experiences, events, views, funnel, daily rows,
filter options and CSV rows are all excluded; `event_count` is the scoped event
count. The prototype selector on `/creator` stands in for identity.

**Production auth injection.** Do not accept `videographer_id` from the browser
in production without verification. Put the collector behind middleware that
resolves the session/JWT, maps the subject to a creator id, and injects it
server-side:

```js
// Pseudocode: runs before the collector's handler.
const session = verifySession(req);            // 401 when absent/invalid
const creator = await creators.findBySubject(session.sub);
if (!creator) return res.writeHead(403).end();
req.headers['x-videographer-id'] = creator.id; // verified, not user-supplied
```

Strip any client-supplied `x-videographer-id` before this step, and derive the
value only from the verified identity. The collector gives the header precedence
over the `videographer_id` query parameter, so middleware must overwrite the
header **and** remove or ignore any client-supplied query value; otherwise a
browser could change its own scope. Creator ids are validated as opaque
`[A-Za-z0-9._:-]+` strings up to 128 characters (`400` otherwise). The literal
string `all` is not a wildcard: it scopes to a creator that does not exist and
returns empty statistics. The same middleware should remove the prototype's
creator selector or populate it from the authenticated creator.

### Persistent anonymous viewer ids

`createTracker({ persistViewerId: true })` stores one opaque random
`viewer-<uuid>` in `localStorage` under `glassnik:viewer:v1`, so replays and
returning viewers survive browser sessions. It is opt-in because a stable id is
a privacy trade-off: it links sessions on one browser. The id is not a name,
email, IP, device serial or advertising identifier, and the schema only accepts
`[A-Za-z0-9._:-]+`. Provide an explicit `viewerId` to override it (for example
from an authenticated account), clear the key on consent withdrawal, and prefer
`session_id`-only tracking when cross-session attribution is not needed.
