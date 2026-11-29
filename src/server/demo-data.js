// @ts-check
import { normalizeEvent } from '../shared/event-schema.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Small deterministic PRNG so the demo dataset is reproducible.
 * @param {number} seed
 * @returns {() => number}
 */
function mulberry32(seed) {
  let value = seed >>> 0;
  return () => {
    value += 0x6d2b79f5;
    let t = value;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generate a mixed, reproducible dataset: complete, partial, seek-to-end,
 * replayed, interrupted and error views across several Experiences, platforms,
 * named viewers and anonymous sessions.
 *
 * Creator ownership is catalogue metadata (`videographer_id`); events stay
 * creator-neutral, so ownership is resolved at report time.
 *
 * The scenarios are chosen so the dataset exercises every analytics rule:
 * watch time is cumulative (never the sum of heartbeats), a seek to the end
 * does not complete a view, and a replay is a second view of the same
 * Experience by the same viewer/session.
 *
 * @param {{
 *   experiences?: Array<Record<string, any>>,
 *   now?: Date,
 *   sessionCount?: number,
 *   seed?: number
 * }} [options]
 * @returns {Array<Record<string, any>>}
 */
export function generateDemoEvents(options = {}) {
  const experiences = (options.experiences ?? []).filter(
    (exp) => exp && typeof exp.id === 'string' && exp.id !== 'exp-broken-stream-test'
  );
  if (experiences.length === 0) return [];

  const now = options.now instanceof Date ? options.now : new Date();
  const random = mulberry32(options.seed ?? 20261124);
  const sessionCount = Math.max(1, options.sessionCount ?? 24);
  const platforms = ['web', 'android', 'ios'];
  /** @type {Array<Record<string, any>>} */
  const rawEvents = [];
  let eventCounter = 0;

  /**
   * @param {Date} at
   * @param {Record<string, any>} fields
   * @param {string} type
   * @param {Record<string, any>} [extra]
   */
  const push = (at, fields, type, extra = {}) => {
    eventCounter += 1;
    rawEvents.push({
      event_id: `demo-${String(eventCounter).padStart(5, '0')}`,
      event_type: type,
      experience_id: fields.experience_id,
      view_id: fields.view_id,
      session_id: fields.session_id,
      viewer_id: fields.viewer_id,
      device_platform: fields.device_platform,
      occurred_at: at.toISOString(),
      sequence: eventCounter,
      video_duration_seconds: fields.video_duration_seconds,
      watch_duration_seconds: fields.watch_duration_seconds ?? 0,
      position_seconds: fields.position_seconds ?? 0,
      progress_percent: fields.progress_percent ?? 0,
      context: fields.context,
      ...(typeof fields.music_enabled === 'boolean' ? { music_enabled: fields.music_enabled } : {}),
      ...(Number.isFinite(fields.time_to_first_play_ms)
        ? { time_to_first_play_ms: fields.time_to_first_play_ms }
        : {}),
      ...(Number.isFinite(fields.stall_count) ? { stall_count: fields.stall_count } : {}),
      ...(Number.isFinite(fields.buffering_seconds)
        ? { buffering_seconds: fields.buffering_seconds }
        : {}),
      ...(extra.reason ? { reason: extra.reason } : {}),
      ...(extra.error ? { error: extra.error } : {}),
      ...(extra.engagement ? { engagement: extra.engagement } : {}),
      ...(extra.replay_of_view_id ? { replay_of_view_id: extra.replay_of_view_id } : {}),
      ...(extra.context ? { context: extra.context } : {})
    });
  };

  for (let sessionIndex = 0; sessionIndex < sessionCount; sessionIndex += 1) {
    const sessionId = `demo-session-${String(sessionIndex + 1).padStart(3, '0')}`;
    const anonymous = sessionIndex % 6 === 5;
    const viewerId = anonymous
      ? undefined
      : `demo-viewer-${String((sessionIndex % 9) + 1).padStart(2, '0')}`;
    const platform = platforms[sessionIndex % platforms.length];
    const dayOffset = 1 + Math.floor(random() * 27);
    const startClock = new Date(
      now.getTime() - dayOffset * DAY_MS - Math.floor(random() * 6 * 60 * 60 * 1000)
    );
    let clock = startClock;

    // Navigation bursts happen at the start of a session.
    if (sessionIndex % 4 === 0) {
      const navBase = { experience_id: undefined, view_id: undefined, session_id: sessionId, viewer_id: viewerId, device_platform: platform };
      const navExp = experiences[sessionIndex % experiences.length];
      push(clock, navBase, 'category_selected', {
        context: { category_id: navExp.category_id }
      });
      clock = new Date(clock.getTime() + 400);
      push(clock, { ...navBase }, 'place_selected', { context: { place_id: navExp.place_id } });
      clock = new Date(clock.getTime() + 400);
      push(clock, { ...navBase }, 'destination_selected', {
        context: { destination_id: navExp.destination_id }
      });
      clock = new Date(clock.getTime() + 500);
      push(clock, { ...navBase }, 'music_enabled');
      clock = new Date(clock.getTime() + 500);
      push(clock, { ...navBase }, 'playlist_started');
      clock = new Date(clock.getTime() + 600);
      push(clock, { ...navBase }, 'premium_page_viewed');
      clock = new Date(clock.getTime() + 600);
      if (sessionIndex % 8 === 0) push(clock, { ...navBase }, 'music_disabled');
      clock = new Date(clock.getTime() + 600);
    }

    const viewCount = 1 + Math.floor(random() * 3);
    let previousExperienceId;
    let previousViewId;

    for (let viewIndex = 0; viewIndex < viewCount; viewIndex += 1) {
      // A replay deliberately re-picks the previous Experience, so replays are
      // a guaranteed part of the dataset instead of a rare coincidence.
      const replay = Boolean(previousExperienceId) && random() < 0.3;
      const exp = replay
        ? experiences.find((item) => item.id === previousExperienceId) ?? experiences[0]
        : experiences[Math.floor(random() * experiences.length)];
      const duration = exp.duration_seconds ?? 10;
      const viewId = `demo-view-${sessionIndex + 1}-${viewIndex + 1}`;
      // Rapid switches: sometimes the next view starts seconds after this one.
      const rapidSwitch = viewIndex > 0 && random() < 0.25;
      const roll = random();
      /** @type {'completed' | 'partial' | 'seek_to_end' | 'fatal_error' | 'soft_error' | 'opened' | 'interrupted'} */
      let scenario;
      if (roll < 0.34) scenario = 'completed';
      else if (roll < 0.58) scenario = 'partial';
      else if (roll < 0.72) scenario = 'seek_to_end';
      else if (roll < 0.81) scenario = 'fatal_error';
      else if (roll < 0.89) scenario = 'soft_error';
      else if (roll < 0.94) scenario = 'opened';
      else scenario = 'interrupted';

      // Music is per view, not per session, so it can be compared later.
      const musicEnabled = random() < 0.62;
      const startupMs = Math.round(
        (platform === 'web' ? 320 : platform === 'android' ? 780 : 620) + random() * 1100
      );
      const stallCount = scenario === 'soft_error' || random() < 0.18
        ? 1 + Math.floor(random() * 2)
        : 0;
      const bufferingSeconds = stallCount > 0
        ? Number((stallCount * (0.35 + random() * 1.1)).toFixed(2))
        : 0;

      const fields = {
        experience_id: exp.id,
        view_id: viewId,
        session_id: sessionId,
        viewer_id: viewerId,
        device_platform: platform,
        video_duration_seconds: duration,
        watch_duration_seconds: 0,
        position_seconds: 0,
        progress_percent: 0,
        context: {
          category_id: exp.category_id,
          place_id: exp.place_id,
          destination_id: exp.destination_id
        },
        music_enabled: musicEnabled,
        time_to_first_play_ms: startupMs,
        stall_count: stallCount,
        buffering_seconds: bufferingSeconds
      };

      let watchRatio;
      let positionRatio;
      switch (scenario) {
        case 'completed':
          watchRatio = 0.94 + random() * 0.06;
          positionRatio = 1;
          break;
        case 'partial':
          watchRatio = 0.18 + random() * 0.55;
          positionRatio = Math.min(0.92, watchRatio + 0.05 + random() * 0.2);
          break;
        case 'seek_to_end':
          // Watches a little, scrubs to the end: progress is 100%, watch is not.
          watchRatio = 0.12 + random() * 0.2;
          positionRatio = 1;
          break;
        case 'fatal_error':
          watchRatio = 0.05 + random() * 0.25;
          positionRatio = watchRatio;
          break;
        case 'soft_error':
          watchRatio = 0.4 + random() * 0.3;
          positionRatio = watchRatio;
          break;
        case 'opened':
          // The Experience page opened, but playback never started.
          watchRatio = 0;
          positionRatio = 0;
          break;
        default:
          watchRatio = 0.1 + random() * 0.3;
          positionRatio = watchRatio;
          break;
      }

      const watchSeconds = Math.min(duration, duration * watchRatio);
      const positionSeconds = Math.min(duration, duration * positionRatio);
      const viewStart = new Date(clock.getTime());

      if (replay && previousViewId) {
        push(viewStart, fields, 'experience_replayed', { replay_of_view_id: previousViewId });
      }
      push(viewStart, fields, 'experience_started');

      const hasPause = scenario !== 'opened' && random() < 0.3 && watchSeconds > 1;
      if (hasPause) {
        const pauseAt = new Date(viewStart.getTime() + watchSeconds * 350);
        const pausedWatch = watchSeconds * 0.4;
        const pausedPosition = positionSeconds * 0.4;
        push(pauseAt, {
          ...fields,
          watch_duration_seconds: pausedWatch,
          position_seconds: pausedPosition,
          progress_percent: duration ? (pausedPosition / duration) * 100 : 0
        }, 'experience_paused', { reason: 'user' });
        const resumeAt = new Date(pauseAt.getTime() + 3000);
        push(resumeAt, {
          ...fields,
          watch_duration_seconds: pausedWatch,
          position_seconds: pausedPosition,
          progress_percent: duration ? (pausedPosition / duration) * 100 : 0
        }, 'experience_resumed');
      }

      for (const fraction of scenario === 'opened' ? [] : [0.5, 0.75, 1]) {
        const at = new Date(
          viewStart.getTime() + watchSeconds * fraction * 1000 + (hasPause ? 3000 : 0)
        );
        const heartbeatWatch = watchSeconds * fraction;
        const heartbeatPosition = positionSeconds * fraction;
        push(at, {
          ...fields,
          watch_duration_seconds: heartbeatWatch,
          position_seconds: heartbeatPosition,
          progress_percent: duration ? (heartbeatPosition / duration) * 100 : 0
        }, 'experience_progress');
      }

      const endAt = new Date(viewStart.getTime() + watchSeconds * 1000 + (hasPause ? 3000 : 0));

      if (scenario === 'fatal_error') {
        push(endAt, {
          ...fields,
          watch_duration_seconds: watchSeconds,
          position_seconds: positionSeconds,
          progress_percent: duration ? (positionSeconds / duration) * 100 : 0
        }, 'experience_error', {
          error: {
            type: random() < 0.5 ? 'network_error' : 'decode_error',
            message: 'Demo playback failure',
            code: 'demo-4xx',
            fatal: true
          }
        });
      } else if (scenario === 'completed') {
        push(new Date(endAt.getTime() + 400), {
          ...fields,
          watch_duration_seconds: Math.min(duration, Math.max(watchSeconds, duration * 0.95)),
          position_seconds: duration,
          progress_percent: 100
        }, 'experience_completed', { reason: 'ended' });
      } else if (scenario === 'interrupted') {
        push(new Date(endAt.getTime() + 300), {
          ...fields,
          watch_duration_seconds: watchSeconds,
          position_seconds: positionSeconds,
          progress_percent: duration ? (positionSeconds / duration) * 100 : 0
        }, 'experience_skipped', { reason: 'viewer_switched_experience' });
      }

      if (scenario === 'soft_error' || random() < 0.1) {
        push(new Date(viewStart.getTime() + 700), {
          ...fields,
          watch_duration_seconds: Math.min(watchSeconds, 1),
          position_seconds: Math.min(positionSeconds, 1),
          progress_percent: duration ? (Math.min(positionSeconds, 1) / duration) * 100 : 0
        }, 'experience_error', {
          error: { type: 'buffer_stall', message: 'Playback stalled while buffering', fatal: false }
        });
      }

      // Engagement, including the reversing actions.
      const engagementRoll = random();
      if (engagementRoll < 0.3) {
        push(new Date(viewStart.getTime() + 900), fields, 'experience_engagement', {
          engagement: { action: 'like' }
        });
        if (engagementRoll < 0.08) {
          push(new Date(viewStart.getTime() + 1400), fields, 'experience_engagement', {
            engagement: { action: 'unlike' }
          });
        }
      } else if (engagementRoll < 0.42) {
        push(new Date(viewStart.getTime() + 900), fields, 'experience_engagement', {
          engagement: { action: 'save' }
        });
      }
      if (random() < 0.12) {
        push(new Date(viewStart.getTime() + 1100), fields, 'experience_engagement', {
          engagement: { action: 'share' }
        });
      }
      if (random() < 0.08) {
        push(new Date(viewStart.getTime() + 1300), fields, 'experience_engagement', {
          engagement: { action: 'reaction', value: 'love' }
        });
      }
      if (random() < 0.06) {
        push(new Date(viewStart.getTime() + 1500), fields, 'experience_engagement', {
          engagement: { action: 'comment', value: 'Great POV' }
        });
      }

      previousExperienceId = exp.id;
      previousViewId = viewId;
      // Advance the session clock, keeping rapid switching possible.
      const gap = rapidSwitch ? 0.5 : Math.max(4, Math.min(20, watchSeconds + 3));
      clock = new Date(viewStart.getTime() + gap * 1000);
    }
  }

  // Deliberate duplicates prove the collector deduplicates by event_id rather
  // than counting the same event twice.
  for (const index of [10, 40, 75, 120, 180]) {
    if (rawEvents[index]) rawEvents.push({ ...rawEvents[index] });
  }

  return rawEvents
    .map((raw) => {
      const { event } = normalizeEvent(raw, { now, experiences });
      const receivedAt = new Date(Date.parse(event.occurred_at) + 250).toISOString();
      return { ...event, received_at: receivedAt };
    })
    .sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at));
}
