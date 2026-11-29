// @ts-check
/**
 * Pure playback accounting. No DOM, no network.
 *
 * Watch time is accumulated from `timeupdate` position deltas while playback
 * is actually running. Seeking, pauses, buffering and loops do not add watch
 * time, and marking a view complete never invents watch time that was not
 * observed.
 */

export const MAX_TICK_DELTA_SECONDS = 3;

export class PlaybackMeter {
  /** @param {{durationSeconds?: number, maxTickDeltaSeconds?: number}} [options] */
  constructor(options = {}) {
    this.duration = Math.max(0, Number(options.durationSeconds) || 0);
    this.maxTickDelta = Math.max(0.5, Number(options.maxTickDeltaSeconds) || MAX_TICK_DELTA_SECONDS);
    this.watched = 0;
    this.maxPosition = 0;
    this.lastPosition = 0;
    this.playing = false;
    this.completed = false;
    this.seeks = 0;
  }

  /** @param {number} value */
  setDuration(value) {
    if (Number.isFinite(value) && value > 0) {
      this.duration = value;
      this.watched = Math.min(this.watched, this.duration);
      this.maxPosition = Math.min(this.maxPosition, this.duration);
    }
  }

  /** Begin a fresh view. */
  start(position = 0) {
    const safe = Number.isFinite(position) ? Math.max(0, position) : 0;
    this.watched = 0;
    this.maxPosition = safe;
    this.lastPosition = safe;
    this.playing = true;
    this.completed = false;
    this.seeks = 0;
  }

  /** @param {number} [position] */
  pause(position = this.lastPosition) {
    this.playing = false;
    this.lastPosition = this.clamp(Number.isFinite(position) ? position : this.lastPosition);
  }

  /** @param {number} [position] */
  resume(position = this.lastPosition) {
    this.playing = true;
    this.lastPosition = this.clamp(Number.isFinite(position) ? position : this.lastPosition);
  }

  /**
   * A seek is not watch time. Reset the reference point so the jump is not
   * counted, and only extend the high-water position.
   * @param {number} position
   */
  seek(position) {
    const safe = this.clamp(Number.isFinite(position) ? position : this.lastPosition);
    this.lastPosition = safe;
    this.maxPosition = Math.max(this.maxPosition, safe);
    this.seeks += 1;
  }

  /**
   * Account for one playback tick.
   * @param {number} position
   * @param {{paused?: boolean, seeking?: boolean, stalled?: boolean}} [state]
   * @returns {number} media seconds added to watch time by this tick
   */
  tick(position, state = {}) {
    const safe = this.clamp(Number.isFinite(position) ? position : this.lastPosition);
    const delta = safe - this.lastPosition;
    this.lastPosition = safe;
    if (delta > 0) this.maxPosition = Math.max(this.maxPosition, safe);

    if (!this.playing || state.paused || state.seeking || state.stalled) {
      return 0;
    }
    // A backwards jump is a seek, and a jump larger than any real tick is a
    // seek too: neither is continuous playback.
    if (delta <= 0 || delta > this.maxTickDelta) {
      if (Math.abs(delta) > this.maxTickDelta) this.seeks += 1;
      return 0;
    }
    if (this.duration > 0) {
      const remaining = Math.max(0, this.duration - this.watched);
      const added = Math.min(delta, remaining);
      this.watched += added;
      return added;
    }
    this.watched += delta;
    return delta;
  }

  /**
   * Mark the view as completed. Position advances to the end, but watch time
   * stays exactly what was observed: a seek to the end is not 100% watched.
   */
  complete() {
    this.completed = true;
    this.playing = false;
    if (this.duration > 0) {
      this.maxPosition = this.duration;
      this.lastPosition = this.duration;
      this.watched = Math.min(this.watched, this.duration);
    }
  }

  /** @param {number} value */
  clamp(value) {
    if (!Number.isFinite(value) || value < 0) return 0;
    return this.duration > 0 ? Math.min(value, this.duration) : value;
  }

  /** @returns {Record<string, number | boolean>} */
  snapshot() {
    return {
      position: this.lastPosition,
      maxPosition: this.maxPosition,
      watched: this.watched,
      duration: this.duration,
      progress_percent: this.duration > 0
        ? Number(Math.min(100, (this.maxPosition / this.duration) * 100).toFixed(2))
        : 0,
      watched_percent: this.duration > 0
        ? Number(Math.min(100, (this.watched / this.duration) * 100).toFixed(2))
        : 0,
      playing: this.playing,
      completed: this.completed
    };
  }
}
