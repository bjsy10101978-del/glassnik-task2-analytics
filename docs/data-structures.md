# Data structures — Event, View and Report

Phase 1 uses three payload shapes:

| Shape | Produced by | Consumed by |
|---|---|---|
| **Event** | browser tracker, `normalizeEvent` | collector, `buildViews` |
| **View** | `buildViews` | `aggregateViews`, report rows |
| **Report** | `buildReport` | `/api/report`, `/dashboard` |

All timestamps are ISO-8601 UTC strings. All durations are seconds. Unknown
fields are never copied into an Event: the collector rebuilds each event from an
allowlist.

---

## 1. Event

One record per analytics fact, stored as one line of `data/events.ndjson`.

### 1.1 Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://glassnik.example/schemas/event.json",
  "title": "Glassnik viewing event",
  "type": "object",
  "additionalProperties": false,
  "required": ["event_id", "schema_version", "event_type", "occurred_at", "occurred_date", "session_id", "device_platform"],
  "properties": {
    "event_id": { "type": "string", "pattern": "^[A-Za-z0-9._:-]+$", "maxLength": 128 },
    "schema_version": { "const": 1 },
    "event_type": {
      "enum": [
        "experience_started", "experience_progress", "experience_completed",
        "experience_replayed", "experience_paused", "experience_resumed",
        "experience_error", "experience_engagement", "experience_skipped",
        "category_selected", "place_selected", "destination_selected",
        "music_enabled", "music_disabled", "playlist_started", "premium_page_viewed"
      ]
    },
    "occurred_at": { "type": "string", "format": "date-time" },
    "occurred_date": { "type": "string", "format": "date" },
    "received_at": { "type": "string", "format": "date-time" },
    "session_id": { "type": "string", "pattern": "^[A-Za-z0-9._:-]+$", "maxLength": 128 },
    "viewer_id": { "type": "string", "pattern": "^[A-Za-z0-9._:-]+$", "maxLength": 128 },
    "device_platform": { "enum": ["android", "ios", "web"] },
    "sequence": { "type": "integer", "minimum": 0 },
    "context": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "category_id": { "type": "string", "maxLength": 96 },
        "place_id": { "type": "string", "maxLength": 96 },
        "destination_id": { "type": "string", "maxLength": 96 }
      }
    },
    "experience_id": { "type": "string", "pattern": "^[A-Za-z0-9._:-]+$", "maxLength": 128 },
    "view_id": { "type": "string", "pattern": "^[A-Za-z0-9._:-]+$", "maxLength": 128 },
    "video_duration_seconds": { "type": "number", "minimum": 0, "maximum": 86400 },
    "watch_duration_seconds": { "type": "number", "minimum": 0, "maximum": 86400 },
    "position_seconds": { "type": "number", "minimum": 0, "maximum": 86400 },
    "progress_percent": { "type": "number", "minimum": 0, "maximum": 100 },
    "replay_of_view_id": { "type": "string", "pattern": "^[A-Za-z0-9._:-]+$" },
    "reason": {
      "enum": ["ended", "user", "background", "viewer_switched_experience", "seek", "error", "unload", "loop", "other"]
    },
    "error": {
      "type": "object",
      "additionalProperties": false,
      "required": ["type", "fatal"],
      "properties": {
        "type": { "type": "string", "maxLength": 64 },
        "message": { "type": "string", "maxLength": 300 },
        "code": { "type": "string", "maxLength": 64 },
        "fatal": { "type": "boolean" }
      }
    },
    "engagement": {
      "type": "object",
      "additionalProperties": false,
      "required": ["action"],
      "properties": {
        "action": { "enum": ["like", "unlike", "share", "save", "unsave", "comment", "reaction"] },
        "value": { "type": ["string", "number"] },
        "has_text": { "type": "boolean" }
      }
    }
  }
}
```

Rules enforced by `normalizeEvent`:

- Playback events require `experience_id` and `view_id`; all events require `session_id`.
- `progress_percent` is derived from `position / duration` when omitted and clamped to 0–100.
- Watch and position are capped at the catalogue duration.
- `reason` is an enum (`ended`, `user`, `background`, `viewer_switched_experience`,
  `seek`, `error`, `unload`, `loop`, `inactivity`, `other`). Unknown values become
  `other` with a warning, so free text cannot persist. `inactivity` is written by
  the collector's abandoned-view sweeper.
- `engagement.value` is a short lowercase token (`^[a-z0-9][a-z0-9._:-]{0,15}$`) or an emoji
  sequence of at most 8 code points; anything else is dropped with a warning.
- Comment text is never stored; only `engagement.has_text` is recorded.

### 1.2 Example — progress heartbeat

```json
{
  "event_id": "evt-3f6a2c1e-8d4b-4c1a-9f2e-7b1d5a0c9e11",
  "schema_version": 1,
  "event_type": "experience_progress",
  "occurred_at": "2026-11-24T09:12:03.114Z",
  "occurred_date": "2026-11-24",
  "received_at": "2026-11-24T09:12:03.402Z",
  "session_id": "sess-8e2f1a44",
  "viewer_id": "viewer-0042",
  "device_platform": "web",
  "sequence": 12,
  "context": { "category_id": "dining", "place_id": "tokyo", "destination_id": "japan" },
  "experience_id": "exp-tokyo-ramen-run",
  "view_id": "view-c1d2e3f4",
  "video_duration_seconds": 10,
  "watch_duration_seconds": 4.2,
  "position_seconds": 4.2,
  "progress_percent": 42
}
```

### 1.3 Example — engagement and error

```json
{
  "event_id": "evt-engagement-1",
  "schema_version": 1,
  "event_type": "experience_engagement",
  "occurred_at": "2026-11-24T09:12:41.000Z",
  "occurred_date": "2026-11-24",
  "session_id": "sess-8e2f1a44",
  "viewer_id": "viewer-0042",
  "device_platform": "android",
  "experience_id": "exp-tokyo-ramen-run",
  "view_id": "view-c1d2e3f4",
  "engagement": { "action": "reaction", "value": "🔥" }
}
```

```json
{
  "event_id": "evt-error-1",
  "schema_version": 1,
  "event_type": "experience_error",
  "occurred_at": "2026-11-24T09:13:02.000Z",
  "occurred_date": "2026-11-24",
  "session_id": "sess-8e2f1a44",
  "viewer_id": "viewer-0042",
  "device_platform": "web",
  "experience_id": "exp-broken-stream-test",
  "view_id": "view-broken-1",
  "video_duration_seconds": 10,
  "watch_duration_seconds": 0,
  "position_seconds": 0,
  "progress_percent": 0,
  "error": {
    "type": "src_not_supported",
    "message": "The media resource could not be loaded",
    "code": "media-4",
    "fatal": true
  }
}
```

---

## 2. View

Internal aggregate: one started `view_id` plus every playback fact observed for
it. Produced by `buildViews(events, { experiences })`.

### 2.1 Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://glassnik.example/schemas/view.json",
  "title": "Glassnik view record",
  "type": "object",
  "required": [
    "view_id", "experience_id", "session_id", "platform", "startedAt",
    "duration", "watch", "position", "progress", "watchedPercent", "completed"
  ],
  "properties": {
    "view_id": { "type": "string" },
    "experience_id": { "type": "string" },
    "session_id": { "type": "string" },
    "viewer_id": { "type": "string" },
    "platform": { "enum": ["android", "ios", "web", "unknown"] },
    "context": { "type": "object" },
    "startedAt": { "type": "number", "description": "epoch ms of the first experience_started" },
    "endedAt": { "type": "number", "description": "epoch ms of the last event in the view" },
    "duration": { "type": "number", "description": "catalogue length, or the client-reported fallback" },
    "reported_duration": { "type": "number" },
    "watch": { "type": "number", "description": "maximum cumulative watch in the view" },
    "position": { "type": "number", "description": "furthest playhead position reached" },
    "progress": { "type": "number", "minimum": 0, "maximum": 100 },
    "watchedPercent": { "type": "number", "minimum": 0, "maximum": 100 },
    "completed": { "type": "boolean" },
    "completion_basis": { "enum": ["event", "threshold", null] },
    "replay_of_view_id": { "type": "string" },
    "pauseCount": { "type": "integer" },
    "resumeCount": { "type": "integer" },
    "skipCount": { "type": "integer" },
    "replayEventCount": { "type": "integer" },
    "errors": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "type": { "type": "string" },
          "code": { "type": "string" },
          "fatal": { "type": "boolean" },
          "message": { "type": "string" },
          "at": { "type": "number" }
        }
      }
    },
    "engagements": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "action": { "type": "string" },
          "value": { "type": ["string", "number"] },
          "at": { "type": "number" }
        }
      }
    },
    "startedAtIso": { "type": "string", "format": "date-time" },
    "endedAtIso": { "type": "string", "format": "date-time" }
  }
}
```

### 2.2 Example

```json
{
  "view_id": "view-c1d2e3f4",
  "experience_id": "exp-tokyo-ramen-run",
  "session_id": "sess-8e2f1a44",
  "viewer_id": "viewer-0042",
  "platform": "web",
  "context": { "category_id": "dining", "place_id": "tokyo", "destination_id": "japan" },
  "startedAt": 1795521120000,
  "endedAt": 1795521130500,
  "duration": 10,
  "reported_duration": 10,
  "watch": 9.8,
  "position": 10,
  "progress": 100,
  "watchedPercent": 98,
  "completed": true,
  "completion_basis": "event",
  "pauseCount": 1,
  "resumeCount": 1,
  "skipCount": 0,
  "replayEventCount": 0,
  "errors": [],
  "engagements": [{ "action": "reaction", "value": "🔥", "at": 1795521121800 }],
  "startedAtIso": "2026-11-24T09:12:00.000Z",
  "endedAtIso": "2026-11-24T09:12:10.500Z"
}
```

---

## 3. Report

Response of `GET /api/report` and the only data source for `/dashboard`.

### 3.1 Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://glassnik.example/schemas/report.json",
  "title": "Glassnik analytics report",
  "type": "object",
  "required": [
    "schema_version", "generated_at", "abandon_after_seconds", "range",
    "filters", "filter_options", "event_count", "view_count",
    "views_in_range", "funnel", "overview", "experiences", "daily",
    "platforms", "categories", "places", "destinations", "errors", "recent"
  ],
  "properties": {
    "schema_version": { "const": 1 },
    "generated_at": { "type": "string", "format": "date-time" },
    "abandon_after_seconds": { "type": "integer", "minimum": 0 },
    "range": {
      "type": "object",
      "properties": {
        "label": { "type": "string" },
        "from": { "type": ["string", "null"], "format": "date-time" },
        "to": { "type": "string", "format": "date-time" }
      }
    },
    "filters": {
      "type": "object",
      "properties": {
        "platform": { "enum": ["all", "web", "android", "ios"] },
        "category": { "type": "string" },
        "place": { "type": "string" },
        "destination": { "type": "string" },
        "music": { "enum": ["all", "on", "off", "unknown"] }
      }
    },
    "filter_options": {
      "type": "object",
      "properties": {
        "categories": { "type": "array", "items": { "type": "string" } },
        "places": { "type": "array", "items": { "type": "string" } },
        "destinations": { "type": "array", "items": { "type": "string" } }
      }
    },
    "event_count": { "type": "integer" },
    "view_count": { "type": "integer" },
    "views_in_range": { "type": "integer" },
    "overview": {
      "type": "object",
      "required": ["starts", "completed_views", "completion_rate", "completion_percent", "total_watch_seconds", "average_watch_seconds", "average_progress_percent", "average_watched_percent", "replays", "replay_events", "engagement", "errors", "platforms"],
      "properties": {
        "starts": { "type": "integer" },
        "completed_views": { "type": "integer" },
        "completion_rate": { "type": "number", "minimum": 0, "maximum": 1 },
        "completion_percent": { "type": "number", "minimum": 0, "maximum": 100 },
        "total_watch_seconds": { "type": "number" },
        "average_watch_seconds": { "type": "number" },
        "average_progress_percent": { "type": "number" },
        "average_watched_percent": { "type": "number" },
        "replays": { "type": "integer" },
        "replay_events": { "type": "integer" },
        "abandoned_views": { "type": "integer" },
        "abandoned_closed_views": { "type": "integer" },
        "abandoned_rate": { "type": "number" },
        "abandoned_percent": { "type": "number" },
        "opened_never_played": { "type": "integer" },
        "engagement": {
          "type": "object",
          "properties": {
            "total": { "type": "integer" },
            "by_action": { "type": "object", "additionalProperties": { "type": "integer" } },
            "engaged_views": { "type": "integer" },
            "engagement_rate": { "type": "number" },
            "viewers": { "type": "integer" }
          }
        },
        "errors": {
          "type": "object",
          "properties": {
            "total": { "type": "integer" },
            "views_with_error": { "type": "integer" },
            "fatal_views": { "type": "integer" },
            "error_rate": { "type": "number" },
            "error_view_rate": { "type": "number" },
            "failure_rate": { "type": "number", "description": "fatal views ÷ starts, 0–1" },
            "by_type": {
              "type": "array",
              "items": {
                "type": "object",
                "properties": {
                  "type": { "type": "string" },
                  "count": { "type": "integer" },
                  "fatal_count": { "type": "integer" },
                  "views": { "type": "integer" }
                }
              }
            }
          }
        },
        "platforms": { "type": "object", "additionalProperties": { "type": "integer" } },
        "unique_sessions": { "type": "integer" },
        "unique_viewers": { "type": "integer" },
        "returning_viewers": { "type": "integer" },
        "unknown_duration_views": { "type": "integer" }
      }
    },
    "experiences": {
      "type": "array",
      "items": {
        "type": "object",
        "description": "Experience metadata plus every overview metric, aggregated per Experience"
      }
    },
    "daily": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["date", "starts", "completed_views", "watch_seconds"],
        "properties": {
          "date": { "type": "string", "format": "date" },
          "starts": { "type": "integer" },
          "completed_views": { "type": "integer" },
          "watch_seconds": { "type": "number" }
        }
      }
    },
    "platforms": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["platform", "starts", "completed_views", "watch_seconds", "completion_rate"],
        "properties": {
          "platform": { "type": "string" },
          "starts": { "type": "integer" },
          "completed_views": { "type": "integer" },
          "watch_seconds": { "type": "number" },
          "completion_rate": { "type": "number" }
        }
      }
    },
    "categories": {
      "type": "array",
      "items": { "type": "object" },
      "description": "One compact comparison row per category_id"
    },
    "places": {
      "type": "array",
      "items": { "type": "object" },
      "description": "One compact comparison row per place_id"
    },
    "destinations": {
      "type": "array",
      "items": { "type": "object" },
      "description": "One compact comparison row per destination_id"
    },
    "errors": {
      "type": "array",
      "description": "Same rows as overview.errors.by_type"
    },
    "recent": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "event_id": { "type": "string" },
          "event_type": { "type": "string" },
          "experience_id": { "type": "string" },
          "experience_title": { "type": "string" },
          "view_id": { "type": "string" },
          "session_id": { "type": "string" },
          "device_platform": { "type": "string" },
          "occurred_at": { "type": "string", "format": "date-time" },
          "watch_duration_seconds": { "type": "number" },
          "progress_percent": { "type": "number" },
          "engagement_action": { "type": "string" },
          "error_type": { "type": "string" },
          "error_fatal": { "type": "boolean" }
        }
      }
    }
  }
}
```

### 3.2 Example (abridged; Phase 1.1 figures, with the Phase 1.2 additions in §5.3)

```json
{
  "schema_version": 1,
  "generated_at": "2026-11-24T12:00:00.000Z",
  "range": { "label": "30d", "from": "2026-10-25T12:00:00.000Z", "to": "2026-11-24T12:00:00.000Z" },
  "filters": { "platform": "all" },
  "event_count": 349,
  "view_count": 49,
  "views_in_range": 49,
  "overview": {
    "starts": 49,
    "completed_views": 15,
    "completion_rate": 0.3061,
    "completion_percent": 30.6,
    "total_watch_seconds": 223.5,
    "average_watch_seconds": 4.6,
    "average_progress_percent": 58.4,
    "average_watched_percent": 52.6,
    "replays": 17,
    "replay_events": 15,
    "engagement": {
      "total": 39,
      "by_action": { "like": 20, "save": 6, "share": 5, "reaction": 8 },
      "engaged_views": 26,
      "engagement_rate": 0.5306,
      "viewers": 9
    },
    "errors": {
      "total": 22,
      "views_with_error": 17,
      "fatal_views": 7,
      "error_rate": 0.4490,
      "error_view_rate": 0.3469,
      "failure_rate": 0.1429,
      "by_type": [
        { "type": "network_error", "count": 6, "fatal_count": 6, "views": 6 },
        { "type": "buffer_stall", "count": 9, "fatal_count": 0, "views": 9 }
      ]
    },
    "platforms": { "web": 17, "android": 16, "ios": 16 },
    "unique_sessions": 24,
    "unique_viewers": 21,
    "returning_viewers": 12,
    "unknown_duration_views": 0
  },
  "experiences": [
    {
      "experience_id": "exp-sydney-harbour",
      "title": "Sydney Harbour Waterfront",
      "duration_seconds": 10,
      "category_id": "waterfronts",
      "place_id": "sydney",
      "destination_id": "australia",
      "starts": 14,
      "completed_views": 4,
      "completion_percent": 28.6,
      "total_watch_seconds": 45.2,
      "average_watch_seconds": 3.2,
      "average_watched_percent": 52.1,
      "replays": 5,
      "engagement": { "total": 9, "by_action": { "like": 5 }, "engaged_views": 6, "engagement_rate": 0.4286, "viewers": 4 },
      "errors": { "total": 6, "views_with_error": 5, "fatal_views": 2, "failure_rate": 0.1429, "by_type": [] }
    }
  ],
  "daily": [
    { "date": "2026-11-23", "starts": 2, "completed_views": 1, "watch_seconds": 9.4 }
  ],
  "platforms": [
    { "platform": "web", "starts": 17, "completed_views": 6, "watch_seconds": 80.1, "completion_rate": 0.3529 }
  ],
  "errors": [
    { "type": "buffer_stall", "count": 9, "fatal_count": 0, "views": 9 }
  ],
  "recent": [
    {
      "event_id": "demo-00349",
      "event_type": "experience_engagement",
      "experience_id": "exp-tokyo-ramen-run",
      "experience_title": "Tokyo Backstreet Ramen Run",
      "view_id": "demo-view-24-2",
      "session_id": "demo-session-024",
      "device_platform": "ios",
      "occurred_at": "2026-11-23T11:58:00.000Z",
      "engagement_action": "like"
    }
  ]
}
```

The example is illustrative, not a snapshot of the current seed. `npm run
verify:analytics` asserts the relationships that must always hold.

---

## 4. Invariants

- `starts` equals the number of views with an `experience_started` event.
- `total_watch_seconds` equals the sum of per-view `watch`, never the sum of
  heartbeats.
- `completed_views` counts an `experience_completed` event **or** a view whose
  progress is ≥ 95 % and watched share is ≥ 90 %.
- `replays` counts extra views per viewer+Experience, not replay events.
- `views_in_range` ≤ `view_count`, and `event_count` is the whole store.
- Every `daily` row has `completed_views` ≤ `starts`.
- `failure_rate` is `errors.fatal_views / starts`, between 0 and 1.


---

## 5. Phase 1.2 additions

### 5.1 Optional playback-quality fields

These are accepted on any video event and are cumulative per view. The report
takes the maximum value in a view, so retries and repeated heartbeats cannot
double-count a stall.

| Field | Type | Range | Notes |
|---|---|---|---|
| `music_enabled` | boolean | — | State of the music toggle for this view; the last explicit value in the view wins. Missing means `unknown`, not `false`. |
| `time_to_first_play_ms` | integer | 0–600000 | Time from media metadata/load to first play. The web tracker measures it; native players should send it on `experience_started`. |
| `stall_count` | integer | 0–1000 | Number of buffering stalls so far in the view. |
| `buffering_seconds` | number | 0–86400 | Total buffering time so far in the view. |

Example progress event:

```json
{
  "event_id": "evt-123",
  "schema_version": 1,
  "event_type": "experience_progress",
  "occurred_at": "2026-11-28T10:15:04.120Z",
  "occurred_date": "2026-11-28",
  "session_id": "sess-abc",
  "viewer_id": "viewer-7",
  "device_platform": "android",
  "experience_id": "exp-bangkok-flower-market",
  "view_id": "view-42",
  "video_duration_seconds": 5.011,
  "watch_duration_seconds": 3.2,
  "position_seconds": 3.2,
  "progress_percent": 63.86,
  "music_enabled": true,
  "stall_count": 1,
  "buffering_seconds": 0.84,
  "context": { "category_id": "markets", "place_id": "bangkok", "destination_id": "thailand" }
}
```

### 5.2 View fields added in Phase 1.2

| Field | Type | Meaning |
|---|---|---|
| `abandoned` | boolean | No completion or fatal error, and either the view was closed by an inactivity sweep or its last event is at least `abandonAfterMs` old (default 30 minutes). Manual skips do not count, and a view with any completion (event or threshold) is never abandoned, even when the sweeper's terminal event landed first. |
| `abandoned_closed` | boolean | This view is abandoned and the store contains the sweeper's terminal `experience_skipped` (`reason=inactivity`) for it. |
| `opened_never_played` | boolean | The view has no watch time, position or progress. |
| `music_enabled` | boolean \| undefined | Last explicit music state in the view. |
| `startup_ms` | number \| undefined | First `time_to_first_play_ms` seen. |
| `stall_count` | integer | Maximum cumulative stalls seen. |
| `buffering_seconds` | number | Maximum cumulative buffering seen. |

### 5.3 Report additions

```
filters: { videographer_id, platform, category, place, destination, music }
filter_options: { categories[], places[], destinations[] }
funnel: [ { threshold: 25|50|75|95, views, percent } ]

overview: {
  abandoned_views, abandoned_closed_views, abandoned_rate, abandoned_percent,
  opened_never_played,
  funnel: [ ... same shape ... ],
  quality: {
    median_watch_seconds, p90_watch_seconds,
    average_startup_ms, startup_views,
    stall_views, stall_rate, total_stalls,
    total_buffering_seconds, average_buffering_seconds
  },
  music: {
    enabled: { starts, completed_views, completion_rate, completion_percent,
               average_watch_seconds, average_watched_percent,
               engagement_total, engaged_views, engagement_rate },
    disabled: { ... },
    unknown: { ... },
    comparison: { completion_rate_delta_points, average_watch_delta_seconds,
                  engagement_rate_delta_points }
  }
}
```

Top-level comparison rows (each reflects the active filters):

```
categories:     [ { id, starts, completed_views, completion_rate,
                    completion_percent, average_watch_seconds,
                    average_watched_percent, replays, abandoned_views,
                    engagement_total } ]
places:         [ ... same shape ... ]
destinations:   [ ... same shape ... ]
```

Every row in `experiences[]` carries the same `funnel`, `quality` and `music`
blocks for that Experience, plus `abandoned_views` and `opened_never_played`.
The funnel uses observed watch time (`watchedPercent`), not seek position.
The music `comparison` deltas are `null` when either the enabled or disabled
group has no views, so a filtered report cannot show a misleading delta.

### 5.4 Query filters

`GET /api/report` and `GET /api/creator/report` accept `range`, `from`, `to`,
`platform`, `category`, `place`, `destination`, `music` (`on`, `off`, `unknown`,
`all`), `recent_limit` and `format=json|csv`. Category, place and destination are
matched against the Experience catalogue, so an Experience missing from the
catalogue is excluded when one of those filters is active. The dashboard renders
the filtered `categories`, `places` and `destinations` rows as comparison
tables. CSV includes the abandonment, median/p90, stall and startup columns.

### 5.5 Creator metadata and scoping

Every entry in `data/experiences.json` carries two opaque creator fields:

| Field | Type | Meaning |
|---|---|---|
| `videographer_id` | string | Owner used by creator-scoped reports, e.g. `vid-creator-01` |
| `creator_label` | string | Display label for the prototype selector, e.g. `Creator A` |

`buildReport(events, { videographerId })` filters the catalogue to that owner
before building views, so only that creator's Experiences, views, events,
funnel, overview, daily rows, comparison rows and CSV rows are produced.
`filters.videographer_id` echoes the scope, and `event_count` becomes the number
of scoped events (never the platform total) when a creator is selected. An
unknown id yields zeroed statistics and an empty catalogue scope. The literal
string `all` is **not** a wildcard: any non-empty `videographerId` scopes
strictly, so `all` matches no creator and returns empty statistics.

`GET /api/creator/report` reads `videographer_id` from the query string or the
`x-videographer-id` header. It returns `400` when neither is supplied. Mobile
playback events are creator-neutral; ownership is resolved from the catalogue at
report time.
