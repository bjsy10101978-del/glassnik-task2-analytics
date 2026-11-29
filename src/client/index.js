// @ts-check
/**
 * Browser-side tracker: turns video-element facts into canonical events.
 *
 * Responsibilities
 * - owns one `view_id` per playback of one Experience;
 * - guards against duplicate firing on rerender, loops and rapid switching;
 * - throttles progress heartbeats instead of emitting one per timeupdate;
 * - normalises and privacy-scrubs every event before it reaches the queue;
 * - flushes with `sendBeacon` when the page is hidden or unloaded.
 *
 * `attachVideo(video)` is the DOM integration; the rest of the class has no
 * DOM dependency, so it can be unit-tested with a plain object queue.
 */

import { EventQueue } from './event-queue.js';
import { PlaybackMeter } from './playback-meter.js';
import {
  ENGAGEMENT_TOGGLES,
  detectPlatformFromUserAgent,
  normalizeEvent,
  randomId
} from '../shared/event-schema.js';

/** MediaError.code values, mapped to the schema's error types. */
const MEDIA_ERROR_TYPES = {
  1: 'aborted',
  2: 'network_error',
  3: 'decode_error',
  4: 'src_not_supported'
};

/** @returns {number} a finite, non-negative number of seconds */
function seconds(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

const VIEWER_STORAGE_KEY = 'glassnik:viewer:v1';

/**
 * Read or create the stable anonymous viewer id. The value is an opaque random
 * UUID, never a name, email or device identifier.
 * @param {Storage | null} storage
 * @returns {string | undefined}
 */
function stableViewerId(storage) {
  if (!storage) return undefined;
  try {
    const existing = storage.getItem(VIEWER_STORAGE_KEY);
    if (existing && /^[A-Za-z0-9._:-]+$/.test(existing)) return existing;
    const created = randomId('viewer-');
    storage.setItem(VIEWER_STORAGE_KEY, created);
    return created;
  } catch {
    return undefined;
  }
}

/** @returns {Storage | null} */
function safeLocalStorage() {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return null;
    const probe = '__glassnik_probe__';
    storage.setItem(probe, '1');
    storage.removeItem(probe);
    return storage;
  } catch {
    return null;
  }
}

export class ExperienceTracker {
  /**
   * @param {{
   *   queue?: EventQueue,
   *   sessionId?: string,
   *   viewerId?: string,
   *   platform?: 'android' | 'ios' | 'web',
   *   experiences?: Array<Record<string, any>>,
   *   now?: () => Date,
   *   dedupeWindowMs?: number,
   *   progressStepPercent?: number,
   *   progressHeartbeatMs?: number,
   *   loopGuardMs?: number,
   *   musicEnabled?: boolean
   * }} [options]
   */
  constructor(options = {}) {
    this.queue = options.queue ?? new EventQueue();
    this.sessionId = options.sessionId ?? randomId('sess-');
    this.viewerId = options.viewerId;
    this.platform = options.platform ??
      (typeof navigator !== 'undefined'
        ? detectPlatformFromUserAgent(navigator.userAgent)
        : 'web');
    if (this.platform === 'unknown') this.platform = 'web';
    this.experiences = options.experiences ?? [];
    this.now = options.now ?? (() => new Date());
    this.dedupeWindowMs = Math.max(0, options.dedupeWindowMs ?? 750);
    this.progressStepPercent = Math.max(0.5, options.progressStepPercent ?? 5);
    this.progressHeartbeatMs = Math.max(1000, options.progressHeartbeatMs ?? 15000);
    this.loopGuardMs = Math.max(0, options.loopGuardMs ?? 1500);
    // Undefined means "the host app has not told us"; false is a real state.
    this.musicState = typeof options.musicEnabled === 'boolean' ? options.musicEnabled : undefined;

    this.sequence = 0;
    /** @type {Record<string, any> | null} */
    this.view = null;
    /** @type {Map<string, number>} */
    this._dedupe = new Map();
    /** @type {Set<string>} */
    this._engagement = new Set();
    this._lastLoopAt = 0;
    /** @type {WeakMap<object, () => void>} */
    this._videoDetachers = new WeakMap();
  }

  /** @returns {string | undefined} */
  get currentViewId() {
    return this.view?.id;
  }

  /**
   * Start one view. Calling it again for the same Experience while that view
   * is still live is a rerender and is ignored.
   *
   * @param {string} experienceId
   * @param {{
   *   durationSeconds?: number,
   *   viewId?: string,
   *   replayOfViewId?: string,
   *   position?: number,
   *   timeToFirstPlayMs?: number,
   *   force?: boolean
   * }} [options]
   * @returns {{id: string, experienceId: string} | null}
   */
  start(experienceId, options = {}) {
    if (!experienceId) return null;
    if (!options.force && this.view && this.view.experienceId === experienceId &&
      !this.view.ended && !this.view.skipped) {
      return this.view;
    }
    if (!options.force && this.view && !this.view.ended && !this.view.skipped) {
      this.skip('viewer_switched_experience');
    }

    const catalogue = this.experiences.find((exp) => exp && exp.id === experienceId);
    const durationSeconds = seconds(options.durationSeconds) ||
      seconds(catalogue?.duration_seconds);
    const position = seconds(options.position);

    const view = {
      id: options.viewId ?? randomId('view-'),
      experienceId,
      meter: new PlaybackMeter({ durationSeconds }),
      startedAt: this.now().getTime(),
      lastProgressAt: 0,
      lastProgressPercent: 0,
      completedFired: false,
      replayOfViewId: options.replayOfViewId,
      ended: false,
      skipped: false,
      stallCount: 0,
      bufferingSeconds: 0,
      stallStartedAt: /** @type {number | null} */ (null),
      /** @type {Set<string>} */
      once: new Set()
    };
    this.view = view;
    view.meter.start(position);
    view.lastProgressAt = view.startedAt;

    const startupMs = Number(options.timeToFirstPlayMs);
    this._emit('experience_started', {
      experience_id: experienceId,
      view_id: view.id,
      position_seconds: position,
      watch_duration_seconds: 0,
      video_duration_seconds: durationSeconds,
      ...(Number.isFinite(startupMs) && startupMs >= 0
        ? { time_to_first_play_ms: Math.round(startupMs) }
        : {}),
      ...(options.replayOfViewId ? { replay_of_view_id: options.replayOfViewId } : {})
    }, { view });
    return { id: view.id, experienceId };
  }

  /**
   * Feed a playback tick (call from `timeupdate`).
   * @param {number} position
   * @param {{paused?: boolean, seeking?: boolean, stalled?: boolean}} [state]
   * @returns {number} watch seconds added
   */
  update(position, state = {}) {
    if (!this.view) return 0;
    const added = this.view.meter.tick(position, state);
    const snapshot = this.view.meter.snapshot();
    const nowMs = this.now().getTime();

    const stepped = snapshot.progress_percent >= this.view.lastProgressPercent + this.progressStepPercent;
    const heartbeatDue = nowMs - this.view.lastProgressAt >= this.progressHeartbeatMs;
    if (added > 0 && (stepped || heartbeatDue)) {
      this._emit('experience_progress', this._metrics(), {
        view: this.view,
        key: `progress:${this.view.id}:${Math.floor(snapshot.progress_percent / this.progressStepPercent)}`
      });
      this.view.lastProgressPercent = snapshot.progress_percent;
      this.view.lastProgressAt = nowMs;
    }
    return added;
  }

  /** @param {string} [reason] */
  pause(reason = 'user') {
    if (!this.view || !this.view.meter.playing) return;
    this.view.meter.pause();
    this._emit('experience_paused', { ...this._metrics(), reason }, { view: this.view });
  }

  resume() {
    if (!this.view || this.view.meter.playing) return;
    this.view.meter.resume();
    this._emit('experience_resumed', this._metrics(), { view: this.view });
  }

  /** Natural end of playback: one completed event per view. */
  ended() {
    if (!this.view || this.view.completedFired) return;
    this.view.meter.complete();
    this.view.completedFired = true;
    this.view.ended = true;
    this._emit('experience_completed', { ...this._metrics(), reason: 'ended' }, {
      view: this.view,
      once: 'experience_completed'
    });
  }

  /**
   * Playback looped back to the start: that is a new view of the same
   * Experience, so it counts as one replay. The guard stops a looping element
   * from emitting a replay on every tick.
   */
  loop() {
    const previous = this.view;
    if (!previous) return null;
    const nowMs = this.now().getTime();
    if (nowMs - this._lastLoopAt < this.loopGuardMs) return previous;
    this._lastLoopAt = nowMs;
    const view = this.start(previous.experienceId, {
      durationSeconds: previous.meter.duration,
      replayOfViewId: previous.id,
      force: true
    });
    this._emit('experience_replayed', {
      ...this._metrics(),
      replay_of_view_id: previous.id
    }, { view: this.view, once: 'experience_replayed' });
    return view;
  }

  /** Abandon the current view because the viewer moved on. */
  skip(reason = 'viewer_switched_experience') {
    if (!this.view || this.view.skipped || this.view.ended) return;
    this.view.skipped = true;
    this._emit('experience_skipped', { ...this._metrics(), reason }, {
      view: this.view,
      once: 'experience_skipped'
    });
  }

  /**
   * @param {string} type
   * @param {string} [message]
   * @param {{fatal?: boolean, code?: string}} [options]
   */
  error(type, message, options = {}) {
    if (!this.view) return;
    this._emit('experience_error', {
      ...this._metrics(),
      error: {
        type: type || 'unknown_error',
        ...(message ? { message } : {}),
        ...(options.code ? { code: options.code } : {}),
        fatal: options.fatal ?? true
      }
    }, { view: this.view, key: `error:${this.view.id}:${type}` });
  }

  /**
   * @param {string} action like|unlike|share|save|unsave|comment|reaction
   * @param {unknown} [value]
   */
  engage(action, value) {
    if (!this.view || typeof action !== 'string') return;
    const normalised = action.trim().toLowerCase();
    const toggle = ENGAGEMENT_TOGGLES[normalised];
    const stateKey = toggle ? `${this.view.id}:${normalised}` : undefined;
    // A like cannot fire twice while the viewer has not un-liked.
    if (stateKey) {
      if (this._engagement.has(stateKey)) return;
      this._engagement.delete(`${this.view.id}:${toggle}`);
      this._engagement.add(stateKey);
    }
    this._emit('experience_engagement', {
      ...this._metrics(),
      engagement: {
        action: normalised,
        ...(value !== undefined ? { value } : {})
      }
    }, {
      view: this.view,
      // Toggles are guarded by their like/unlike state above; the time window
      // only suppresses accidental repeats of one-shot actions.
      ...(toggle ? {} : { key: `engagement:${this.view.id}:${normalised}`, dedupeMs: 300 })
    });
  }

  /** @param {string} categoryId */
  categorySelected(categoryId) {
    this._navigation('category_selected', { category_id: categoryId });
  }

  /** @param {string} placeId */
  placeSelected(placeId) {
    this._navigation('place_selected', { place_id: placeId });
  }

  /** @param {string} destinationId */
  destinationSelected(destinationId) {
    this._navigation('destination_selected', { destination_id: destinationId });
  }

  /** Record that music is on, both as a navigation event and as view state. */
  musicEnabled() {
    this.musicState = true;
    this._navigation('music_enabled');
  }

  /** Record that music is off; views started afterwards carry music_enabled=false. */
  musicDisabled() {
    this.musicState = false;
    this._navigation('music_disabled');
  }

  /** @param {boolean} enabled */
  setMusicEnabled(enabled) {
    if (enabled) this.musicEnabled();
    else this.musicDisabled();
  }

  /** Mark the start of a buffering stall. Repeated calls do not stack. */
  stallStarted() {
    if (!this.view || this.view.stallStartedAt !== null) return;
    this.view.stallStartedAt = this.now().getTime();
  }

  /** Close the current stall and add its duration to the view total. */
  stallEnded() {
    const view = this.view;
    if (!view || view.stallStartedAt === null) return;
    const elapsed = Math.max(0, this.now().getTime() - view.stallStartedAt);
    view.stallStartedAt = null;
    if (elapsed <= 0) return;
    view.stallCount += 1;
    view.bufferingSeconds += elapsed / 1000;
  }

  /** @param {string} [playlistId] */
  playlistStarted(playlistId) {
    this._navigation('playlist_started', playlistId ? { playlist_id: playlistId } : {});
  }

  premiumPageViewed() {
    this._navigation('premium_page_viewed');
  }

  /**
   * Attach to a real `<video>` element: play/pause/seek/buffer/end/error and
   * `timeupdate` are translated into canonical events.
   *
   * @param {any} video a HTMLVideoElement
   * @param {{
   *   experienceId?: string | (() => string | undefined),
   *   onError?: (error: unknown) => void,
   *   visibility?: () => boolean
   * }} [options] `experienceId` may be a function so a source swap is picked up;
   * `visibility` reports whether the page is hidden (for pause reasons)
   * @returns {() => void} detach function
   */
  attachVideo(video, options = {}) {
    if (!video || typeof video.addEventListener !== 'function') {
      throw new TypeError('attachVideo requires a video element.');
    }
    const existing = this._videoDetachers.get(video);
    if (existing) return existing;

    const resolveExperienceId = typeof options.experienceId === 'function'
      ? options.experienceId
      : () => options.experienceId;
    const report = options.onError ?? ((error) => this.queue.onError?.(error));
    const isHidden = options.visibility ??
      (() => globalThis.document?.visibilityState === 'hidden');

    const duration = () => seconds(video.duration);
    let stalled = false;
    let lastTime = seconds(video.currentTime);
    let loadedAt = null;
    let firstPlayAt = null;

    /** Ensure a live view exists for the element's current Experience. */
    const ensureView = (startupMs) => {
      const experienceId = resolveExperienceId();
      if (!experienceId) return null;
      const live = this.view && this.view.experienceId === experienceId &&
        !this.view.ended && !this.view.skipped;
      if (live) return this.view;
      if (this.view && this.view.experienceId === experienceId && this.view.ended) {
        this.loop();
        return this.view;
      }
      this.start(experienceId, {
        durationSeconds: duration() || undefined,
        position: seconds(video.currentTime),
        timeToFirstPlayMs: startupMs
      });
      return this.view;
    };

    const onPlaybackStart = () => {
      if (stalled) {
        this.stallEnded();
        stalled = false;
      }
      try {
        const at = this.now().getTime();
        if (firstPlayAt === null) firstPlayAt = at;
        const startupMs = loadedAt !== null && firstPlayAt !== null
          ? Math.max(0, firstPlayAt - loadedAt)
          : undefined;
        const view = ensureView(startupMs);
        if (!view) return;
        if (!view.meter.playing) this.resume();
        lastTime = seconds(video.currentTime);
      } catch (error) {
        report(error);
      }
    };

    const onPause = () => {
      if (video.ended) return; // the ended handler records completion
      // A pause caused by the page going to the background is not a viewer
      // action, so it gets its own reason instead of being counted as intent.
      this.pause(isHidden() ? 'background' : 'user');
      lastTime = seconds(video.currentTime);
    };

    const onEnded = () => {
      this.ended();
      lastTime = duration() || lastTime;
    };

    const onTimeUpdate = () => {
      const time = seconds(video.currentTime);
      const view = this.view;
      if (!view) {
        lastTime = time;
        return;
      }
      try {
        if (duration() > 0) view.meter.setDuration(duration());
        const looped = lastTime > 0 && time + 1 < lastTime &&
          duration() > 0 && lastTime >= duration() - 1.5;
        if (looped) {
          // A native loop restarts silently; it is one replay, not a seek.
          this.loop();
        } else {
          this.update(time, { paused: video.paused, seeking: video.seeking, stalled });
        }
      } catch (error) {
        report(error);
      }
      lastTime = time;
    };

    const onSeeking = () => {
      const time = seconds(video.currentTime);
      if (this.view) this.view.meter.seek(time);
      lastTime = time;
    };

    const onWaiting = () => {
      if (stalled) return;
      stalled = true;
      this.stallStarted();
    };

    const onError = () => {
      const mediaError = video.error ?? {};
      const code = Number(mediaError.code) || 0;
      const type = MEDIA_ERROR_TYPES[code] ?? 'media_error';
      if (!this.view) {
        const experienceId = resolveExperienceId();
        if (experienceId) this.start(experienceId, { durationSeconds: duration() || undefined });
      }
      this.error(type, typeof mediaError.message === 'string' ? mediaError.message : undefined, {
        fatal: code !== 1,
        ...(code ? { code: `media-${code}` } : {})
      });
    };

    const onDurationKnown = () => {
      if (loadedAt === null) loadedAt = this.now().getTime();
      if (this.view && duration() > 0) this.view.meter.setDuration(duration());
    };

    const onLoadStart = () => {
      loadedAt = null;
      firstPlayAt = null;
    };

    /** @type {Record<string, () => void>} */
    const handlers = {
      play: onPlaybackStart,
      playing: onPlaybackStart,
      pause: onPause,
      ended: onEnded,
      timeupdate: onTimeUpdate,
      seeking: onSeeking,
      waiting: onWaiting,
      error: onError,
      loadedmetadata: onDurationKnown,
      durationchange: onDurationKnown,
      loadstart: onLoadStart
    };

    for (const [type, handler] of Object.entries(handlers)) {
      video.addEventListener(type, handler);
    }

    const detach = () => {
      for (const [type, handler] of Object.entries(handlers)) {
        video.removeEventListener(type, handler);
      }
      this._videoDetachers.delete(video);
    };
    this._videoDetachers.set(video, detach);

    // The element may already be playing when the tracker is attached.
    if (!video.paused) {
      firstPlayAt = this.now().getTime();
      onPlaybackStart();
    }
    return detach;
  }

  /**
   * @param {string} type
   * @param {Record<string, string>} [context]
   */
  _navigation(type, context) {
    const dedupeKey = `nav:${type}:${context ? Object.values(context).join(':') : ''}`;
    this._emit(type, context ? { context } : {}, { key: dedupeKey });
  }

  /** @returns {Record<string, number>} */
  _metrics() {
    if (!this.view) return {};
    const snapshot = this.view.meter.snapshot();
    return {
      video_duration_seconds: snapshot.duration,
      watch_duration_seconds: Number(snapshot.watched.toFixed(3)),
      position_seconds: Number(snapshot.maxPosition.toFixed(3)),
      progress_percent: Number(snapshot.progress_percent.toFixed(2)),
      stall_count: this.view.stallCount,
      buffering_seconds: Number(this.view.bufferingSeconds.toFixed(3)),
      ...(typeof this.musicState === 'boolean' ? { music_enabled: this.musicState } : {})
    };
  }

  /**
   * @param {string} type
   * @param {Record<string, any>} extra
   * @param {{view?: Record<string, any> | null, key?: string, once?: string, dedupeMs?: number}} [options]
   * @returns {Record<string, any> | null}
   */
  _emit(type, extra, options = {}) {
    const view = options.view ?? null;
    if (options.once && view?.once?.has(options.once)) return null;

    const now = this.now();
    if (options.key) {
      const last = this._dedupe.get(options.key);
      const windowMs = options.dedupeMs ?? this.dedupeWindowMs;
      if (typeof last === 'number' && now.getTime() - last < windowMs) return null;
      this._dedupe.set(options.key, now.getTime());
      if (this._dedupe.size > 200) {
        const oldest = this._dedupe.keys().next().value;
        if (oldest !== undefined) this._dedupe.delete(oldest);
      }
    }

    const raw = {
      event_type: type,
      session_id: this.sessionId,
      viewer_id: this.viewerId,
      device_platform: this.platform,
      sequence: this.sequence,
      occurred_at: now.toISOString(),
      ...(view ? { experience_id: view.experienceId, view_id: view.id } : {}),
      ...(view && typeof this.musicState === 'boolean' ? { music_enabled: this.musicState } : {}),
      ...extra
    };

    let event;
    try {
      event = normalizeEvent(raw, { now, experiences: this.experiences }).event;
    } catch (error) {
      this.queue.onError?.(error);
      return null;
    }
    this.sequence += 1;
    if (options.once && view) view.once.add(options.once);
    return this.queue.enqueue(event) ? event : null;
  }

  /** @param {{beacon?: boolean}} [options] */
  flush(options = {}) {
    return this.queue.flush(options);
  }

  destroy() {
    this.queue.stop();
    this.view = null;
  }
}

/**
 * Flush the queue with `sendBeacon` when the page is hidden or unloaded.
 * @param {EventQueue} queue
 * @param {{windowRef?: any, documentRef?: any}} [options]
 * @returns {() => void} detach function
 */
export function installPageLifecycle(queue, options = {}) {
  const windowRef = options.windowRef ?? globalThis.window;
  const documentRef = options.documentRef ?? globalThis.document;
  if (!windowRef || typeof windowRef.addEventListener !== 'function') return () => {};

  const sendBeacon = () => { void queue.flush({ beacon: true }); };
  const onVisibility = () => {
    if (documentRef && documentRef.visibilityState === 'hidden') sendBeacon();
  };
  const onOnline = () => { void queue.flush(); };

  windowRef.addEventListener('pagehide', sendBeacon);
  windowRef.addEventListener('beforeunload', sendBeacon);
  windowRef.addEventListener('online', onOnline);
  documentRef?.addEventListener('visibilitychange', onVisibility);

  return () => {
    windowRef.removeEventListener('pagehide', sendBeacon);
    windowRef.removeEventListener('beforeunload', sendBeacon);
    windowRef.removeEventListener('online', onOnline);
    documentRef?.removeEventListener('visibilitychange', onVisibility);
  };
}

/**
 * Build a tracker wired to localStorage persistence and page lifecycle.
 * `persistViewerId` keeps one opaque anonymous id across browser sessions so
 * replays are attributable; it is opt-in because it is a stable identifier.
 * @param {ConstructorParameters<typeof ExperienceTracker>[0] & {endpoint?: string, storage?: Storage | null, persistViewerId?: boolean}} [options]
 * @returns {{tracker: ExperienceTracker, queue: EventQueue, detach: () => void}}
 */
export function createTracker(options = {}) {
  const storage = options.storage === undefined ? safeLocalStorage() : options.storage;
  const queue = options.queue ?? new EventQueue({
    endpoint: options.endpoint,
    storage
  });
  queue.start();
  const viewerId = options.viewerId ??
    (options.persistViewerId ? stableViewerId(storage) : undefined);
  const tracker = new ExperienceTracker({ ...options, queue, viewerId });
  const detach = installPageLifecycle(queue);
  return { tracker, queue, detach };
}

export { EventQueue, PlaybackMeter };
