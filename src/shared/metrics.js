// @ts-check
/**
 * Pure analytics calculations.
 *
 * Input: normalised events (duplicates already removed by the store).
 * Output: view-level aggregates and report-ready numbers.
 *
 * Rules enforced here:
 * - 1 view = one `view_id` that has an `experience_started` event.
 * - Watch time is the maximum cumulative watch duration in a view, never the
 *   sum of progress heartbeats and never implied by a completion event.
 * - Completion needs either an `experience_completed` event, or >=95%
 *   playback progress AND >=90% actually watched. A seek to the end alone is
 *   not a completed view.
 * - A replay is an extra view of the same Experience by the same viewer, or
 *   by the same anonymous session when there is no viewer id.
 */

import { VIDEO_EVENT_TYPES } from './event-schema.js';

export const COMPLETION_PROGRESS_THRESHOLD = 95;
export const COMPLETION_WATCH_THRESHOLD = 90;

/** Reach thresholds used by the playback funnel (percent of the Experience watched). */
export const FUNNEL_THRESHOLDS = Object.freeze([25, 50, 75, 95]);

/** A view with no terminal event older than this is treated as abandoned. */
export const DEFAULT_ABANDON_AFTER_MS = 30 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DAYS_IN_CHART = 120;
const MAX_SANE_SECONDS = 86400;

/**
 * @param {unknown} value
 * @returns {number}
 */
function timeOf(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

/**
 * @param {number} value
 * @param {number} [digits]
 * @returns {number}
 */
function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/**
 * @param {number} value
 * @returns {number}
 */
function startOfUtcDay(value) {
  const date = new Date(value);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/**
 * @param {number} value
 * @returns {string}
 */
function isoDay(value) {
  return new Date(value).toISOString().slice(0, 10);
}

/**
 * Resolve a report time window.
 * @param {{range?: string, from?: string, to?: string, now?: Date}} [options]
 * @returns {{fromMs: number | undefined, toMs: number, label: string}}
 */
export function resolveRange(options = {}) {
  const now = options.now instanceof Date ? options.now.getTime() : Date.now();
  let fromMs;
  let toMs = now;
  let label = 'custom';

  if (options.from) {
    const parsed = Date.parse(options.from);
    if (!Number.isNaN(parsed)) fromMs = parsed;
  }
  if (options.to) {
    const parsed = Date.parse(options.to);
    if (!Number.isNaN(parsed)) toMs = parsed;
  }
  if (fromMs !== undefined) return { fromMs, toMs, label };

  const range = (options.range ?? '30d').toLowerCase();
  if (range === 'all' || range === 'lifetime') {
    label = 'all';
  } else {
    const days = Number.parseInt(range, 10);
    const safeDays = Number.isFinite(days) && days > 0 ? Math.min(days, 365) : 30;
    fromMs = now - safeDays * DAY_MS;
    label = `${safeDays}d`;
  }
  return { fromMs, toMs, label };
}

/**
 * Group events into per-view records.
 *
 * A view is keyed by `view_id` and anchored to its earliest
 * `experience_started` event. Events that reuse a view id for a different
 * Experience are ignored so a buggy client cannot mix two videos into one
 * view. Views without a start event are not views at all.
 *
 * @param {Array<Record<string, any>>} events
 * @param {{
 *   experiences?: Array<{id?: string, duration_seconds?: number}>,
 *   now?: Date,
 *   abandonAfterMs?: number
 * }} [options]
 * @returns {Array<Record<string, any>>}
 */
export function buildViews(events, options = {}) {
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();
  const abandonAfterMs = Number.isFinite(options.abandonAfterMs)
    ? Math.max(0, Number(options.abandonAfterMs))
    : DEFAULT_ABANDON_AFTER_MS;
  /** @type {Map<string, number>} */
  const catalogueDurations = new Map();
  for (const exp of options.experiences ?? []) {
    if (exp && typeof exp.id === 'string' && typeof exp.duration_seconds === 'number') {
      catalogueDurations.set(exp.id, exp.duration_seconds);
    }
  }

  const sorted = [...events].sort((a, b) => {
    const byTime = timeOf(a?.occurred_at) - timeOf(b?.occurred_at);
    if (byTime !== 0) return byTime;
    return (a?.sequence ?? 0) - (b?.sequence ?? 0);
  });

  /** @type {Map<string, string>} */
  const startedExperience = new Map();
  for (const event of sorted) {
    if (!event || typeof event !== 'object') continue;
    if (event.event_type !== 'experience_started') continue;
    if (typeof event.view_id !== 'string' || !event.view_id) continue;
    if (typeof event.experience_id !== 'string' || !event.experience_id) continue;
    if (!startedExperience.has(event.view_id)) {
      startedExperience.set(event.view_id, event.experience_id);
    }
  }

  /** @type {Map<string, Record<string, any>>} */
  const views = new Map();

  for (const event of sorted) {
    if (!event || typeof event !== 'object') continue;
    if (!VIDEO_EVENT_TYPES.includes(event.event_type)) continue;
    if (!event.experience_id || !event.view_id || !event.session_id) continue;

    const viewExperience = startedExperience.get(event.view_id);
    if (!viewExperience) continue; // no start event -> not a view
    if (viewExperience !== event.experience_id) continue;

    let view = views.get(event.view_id);
    if (!view) {
      view = {
        view_id: event.view_id,
        experience_id: event.experience_id,
        session_id: event.session_id,
        viewer_id: event.viewer_id,
        platform: event.device_platform,
        context: {},
        startedAt: null,
        lastAt: 0,
        reportedDuration: 0,
        maxWatch: 0,
        maxPosition: 0,
        maxProgress: 0,
        completedEvent: false,
        replayEventCount: 0,
        pauseCount: 0,
        resumeCount: 0,
        skipCount: 0,
        startedEvents: 0,
        skippedEvent: false,
        abandonedEvent: false,
        fatalError: false,
        musicEnabled: undefined,
        startupMs: undefined,
        stallCount: 0,
        bufferingSeconds: 0,
        /** @type {Array<{type: string, code?: string, fatal: boolean, message?: string, at: number}>} */
        errors: [],
        /** @type {Array<{action: string, value: unknown, at: number}>} */
        engagements: []
      };
      views.set(event.view_id, view);
    }

    const at = timeOf(event.occurred_at);
    if (event.event_type === 'experience_started') {
      view.startedEvents += 1;
      if (view.startedAt === null || at < view.startedAt) view.startedAt = at;
    }
    view.lastAt = Math.max(view.lastAt, at);

    if ((view.platform === 'unknown' || view.platform === undefined) &&
      event.device_platform && event.device_platform !== 'unknown') {
      view.platform = event.device_platform;
    }
    if (event.context && typeof event.context === 'object') {
      view.context = { ...view.context, ...event.context };
    }
    if (event.replay_of_view_id && !view.replay_of_view_id) {
      view.replay_of_view_id = event.replay_of_view_id;
    }

    const eventDuration = Number(event.video_duration_seconds);
    if (Number.isFinite(eventDuration) && eventDuration > view.reportedDuration) {
      view.reportedDuration = eventDuration;
    }
    const watch = Number(event.watch_duration_seconds);
    if (Number.isFinite(watch) && watch > view.maxWatch) view.maxWatch = watch;
    const position = Number(event.position_seconds);
    if (Number.isFinite(position) && position > view.maxPosition) view.maxPosition = position;
    const progress = Number(event.progress_percent);
    if (Number.isFinite(progress) && progress > view.maxProgress) view.maxProgress = progress;

    // Music is a state, not a count: the last explicit flag on the view wins.
    if (typeof event.music_enabled === 'boolean') view.musicEnabled = event.music_enabled;
    const startup = Number(event.time_to_first_play_ms);
    if (view.startupMs === undefined && Number.isFinite(startup) && startup >= 0) {
      view.startupMs = startup;
    }
    const stalls = Number(event.stall_count);
    if (Number.isFinite(stalls) && stalls > view.stallCount) {
      view.stallCount = Math.max(0, Math.round(stalls));
    }
    const buffering = Number(event.buffering_seconds);
    if (Number.isFinite(buffering) && buffering > view.bufferingSeconds) {
      view.bufferingSeconds = buffering;
    }

    switch (event.event_type) {
      case 'experience_completed':
        view.completedEvent = true;
        break;
      case 'experience_replayed':
        view.replayEventCount += 1;
        break;
      case 'experience_paused':
        view.pauseCount += 1;
        break;
      case 'experience_resumed':
        view.resumeCount += 1;
        break;
      case 'experience_skipped':
        view.skipCount += 1;
        view.skippedEvent = true;
        if (event.reason === 'inactivity') view.abandonedEvent = true;
        break;
      case 'experience_error': {
        const error = event.error && typeof event.error === 'object' ? event.error : {};
        view.errors.push({
          type: typeof error.type === 'string' ? error.type : 'unknown_error',
          code: typeof error.code === 'string' ? error.code : undefined,
          fatal: error.fatal === true,
          message: typeof error.message === 'string' ? error.message : undefined,
          at
        });
        if (view.errors[view.errors.length - 1].fatal) view.fatalError = true;
        break;
      }
      case 'experience_engagement': {
        const action = event.engagement && typeof event.engagement === 'object'
          ? event.engagement.action
          : undefined;
        if (typeof action === 'string') {
          view.engagements.push({ action, value: event.engagement?.value, at });
        }
        break;
      }
      default:
        break;
    }
  }

  /** @type {Array<Record<string, any>>} */
  const result = [];
  for (const view of views.values()) {
    if (view.startedAt === null) continue;

    // The catalogue length is authoritative; a reported length is the fallback.
    const catalogueDuration = catalogueDurations.get(view.experience_id) ?? 0;
    const duration = catalogueDuration > 0
      ? catalogueDuration
      : Math.min(MAX_SANE_SECONDS, Math.max(0, view.reportedDuration));
    const watch = duration > 0 ? Math.min(view.maxWatch, duration) : view.maxWatch;
    const position = duration > 0 ? Math.min(view.maxPosition, duration) : view.maxPosition;
    const progress = Math.min(
      100,
      Math.max(view.maxProgress, duration > 0 ? (position / duration) * 100 : 0)
    );
    const watchedPercent = duration > 0 ? Math.min(100, (watch / duration) * 100) : 0;
    const meetsThreshold = progress >= COMPLETION_PROGRESS_THRESHOLD &&
      watchedPercent >= COMPLETION_WATCH_THRESHOLD;
    const completed = view.completedEvent || meetsThreshold;
    const idle = (nowMs - view.lastAt) >= abandonAfterMs;
    // A completion settles the view even when the sweeper's terminal event
    // lands first, so a finished view is never counted as abandoned.
    const abandoned = !completed && !view.fatalError && (
      view.abandonedEvent || (idle && !view.skippedEvent)
    );

    result.push({
      view_id: view.view_id,
      experience_id: view.experience_id,
      session_id: view.session_id,
      viewer_id: view.viewer_id,
      platform: view.platform ?? 'unknown',
      context: view.context,
      startedAt: view.startedAt,
      endedAt: view.lastAt,
      duration,
      reported_duration: view.reportedDuration,
      watch,
      position,
      progress: round(progress),
      watchedPercent: round(watchedPercent),
      completed,
      completion_basis: view.completedEvent ? 'event' : (meetsThreshold ? 'threshold' : null),
      abandoned,
      abandoned_closed: abandoned && view.abandonedEvent,
      opened_never_played: view.maxWatch <= 0 && view.maxPosition <= 0 && view.maxProgress <= 0,
      music_enabled: view.musicEnabled,
      startup_ms: view.startupMs,
      stall_count: view.stallCount,
      buffering_seconds: round(view.bufferingSeconds, 3),
      replay_of_view_id: view.replay_of_view_id,
      pauseCount: view.pauseCount,
      resumeCount: view.resumeCount,
      skipCount: view.skipCount,
      replayEventCount: view.replayEventCount,
      errors: view.errors,
      engagements: view.engagements,
      startedAtIso: new Date(view.startedAt).toISOString(),
      endedAtIso: new Date(view.lastAt || view.startedAt).toISOString()
    });
  }

  result.sort((a, b) => a.startedAt - b.startedAt || a.view_id.localeCompare(b.view_id));
  return result;
}

/**
 * Count extra views of the same Experience by the same viewer. Falls back to
 * the session id for anonymous viewers. Rapid switching between different
 * Experiences is not a replay.
 *
 * @param {Array<Record<string, any>>} views
 * @returns {number}
 */
export function countReplays(views) {
  /** @type {Map<string, number>} */
  const groups = new Map();
  for (const view of views) {
    if (!view || !view.experience_id) continue;
    const identity = view.viewer_id ? `v:${view.viewer_id}` : `s:${view.session_id}`;
    const key = `${identity}\u0000${view.experience_id}`;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  let replays = 0;
  for (const count of groups.values()) replays += Math.max(0, count - 1);
  return replays;
}

/**
 * Nearest-rank percentile. Used for watch-time distributions, where a mean
 * hides the difference between a typical view and a long tail.
 * @param {number[]} values
 * @param {number} fraction
 * @returns {number}
 */
function percentile(values, fraction) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(fraction * sorted.length) - 1)
  );
  return sorted[index];
}

/**
 * Reach counts for each funnel threshold, based on the share of the Experience
 * actually watched (not seek position, which would inflate the funnel).
 * @param {Array<Record<string, any>>} views
 * @returns {Array<{threshold: number, views: number, percent: number}>}
 */
export function buildFunnel(views) {
  const starts = views.length;
  return FUNNEL_THRESHOLDS.map((threshold) => {
    const reached = views.filter((view) => Number(view.watchedPercent) >= threshold).length;
    return {
      threshold,
      views: reached,
      percent: starts ? round((reached / starts) * 100, 1) : 0
    };
  });
}

/**
 * One music-state comparison row.
 * @param {Array<Record<string, any>>} views
 * @returns {Record<string, any>}
 */
function musicRow(views) {
  const starts = views.length;
  const completed = views.filter((view) => view.completed).length;
  const watch = views.reduce((sum, view) => sum + Number(view.watch ?? 0), 0);
  const watchedPercent = views.reduce((sum, view) => sum + Number(view.watchedPercent ?? 0), 0);
  let engagementTotal = 0;
  for (const view of views) engagementTotal += view.engagements.length;
  const engagedViews = views.filter((view) => view.engagements.length > 0).length;
  return {
    starts,
    completed_views: completed,
    completion_rate: starts ? round(completed / starts, 4) : 0,
    completion_percent: starts ? round((completed / starts) * 100, 1) : 0,
    average_watch_seconds: starts ? round(watch / starts, 1) : 0,
    average_watched_percent: starts ? round(watchedPercent / starts, 1) : 0,
    engagement_total: engagementTotal,
    engaged_views: engagedViews,
    engagement_rate: starts ? round(engagedViews / starts, 4) : 0
  };
}

/**
 * Compact comparison rows for one catalogue dimension (category, place or
 * destination). Views whose Experience is missing from the catalogue are left
 * out, because there is no reliable dimension value to attribute them to.
 *
 * @param {Array<Record<string, any>>} views
 * @param {Map<string, Record<string, any>>} metadata
 * @param {'category_id' | 'place_id' | 'destination_id'} key
 * @returns {Array<Record<string, any>>}
 */
function dimensionRows(views, metadata, key) {
  /** @type {Map<string, Array<Record<string, any>>>} */
  const groups = new Map();
  for (const view of views) {
    const id = metadata.get(view.experience_id)?.[key];
    if (typeof id !== 'string' || !id) continue;
    const list = groups.get(id) ?? [];
    list.push(view);
    groups.set(id, list);
  }

  return [...groups.entries()]
    .map(([id, list]) => {
      const starts = list.length;
      const completed = list.filter((view) => view.completed).length;
      const watch = list.reduce((sum, view) => sum + Number(view.watch ?? 0), 0);
      const watchedPercent = list.reduce((sum, view) => sum + Number(view.watchedPercent ?? 0), 0);
      let engagement = 0;
      for (const view of list) engagement += view.engagements.length;
      return {
        id,
        starts,
        completed_views: completed,
        completion_rate: starts ? round(completed / starts, 4) : 0,
        completion_percent: starts ? round((completed / starts) * 100, 1) : 0,
        average_watch_seconds: starts ? round(watch / starts, 1) : 0,
        average_watched_percent: starts ? round(watchedPercent / starts, 1) : 0,
        replays: countReplays(list),
        abandoned_views: list.filter((view) => view.abandoned).length,
        engagement_total: engagement
      };
    })
    .sort((a, b) => b.starts - a.starts || a.id.localeCompare(b.id));
}

/**
 * Aggregate view records into one metric block.
 *
 * @param {Array<Record<string, any>>} views
 * @param {number} [replayEventCount]
 * @returns {Record<string, any>}
 */
function aggregateViews(views, replayEventCount = 0) {
  const starts = views.length;
  const completedViews = views.filter((view) => view.completed).length;
  const totalWatch = views.reduce((sum, view) => sum + view.watch, 0);
  const totalWatchedPercent = views.reduce((sum, view) => sum + view.watchedPercent, 0);
  const totalProgress = views.reduce((sum, view) => sum + view.progress, 0);

  /** @type {Record<string, number>} */
  const engagementByAction = {};
  let engagementTotal = 0;
  for (const view of views) {
    for (const engagement of view.engagements) {
      engagementByAction[engagement.action] = (engagementByAction[engagement.action] ?? 0) + 1;
      engagementTotal += 1;
    }
  }
  const engagedViews = views.filter((view) => view.engagements.length > 0).length;

  /** @type {Map<string, {count: number, fatal: number, views: Set<string>}>} */
  const errorsByType = new Map();
  for (const view of views) {
    for (const error of view.errors) {
      const item = errorsByType.get(error.type) ?? { count: 0, fatal: 0, views: new Set() };
      item.count += 1;
      if (error.fatal) item.fatal += 1;
      item.views.add(view.view_id);
      errorsByType.set(error.type, item);
    }
  }
  const errorEvents = [...errorsByType.values()].reduce((sum, item) => sum + item.count, 0);
  const viewsWithError = views.filter((view) => view.errors.length > 0).length;
  const fatalViews = views.filter((view) => view.errors.some((error) => error.fatal)).length;

  /** @type {Record<string, number>} */
  const platformStarts = {};
  for (const view of views) {
    const platform = view.platform ?? 'unknown';
    platformStarts[platform] = (platformStarts[platform] ?? 0) + 1;
  }

  /** @type {Map<string, Set<string>>} */
  const sessionsByViewer = new Map();
  for (const view of views) {
    const identity = view.viewer_id ?? view.session_id;
    if (!sessionsByViewer.has(identity)) sessionsByViewer.set(identity, new Set());
    sessionsByViewer.get(identity).add(view.session_id);
  }

  const errorList = [...errorsByType.entries()]
    .map(([type, item]) => ({
      type,
      count: item.count,
      fatal_count: item.fatal,
      views: item.views.size
    }))
    .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));

  const unknownDurationViews = views.filter((view) => view.duration <= 0).length;
  const watches = views.map((view) => Number(view.watch ?? 0));
  const startupValues = views
    .map((view) => view.startup_ms)
    .filter((value) => Number.isFinite(value) && value >= 0)
    .map((value) => Number(value));
  const stallViews = views.filter((view) => Number(view.stall_count ?? 0) > 0).length;
  const totalStalls = views.reduce((sum, view) => sum + Number(view.stall_count ?? 0), 0);
  const totalBuffering = views.reduce((sum, view) => sum + Number(view.buffering_seconds ?? 0), 0);
  const abandonedViews = views.filter((view) => view.abandoned).length;
  const abandonedClosed = views.filter((view) => view.abandoned_closed).length;
  const neverPlayed = views.filter((view) => view.opened_never_played).length;
  const funnel = buildFunnel(views);
  const musicEnabled = musicRow(views.filter((view) => view.music_enabled === true));
  const musicDisabled = musicRow(views.filter((view) => view.music_enabled === false));
  const musicUnknown = musicRow(views.filter((view) => view.music_enabled === undefined));

  return {
    starts,
    completed_views: completedViews,
    completion_rate: starts ? round(completedViews / starts, 4) : 0,
    completion_percent: starts ? round((completedViews / starts) * 100, 1) : 0,
    total_watch_seconds: round(totalWatch, 1),
    average_watch_seconds: starts ? round(totalWatch / starts, 1) : 0,
    average_progress_percent: starts ? round(totalProgress / starts, 1) : 0,
    average_watched_percent: starts ? round(totalWatchedPercent / starts, 1) : 0,
    replays: countReplays(views),
    replay_events: replayEventCount,
    abandoned_views: abandonedViews,
    abandoned_closed_views: abandonedClosed,
    abandoned_rate: starts ? round(abandonedViews / starts, 4) : 0,
    abandoned_percent: starts ? round((abandonedViews / starts) * 100, 1) : 0,
    opened_never_played: neverPlayed,
    funnel,
    quality: {
      median_watch_seconds: round(percentile(watches, 0.5), 1),
      p90_watch_seconds: round(percentile(watches, 0.9), 1),
      average_startup_ms: startupValues.length
        ? Math.round(startupValues.reduce((sum, value) => sum + value, 0) / startupValues.length)
        : 0,
      startup_views: startupValues.length,
      stall_views: stallViews,
      stall_rate: starts ? round(stallViews / starts, 4) : 0,
      total_stalls: totalStalls,
      total_buffering_seconds: round(totalBuffering, 1),
      average_buffering_seconds: starts ? round(totalBuffering / starts, 1) : 0
    },
    music: {
      enabled: musicEnabled,
      disabled: musicDisabled,
      unknown: musicUnknown,
      comparison: musicEnabled.starts > 0 && musicDisabled.starts > 0
        ? {
          completion_rate_delta_points: round(
            (musicEnabled.completion_rate - musicDisabled.completion_rate) * 100,
            1
          ),
          average_watch_delta_seconds: round(
            musicEnabled.average_watch_seconds - musicDisabled.average_watch_seconds,
            1
          ),
          engagement_rate_delta_points: round(
            (musicEnabled.engagement_rate - musicDisabled.engagement_rate) * 100,
            1
          )
        }
        : {
          completion_rate_delta_points: null,
          average_watch_delta_seconds: null,
          engagement_rate_delta_points: null
        }
    },
    engagement: {
      total: engagementTotal,
      by_action: engagementByAction,
      engaged_views: engagedViews,
      engagement_rate: starts ? round(engagedViews / starts, 4) : 0,
      viewers: new Set(
        views.filter((view) => view.engagements.length > 0)
          .map((view) => view.viewer_id ?? view.session_id)
      ).size
    },
    errors: {
      total: errorEvents,
      views_with_error: viewsWithError,
      fatal_views: fatalViews,
      error_rate: starts ? round(errorEvents / starts, 4) : 0,
      error_view_rate: starts ? round(viewsWithError / starts, 4) : 0,
      failure_rate: starts ? round(fatalViews / starts, 4) : 0,
      by_type: errorList
    },
    platforms: platformStarts,
    unique_sessions: new Set(views.map((view) => view.session_id)).size,
    unique_viewers: sessionsByViewer.size,
    returning_viewers: [...sessionsByViewer.values()].filter((sessions) => sessions.size > 1).length,
    unknown_duration_views: unknownDurationViews
  };
}

/**
 * @param {Array<Record<string, any>>} views
 * @param {number | undefined} fromMs
 * @param {number | undefined} toMs
 * @returns {Array<{date: string, starts: number, completed_views: number, watch_seconds: number}>}
 */
function buildDaily(views, fromMs, toMs) {
  const end = startOfUtcDay(toMs ?? Date.now());
  const viewStarts = views.map((view) => view.startedAt).filter((value) => Number.isFinite(value));
  const earliest = viewStarts.length > 0 ? Math.min(...viewStarts) : end;
  let start = startOfUtcDay(fromMs ?? earliest);
  if ((end - start) / DAY_MS > MAX_DAYS_IN_CHART - 1) {
    start = end - (MAX_DAYS_IN_CHART - 1) * DAY_MS;
  }
  if (start > end) start = end;

  /** @type {Map<string, {date: string, starts: number, completed_views: number, watch_seconds: number}>} */
  const byDay = new Map();
  for (const view of views) {
    const key = isoDay(view.startedAt);
    const row = byDay.get(key) ?? { date: key, starts: 0, completed_views: 0, watch_seconds: 0 };
    row.starts += 1;
    if (view.completed) row.completed_views += 1;
    row.watch_seconds += view.watch;
    byDay.set(key, row);
  }

  const rows = [];
  for (let day = start; day <= end; day += DAY_MS) {
    const key = isoDay(day);
    const row = byDay.get(key) ?? { date: key, starts: 0, completed_views: 0, watch_seconds: 0 };
    rows.push({ ...row, watch_seconds: round(row.watch_seconds, 1) });
  }
  return rows;
}

/**
 * Build a complete report from normalised events.
 *
 * @param {Array<Record<string, any>>} events
 * @param {{
 *   experiences?: Array<Record<string, any>>,
 *   range?: string,
 *   from?: string,
 *   to?: string,
 *   platform?: string,
 *   category?: string,
 *   place?: string,
 *   destination?: string,
 *   music?: string | boolean,
 *   videographerId?: string,
 *   abandonAfterMs?: number,
 *   now?: Date,
 *   recentLimit?: number
 * }} [options]
 * @returns {Record<string, any>}
 */
export function buildReport(events, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const abandonAfterMs = Number.isFinite(options.abandonAfterMs)
    ? Math.max(0, Number(options.abandonAfterMs))
    : DEFAULT_ABANDON_AFTER_MS;
  const { fromMs, toMs, label } = resolveRange({ ...options, now });

  // Creator scoping is a strict allowlist: only this videographer's Experiences
  // are visible, so another creator's views, events and catalogue values cannot
  // leak into rows, overview totals or filter options.
  // Any non-empty value scopes strictly. There is intentionally no "all"
  // wildcard here: passing "all" must yield an empty creator scope, never the
  // platform-wide report.
  const videographerId = typeof options.videographerId === 'string' &&
    options.videographerId.trim()
    ? options.videographerId.trim()
    : undefined;
  const catalogue = videographerId
    ? (options.experiences ?? []).filter((exp) => exp && exp.videographer_id === videographerId)
    : (options.experiences ?? []);
  const catalogueIds = new Set(catalogue.map((exp) => exp && exp.id).filter(Boolean));
  const reportEvents = videographerId
    ? events.filter((event) => event && catalogueIds.has(event.experience_id))
    : events;

  const allViews = buildViews(reportEvents, {
    experiences: catalogue,
    now,
    abandonAfterMs
  });

  /** @type {Map<string, {title: string, category_id?: string, place_id?: string, destination_id?: string}>} */
  const metadata = new Map();
  for (const exp of catalogue) {
    if (exp && typeof exp.id === 'string') {
      metadata.set(exp.id, {
        title: exp.title ?? exp.id,
        category_id: exp.category_id,
        place_id: exp.place_id,
        destination_id: exp.destination_id
      });
    }
  }

  const filterValue = (value) => (value && value !== 'all' ? String(value) : undefined);
  const platformFilter = filterValue(options.platform)?.toLowerCase();
  const categoryFilter = filterValue(options.category);
  const placeFilter = filterValue(options.place);
  const destinationFilter = filterValue(options.destination);
  const musicRaw = String(options.music ?? 'all').toLowerCase();
  const musicFilter = ['on', 'true', 'enabled'].includes(musicRaw)
    ? true
    : ['off', 'false', 'disabled'].includes(musicRaw)
      ? false
      : musicRaw === 'unknown'
        ? 'unknown'
        : undefined;

  const views = allViews.filter((view) => {
    if (fromMs !== undefined && view.startedAt < fromMs) return false;
    if (view.startedAt > toMs) return false;
    if (platformFilter && view.platform !== platformFilter) return false;
    const meta = metadata.get(view.experience_id);
    if (categoryFilter && meta?.category_id !== categoryFilter) return false;
    if (placeFilter && meta?.place_id !== placeFilter) return false;
    if (destinationFilter && meta?.destination_id !== destinationFilter) return false;
    if (musicFilter === true && view.music_enabled !== true) return false;
    if (musicFilter === false && view.music_enabled !== false) return false;
    if (musicFilter === 'unknown' && view.music_enabled !== undefined) return false;
    return true;
  });

  const selectedViewIds = new Set(views.map((view) => view.view_id));
  const isSelected = (event) => {
    if (typeof event?.view_id === 'string') return selectedViewIds.has(event.view_id);
    const at = timeOf(event?.occurred_at);
    if (fromMs !== undefined && at < fromMs) return false;
    if (at > toMs) return false;
    if (platformFilter && event?.device_platform !== platformFilter) return false;
    const meta = event?.experience_id ? metadata.get(event.experience_id) : undefined;
    if (categoryFilter && meta?.category_id !== categoryFilter) return false;
    if (placeFilter && meta?.place_id !== placeFilter) return false;
    if (destinationFilter && meta?.destination_id !== destinationFilter) return false;
    if (musicFilter === true && event?.music_enabled !== true) return false;
    if (musicFilter === false && event?.music_enabled !== false) return false;
    if (musicFilter === 'unknown' && event?.music_enabled !== undefined) return false;
    return true;
  };

  /** @type {Map<string, Array<Record<string, any>>>} */
  const byExperience = new Map();
  for (const view of views) {
    const list = byExperience.get(view.experience_id) ?? [];
    list.push(view);
    byExperience.set(view.experience_id, list);
  }

  /** @type {Map<string, number>} */
  const replayEventsByExperience = new Map();
  let replayEventTotal = 0;
  for (const event of reportEvents) {
    if (event.event_type !== 'experience_replayed' || !event.experience_id) continue;
    if (!isSelected(event)) continue;
    replayEventTotal += 1;
    replayEventsByExperience.set(
      event.experience_id,
      (replayEventsByExperience.get(event.experience_id) ?? 0) + 1
    );
  }

  const experienceRows = [];
  for (const exp of catalogue) {
    if (!exp || typeof exp.id !== 'string') continue;
    const expViews = byExperience.get(exp.id) ?? [];
    const meta = metadata.get(exp.id) ?? { title: exp.id };
    experienceRows.push({
      experience_id: exp.id,
      title: exp.title ?? exp.id,
      duration_seconds: exp.duration_seconds ?? 0,
      category_id: meta.category_id,
      place_id: meta.place_id,
      destination_id: meta.destination_id,
      ...aggregateViews(expViews, replayEventsByExperience.get(exp.id) ?? 0)
    });
    byExperience.delete(exp.id);
  }
  for (const [experienceId, expViews] of byExperience.entries()) {
    experienceRows.push({
      experience_id: experienceId,
      title: metadata.get(experienceId)?.title ?? experienceId,
      duration_seconds: expViews[0]?.duration ?? 0,
      ...aggregateViews(expViews, replayEventsByExperience.get(experienceId) ?? 0)
    });
  }
  experienceRows.sort((a, b) => b.starts - a.starts || String(a.title).localeCompare(String(b.title)));

  const overview = aggregateViews(views, replayEventTotal);

  /** @type {Map<string, {starts: number, completed_views: number, watch_seconds: number}>} */
  const platformRows = new Map();
  for (const view of views) {
    const platform = view.platform ?? 'unknown';
    const row = platformRows.get(platform) ?? { platform, starts: 0, completed_views: 0, watch_seconds: 0 };
    row.starts += 1;
    if (view.completed) row.completed_views += 1;
    row.watch_seconds += view.watch;
    platformRows.set(platform, row);
  }
  const platforms = [...platformRows.values()]
    .map((row) => ({
      ...row,
      watch_seconds: round(row.watch_seconds, 1),
      completion_rate: row.starts ? round(row.completed_views / row.starts, 4) : 0
    }))
    .sort((a, b) => b.starts - a.starts);

  const categories = dimensionRows(views, metadata, 'category_id');
  const places = dimensionRows(views, metadata, 'place_id');
  const destinations = dimensionRows(views, metadata, 'destination_id');

  const recentLimit = Math.max(1, Math.min(200, options.recentLimit ?? 50));
  const recent = reportEvents
    .filter(isSelected)
    .slice()
    .sort((a, b) => timeOf(b.received_at ?? b.occurred_at) - timeOf(a.received_at ?? a.occurred_at))
    .slice(0, recentLimit)
    .map((event) => ({
      event_id: event.event_id,
      event_type: event.event_type,
      experience_id: event.experience_id,
      experience_title: event.experience_id
        ? (metadata.get(event.experience_id)?.title ?? event.experience_id)
        : undefined,
      view_id: event.view_id,
      session_id: event.session_id,
      device_platform: event.device_platform,
      occurred_at: event.occurred_at,
      watch_duration_seconds: event.watch_duration_seconds,
      progress_percent: event.progress_percent,
      music_enabled: event.music_enabled,
      stall_count: event.stall_count,
      reason: event.reason,
      engagement_action: event.engagement?.action,
      error_type: event.error?.type,
      error_fatal: event.error?.fatal
    }));

  const uniqueValues = (key) => [...new Set(
    catalogue
      .map((exp) => (exp && typeof exp[key] === 'string' ? exp[key] : undefined))
      .filter(Boolean)
  )].sort();

  return {
    schema_version: 1,
    generated_at: now.toISOString(),
    abandon_after_seconds: Math.round(abandonAfterMs / 1000),
    range: {
      label,
      from: fromMs !== undefined ? new Date(fromMs).toISOString() : null,
      to: new Date(toMs).toISOString()
    },
    filters: {
      videographer_id: videographerId ?? 'all',
      platform: platformFilter ?? 'all',
      category: categoryFilter ?? 'all',
      place: placeFilter ?? 'all',
      destination: destinationFilter ?? 'all',
      music: musicFilter === true ? 'on' : musicFilter === false ? 'off' : (musicFilter ?? 'all')
    },
    filter_options: {
      categories: uniqueValues('category_id'),
      places: uniqueValues('place_id'),
      destinations: uniqueValues('destination_id')
    },
    event_count: videographerId ? reportEvents.length : events.length,
    view_count: allViews.length,
    views_in_range: views.length,
    overview,
    funnel: overview.funnel,
    experiences: experienceRows,
    daily: buildDaily(views, fromMs, toMs),
    platforms,
    categories,
    places,
    destinations,
    errors: overview.errors.by_type,
    recent
  };
}

/** Export a per-experience table as CSV for spreadsheet reporting. */
export function reportToCsv(report) {
  const header = [
    'experience_id', 'title', 'duration_seconds', 'starts', 'completed_views',
    'completion_rate', 'total_watch_seconds', 'average_watch_seconds',
    'average_progress_percent', 'average_watched_percent', 'replays', 'likes',
    'shares', 'engagement_total', 'error_events', 'views_with_errors',
    'failure_rate', 'abandoned_views', 'opened_never_played',
    'median_watch_seconds', 'p90_watch_seconds', 'stall_views', 'total_stalls',
    'average_startup_ms'
  ];
  /** @param {unknown} value */
  const cell = (value) => {
    const text = value === undefined || value === null ? '' : String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = [header.join(',')];
  for (const row of report.experiences ?? []) {
    lines.push([
      row.experience_id,
      row.title,
      row.duration_seconds,
      row.starts,
      row.completed_views,
      row.completion_rate,
      row.total_watch_seconds,
      row.average_watch_seconds,
      row.average_progress_percent,
      row.average_watched_percent,
      row.replays,
      row.engagement?.by_action?.like ?? 0,
      row.engagement?.by_action?.share ?? 0,
      row.engagement?.total ?? 0,
      row.errors?.total ?? 0,
      row.errors?.views_with_error ?? 0,
      row.errors?.failure_rate ?? 0,
      row.abandoned_views ?? 0,
      row.opened_never_played ?? 0,
      row.quality?.median_watch_seconds ?? 0,
      row.quality?.p90_watch_seconds ?? 0,
      row.quality?.stall_views ?? 0,
      row.quality?.total_stalls ?? 0,
      row.quality?.average_startup_ms ?? 0
    ].map(cell).join(','));
  }
  return `${lines.join('\n')}\n`;
}
