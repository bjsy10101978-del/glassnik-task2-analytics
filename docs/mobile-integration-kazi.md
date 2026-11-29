# Glassnik Mobile Integration — Kazi (Android & iOS)

This is the handover for instrumenting Glassnik playback with **ExoPlayer
(Android)** and **AVPlayer (iOS)**. It matches `src/shared/event-schema.js` and
`src/server/server.js` exactly. No SDK or build step is provided: post JSON from
your existing networking layer.

- Collector default: `http://127.0.0.1:4173` (`PORT`, `HOST` configurable).
- Contract version: `schema_version: 1`.
- All event and metric names are canonical; unknown types are rejected.

---

## 1. Endpoint and transport

| Item | Value |
|---|---|
| Method / path | `POST /api/events` |
| Full local URL | `http://127.0.0.1:4173/api/events` (device: use your computer's LAN IP) |
| Headers | `Content-Type: application/json` (required); `Accept: application/json` (optional) |
| Body | `{ "events": [ ... ] }` — an envelope is recommended |
| Max events per request | **200** |
| Max body size | **512 KB** (512 × 1024 bytes) |
| Auth | None in the prototype. Production will inject creator identity server-side; mobile events are anonymous |

A single event object or a bare array is also accepted, but always send the
envelope so the shape is unambiguous.

### Status codes

| Status | Meaning | Client action |
|---|---|---|
| `202 Accepted` | At least one event was accepted, or was a duplicate `event_id`. Body reports `received`, `accepted`, `duplicates`, `rejected`, `rejected_reasons`, `warnings` | Remove the batch from the queue |
| `422 Unprocessable Entity` | Every event was rejected (schema/validation). Body lists up to 5 reasons | Do **not** retry blindly; log the reasons and fix the payload |
| `400 Bad Request` | Malformed JSON, not an event/array/envelope, or **more than 200 events** | Fix the body; retrying unchanged will fail again |
| `413 Payload Too Large` | Body exceeded 512 KB | Split into smaller batches (≤ 200 events, ≤ 512 KB) |
| `415 Unsupported Media Type` | `Content-Type` was not JSON/text | Send `application/json` |
| `405 Method Not Allowed` | Used a method other than POST | Use POST |

Duplicates are safe: the server deduplicates on `event_id`, so a retry after a
timeout is counted as `duplicates`, not as a second view.

### Retry and backoff

- Retry on network failure, timeout, `429`, or `5xx` — not on `400`/`413`/`415`/`422`.
- Exponential backoff: **1 s, 2 s, 4 s** (cap 60 s), then keep the batch locally
  and try again on the next flush or connectivity change.
- The reference web queue (`src/client/event-queue.js`) retries any failed
  response up to **3 times** with 1 s/2 s/4 s delays and persists pending events
  in `localStorage`. On mobile, treat non-`429` `4xx` responses as terminal
  (log the reasons and fix the payload); mirror the retry and persistence
  behaviour, not the web queue's retry-everything policy.
- Reuse the same `event_id` values when retrying so the collector can dedupe.
- Flush with `sendBeacon` (web) or a short background task (mobile) on
  background/terminate; a final partial batch is better than a lost session.

---

## 2. Event lifecycle

Fields marked **required** must be present. `event_id` is optional because the
server generates one, but you should generate an opaque id per event for dedupe.

**Common to every event**

| Field | Required | Notes |
|---|---|---|
| `event_type` | yes | One of the canonical names below |
| `session_id` | yes | Opaque per app launch/session; keep it stable for the session |
| `event_id` | recommended | Opaque, unique per event, ≤ 128 chars |
| `occurred_at` | recommended | ISO-8601 with offset, e.g. `2026-11-28T09:15:03.120Z`. Server uses its own time if missing/invalid and clamps values more than 5 minutes in the future |
| `viewer_id` | optional | Opaque stable anonymous id (`viewer-<uuid>`); never a device identifier |
| `device_platform` | recommended | **`"android"` or `"ios"`** |
| `sequence` | optional | Monotonic per app session, helps ordering within the same millisecond |
| `context` | optional | `{ category_id, place_id, destination_id }` (unknown keys dropped) |

**Playback events** additionally require `experience_id` and `view_id`, and
carry the playback facts. `watch_duration_seconds` is **cumulative for the
view** (see §3).

| Event | When to send | Required playback fields | Optional / notes |
|---|---|---|---|
| `experience_started` | First frame is about to play (one per view) | `experience_id`, `view_id`, `video_duration_seconds` | `time_to_first_play_ms` (time-to-first-frame), `position_seconds` (resume point), `music_enabled` |
| `experience_progress` | Every 5–15 s while playing (throttle; not per frame) | `experience_id`, `view_id`, `watch_duration_seconds`, `position_seconds`, `progress_percent`, `video_duration_seconds` | `stall_count`, `buffering_seconds`, `music_enabled` |
| `experience_paused` | Player pauses | `experience_id`, `view_id` | `reason`: `background`, `user`, `seek`, `other`; include cumulative watch/position |
| `experience_resumed` | Playback resumes | `experience_id`, `view_id` | Include cumulative watch/position |
| `experience_completed` | Player reports end of media | `experience_id`, `view_id`, `watch_duration_seconds`, `position_seconds`, `progress_percent` | `reason`: `ended` (or `loop` for a loop) |
| `experience_replayed` | Playback restarts on the same Experience | `experience_id`, `view_id`, plus `replay_of_view_id` | `reason: "loop"`; then start a fresh view |
| `experience_skipped` | Viewer leaves before finishing | `experience_id`, `view_id` | `reason`: `user`, `background`, `seek`, `viewer_switched_experience`, `other`. **Never send `inactivity`** — that is reserved for the server sweeper |
| `experience_error` | Playback/network/decode failure | `experience_id`, `view_id`, `error.type` | `error`: `{ type, code?, message?, fatal? }`; no stack traces |
| `experience_engagement` | Like/share/save/comment/reaction | `experience_id`, `view_id` | `engagement.action`: `like`, `unlike`, `share`, `save`, `unsave`, `comment`, `reaction`; `value` short token/emoji; comment text is replaced by `has_text: true` |
| `music_enabled` / `music_disabled` | User toggles the music layer | none (navigation event) | Also put `music_enabled: true/false` on playback events so per-view state is known |
| `category_selected` | User picks a category | none | `context.category_id` (expected) |
| `place_selected` | User picks a place | none | `context.place_id` (expected) |
| `destination_selected` | User picks a destination | none | `context.destination_id` (expected) |
| `playlist_started` | A playlist starts | none | `experience_id` optional |
| `premium_page_viewed` | Premium page opened | none | `experience_id` optional |

`replay_of_view_id` is the previous `view_id`; the replay itself is a **new
view** with a new `view_id`.

### Payload examples

```json
{
  "events": [
    {
      "event_id": "evt-android-0001",
      "event_type": "experience_started",
      "session_id": "sess-8f2c",
      "viewer_id": "viewer-5b1d9c2e-4a77-4d18-9f31-0a1e2b3c4d5e",
      "device_platform": "android",
      "experience_id": "exp-tokyo-ramen-run",
      "view_id": "view-9a31",
      "occurred_at": "2026-11-28T09:15:03.120Z",
      "video_duration_seconds": 10,
      "position_seconds": 0,
      "watch_duration_seconds": 0,
      "progress_percent": 0,
      "time_to_first_play_ms": 412,
      "music_enabled": true
    },
    {
      "event_id": "evt-android-0002",
      "event_type": "experience_progress",
      "session_id": "sess-8f2c",
      "viewer_id": "viewer-5b1d9c2e-4a77-4d18-9f31-0a1e2b3c4d5e",
      "device_platform": "android",
      "experience_id": "exp-tokyo-ramen-run",
      "view_id": "view-9a31",
      "occurred_at": "2026-11-28T09:15:13.120Z",
      "video_duration_seconds": 10,
      "position_seconds": 6.4,
      "watch_duration_seconds": 6.4,
      "progress_percent": 64,
      "stall_count": 1,
      "buffering_seconds": 0.8,
      "music_enabled": true
    }
  ]
}
```

iOS background pause and archive flush:

```json
{
  "events": [
    {
      "event_id": "evt-ios-0042",
      "event_type": "experience_paused",
      "session_id": "sess-ios-31c0",
      "viewer_id": "viewer-0d6b21f9-2a44-4c8e-b6a7-59f4c0e2d913",
      "device_platform": "ios",
      "experience_id": "exp-kyoto-river-walk",
      "view_id": "view-ios-77b2",
      "occurred_at": "2026-11-28T09:18:44.002Z",
      "reason": "background",
      "video_duration_seconds": 10,
      "position_seconds": 3.2,
      "watch_duration_seconds": 3.2,
      "progress_percent": 32
    },
    {
      "event_id": "evt-ios-0043",
      "event_type": "experience_engagement",
      "session_id": "sess-ios-31c0",
      "viewer_id": "viewer-0d6b21f9-2a44-4c8e-b6a7-59f4c0e2d913",
      "device_platform": "ios",
      "experience_id": "exp-kyoto-river-walk",
      "view_id": "view-ios-77b2",
      "occurred_at": "2026-11-28T09:18:45.002Z",
      "engagement": { "action": "like" }
    }
  ]
}
```

Comment (text never sent):

```json
{
  "event_type": "experience_engagement",
  "session_id": "sess-ios-31c0",
  "viewer_id": "viewer-0d6b21f9-2a44-4c8e-b6a7-59f4c0e2d913",
  "device_platform": "ios",
  "experience_id": "exp-kyoto-river-walk",
  "view_id": "view-ios-77b2",
  "engagement": { "action": "comment", "has_text": true }
}
```

---

## 3. Watch-time and completion rules

The server takes the **maximum cumulative `watch_duration_seconds`** in a view;
it never sums heartbeats and never infers watch time from completion.

- Count only media seconds actually played. Exclude paused time, buffering/stall
  time, and forward/backward jumps.
- Send it cumulatively per view (`watch=6.4`, then `9.9`), not deltas.
- Android (ExoPlayer): accumulate while `playWhenReady` and `STATE_READY`, and
  ignore deltas across a seek. `PlaybackStats` totals are useful but must not
  include rebuffer time in watch seconds.
- iOS (AVPlayer): use a periodic time observer, accumulate deltas only while
  `timeControlStatus == .playing`, and reset the reference position after a seek.
- `progress_percent = position / duration × 100`, clamped to `0…100`.
- Completion is an `experience_completed` event **or** (`progress ≥ 95 %` and
  watched ≥ 90 % of duration). A seek to the end alone is not a completion, so
  do not fake it.
- Watch time is capped at the Experience duration.

**View ids and inactivity**

- One `view_id` per playback attempt; a replay or a new playback gets a **new**
  `view_id`.
- If the app is idle for the abandonment timeout (default **30 minutes**,
  `ABANDON_AFTER_MS`), the server appends a terminal
  `experience_skipped` (`reason=inactivity`). If playback resumes later, start a
  **new** `view_id`; late events for a swept view still join the closed view.
- Generate `view_id` as an opaque random value, never a device identifier.

**Backgrounding**

- On `onStop` / `applicationDidEnterBackground`, send `experience_paused` with
  `reason: "background"` and the current cumulative watch/position.
- Flush the local queue at that moment (and on terminate). `reason` is an enum:
  anything else becomes `other`.

### Platform mapping

| Concern | Android (ExoPlayer) | iOS (AVPlayer) |
|---|---|---|
| Start | `onPlaybackStateChanged(STATE_READY)` with `playWhenReady` | `.status == .readyToPlay` and the first non-zero time tick |
| First frame | `onRenderedFirstFrame` → `time_to_first_play_ms` | First `addPeriodicTimeObserver`/boundary callback at t > 0 |
| Progress | `currentPosition` from a periodic handler (5–15 s) | `addPeriodicTimeObserver` reading `currentTime().seconds` |
| Stall | `STATE_BUFFERING` transitions; cross-check `PlaybackStats.totalRebufferTimeMs` | `playbackStalledNotification` or `timeControlStatus == .waitingToPlayAtSpecifiedRate` |
| Pause / background | `onIsPlayingChanged(false)` plus lifecycle `onStop` | `timeControlStatus` change plus `didEnterBackgroundNotification` |
| Seek | `onPositionDiscontinuity` / `seekTo`; reset the watch reference | `seek(to:)` completion; reset the observer reference |
| End / loop | `STATE_ENDED`; `repeatMode` for loops | `AVPlayerItemDidPlayToEndTime`; `actionAtItemEnd` for loops |
| Final flush | WorkManager, foreground service or app-scoped coroutine | `beginBackgroundTask` around the last flush |

---

## 4. Playback quality

| Field | Where | Meaning |
|---|---|---|
| `time_to_first_play_ms` | `experience_started` (alias `startup_ms`) | Time from `start()`/`prepare()` to the first rendered frame. Report once per view |
| `stall_count` | progress/completed events | **Cumulative** number of stalls in the view (max 1000) |
| `buffering_seconds` | progress/completed events | **Cumulative** buffering time in seconds |

The report takes the maximum of each cumulative value, so periodic snapshots are
safe and do not double count.

---

## 5. Privacy guardrails (strict)

- Identifiers must be opaque and match `[A-Za-z0-9._:-]+`, ≤ 128 characters.
  That applies to `session_id`, `viewer_id`, `view_id`, `event_id` and the
  context ids.
- **Never send**: names, emails, phone numbers, raw IPs, GPS/latitude/longitude,
  IDFA/GAID, IMEI, UDID, device serials, advertising ids, stack traces, or raw
  comment text. The collector strips known private fields and rebuilds every
  event from an allowlist, but do not rely on that — do not collect them.
- `viewer_id` must be an app-generated random UUID (for example
  `viewer-5b1d9c2e-...`), not a hardware or advertising identifier. If you do not
  need cross-session attribution, omit it and use `session_id` only.
- Comment text stays on-device: send `{ "action": "comment", "has_text": true }`.
- Error messages are scrubbed server-side; still avoid embedding tokens, emails
  or media URLs with signatures.

---

## 6. Local verification with curl

Start the collector (from the project root):

```bash
npm start                 # http://127.0.0.1:4173
```

Health and catalogue:

```bash
curl -s http://127.0.0.1:4173/api/health
curl -s http://127.0.0.1:4173/api/experiences
```

Post one Android start event:

```bash
curl -i -X POST http://127.0.0.1:4173/api/events \
  -H 'Content-Type: application/json' \
  -d '{
    "events": [{
      "event_id": "curl-android-1",
      "event_type": "experience_started",
      "session_id": "sess-curl-android",
      "viewer_id": "viewer-curl-1",
      "device_platform": "android",
      "experience_id": "exp-tokyo-ramen-run",
      "view_id": "view-curl-android-1",
      "video_duration_seconds": 10,
      "position_seconds": 0,
      "watch_duration_seconds": 0,
      "progress_percent": 0
    }]
  }'
```

Post an iOS completion and confirm the report moves:

```bash
curl -s -X POST http://127.0.0.1:4173/api/events \
  -H 'Content-Type: application/json' \
  -d '{
    "events": [{
      "event_id": "curl-ios-1",
      "event_type": "experience_completed",
      "session_id": "sess-curl-ios",
      "viewer_id": "viewer-curl-2",
      "device_platform": "ios",
      "experience_id": "exp-tokyo-ramen-run",
      "view_id": "view-curl-ios-1",
      "video_duration_seconds": 10,
      "position_seconds": 10,
      "watch_duration_seconds": 9.8,
      "progress_percent": 100
    }]
  }'

curl -s 'http://127.0.0.1:4173/api/report?range=all&platform=ios' | head -c 600
```

Status-code checks Kazi can run:

```bash
# 400: too many events (201)
python3 - <<'PY' | curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:4173/api/events -H 'Content-Type: application/json' --data-binary @-
import json
print(json.dumps({"events": [{"event_type": "experience_started", "session_id": "s"}] * 201}))
PY

# 415: wrong content type
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:4173/api/events \
  -H 'Content-Type: text/csv' --data 'nope'

# 422: every event invalid
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:4173/api/events \
  -H 'Content-Type: application/json' --data '{"events":[{"event_type":"nope","session_id":"s"}]}'
```

Retry proof: send the same payload twice and check `duplicates` in the `202`
response; the view count in `/api/report` must not increase.

For creator-scoped checks, use `GET /api/creator/report?videographer_id=...` or
the `x-videographer-id` header. Mobile playback events are creator-neutral; the
Experience catalogue maps each Experience to its videographer.

---

## 7. Definition of done for the mobile integration

- `experience_started` with `device_platform` `android`/`ios` reaches the
  collector and appears in `/api/report?platform=android` (or `ios`).
- Cumulative watch time matches the player's played media time within one
  heartbeat interval, and a seek does not increase it.
- A completed playback lands in `completed_views`; a backgrounded session sends
  `experience_paused` with `reason=background` and flushes its queue.
- Replaying produces a new `view_id` and a replay count.
- Startup/stall facts appear in the report's quality block.
- No private field is present in `data/events.ndjson` after a test run.
