// @ts-check
/**
 * Shared event vocabulary, privacy scrubbing and validation.
 *
 * Used by the browser tracker and the Node collector, so both sides agree on
 * names, field types and privacy rules. No DOM or Node-specific imports.
 *
 * Privacy model: events are rebuilt from an allowlist, never by deleting keys
 * from the input. Anything that is not a known, necessary analytics field is
 * dropped, and free-text fields are scrubbed of emails, phone numbers, IPs,
 * card-like numbers, URLs with query strings and JavaScript stack frames.
 */

export const SCHEMA_VERSION = 1;

/** Canonical event names. "Experience" is Glassnik's word for a video. */
export const EVENT_TYPES = Object.freeze([
  'experience_started',
  'experience_progress',
  'experience_completed',
  'experience_replayed',
  'experience_paused',
  'experience_resumed',
  'experience_error',
  'experience_engagement',
  'experience_skipped',
  'category_selected',
  'place_selected',
  'destination_selected',
  'music_enabled',
  'music_disabled',
  'playlist_started',
  'premium_page_viewed'
]);

/** Events that belong to one viewing session of one video. */
export const VIDEO_EVENT_TYPES = Object.freeze([
  'experience_started',
  'experience_progress',
  'experience_completed',
  'experience_replayed',
  'experience_paused',
  'experience_resumed',
  'experience_error',
  'experience_engagement',
  'experience_skipped'
]);

/** Events that describe browsing/navigation rather than playback. */
export const NAVIGATION_EVENT_TYPES = Object.freeze(
  EVENT_TYPES.filter((type) => !VIDEO_EVENT_TYPES.includes(type))
);

/** Supported engagement actions, including the reversing actions. */
export const ENGAGEMENT_ACTIONS = Object.freeze([
  'like',
  'unlike',
  'share',
  'save',
  'unsave',
  'comment',
  'reaction'
]);

/** Actions that are a state toggle and must not be double-counted. */
export const ENGAGEMENT_TOGGLES = Object.freeze({
  like: 'unlike',
  unlike: 'like',
  save: 'unsave',
  unsave: 'save'
});

/** Platform values emitted by the tracker. `unknown` is tolerated, not sent. */
export const PLATFORMS = Object.freeze(['android', 'ios', 'web', 'unknown']);

/**
 * The only reasons an event may carry. Anything else is recorded as `other`,
 * so a free-text field cannot become a place where personal data persists.
 */
export const REASON_VALUES = Object.freeze([
  'ended',
  'user',
  'background',
  'viewer_switched_experience',
  'seek',
  'error',
  'unload',
  'loop',
  'inactivity',
  'other'
]);

/** Aliases accepted from older or integration payloads. */
export const EVENT_ALIASES = Object.freeze({
  experience_start: 'experience_started',
  video_start: 'experience_started',
  video_started: 'experience_started',
  play: 'experience_started',
  started: 'experience_started',
  experience_progress_update: 'experience_progress',
  video_progress: 'experience_progress',
  watch_duration: 'experience_progress',
  watch_heartbeat: 'experience_progress',
  heartbeat: 'experience_progress',
  progress: 'experience_progress',
  experience_complete: 'experience_completed',
  experience_ended: 'experience_completed',
  video_complete: 'experience_completed',
  video_completed: 'experience_completed',
  complete: 'experience_completed',
  ended: 'experience_completed',
  video_replay: 'experience_replayed',
  replay: 'experience_replayed',
  experience_pause: 'experience_paused',
  video_pause: 'experience_paused',
  pause: 'experience_paused',
  experience_resume: 'experience_resumed',
  video_resume: 'experience_resumed',
  resume: 'experience_resumed',
  video_error: 'experience_error',
  error: 'experience_error',
  video_engagement: 'experience_engagement',
  like: 'experience_engagement',
  unlike: 'experience_engagement',
  share: 'experience_engagement',
  save: 'experience_engagement',
  unsave: 'experience_engagement',
  comment: 'experience_engagement',
  reaction: 'experience_engagement',
  video_skip: 'experience_skipped',
  skip: 'experience_skipped',
  skipped: 'experience_skipped',
  music_on: 'music_enabled',
  music_off: 'music_disabled',
  category_clicked: 'category_selected',
  place_clicked: 'place_selected',
  destination_clicked: 'destination_selected',
  premium_page: 'premium_page_viewed'
});

const NON_FATAL_ERROR_TYPES = new Set([
  'buffer_stall',
  'aborted',
  'warning',
  'test_warning'
]);

const MAX_BATCH_EVENTS = 200;
const MAX_NUMBER = 86400; // 24 hours, in seconds
const ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const MAX_ENGAGEMENT_VALUE_LENGTH = 16;
const ENGAGEMENT_VALUE_TOKEN = /^[a-z0-9][a-z0-9._:-]{0,15}$/;
const MAX_EMOJI_VALUE_LENGTH = 8;
const MAX_FREE_TEXT = 200;
const MAX_ERROR_MESSAGE = 300;

/**
 * Keys that must never reach the event log, whatever the caller sends.
 * Normalised to lower_snake_case before comparison.
 */
export const PRIVACY_FIELDS = Object.freeze(
  [
    'name', 'full_name', 'first_name', 'last_name', 'user_name', 'username',
    'display_name', 'email', 'e_mail', 'email_address', 'contact_email',
    'phone', 'phone_number', 'mobile', 'mobile_number', 'address',
    'street_address', 'postal_code', 'zip', 'zipcode', 'country', 'region',
    'city', 'town', 'latitude', 'longitude', 'lat', 'lng', 'lon', 'geo',
    'geolocation', 'location', 'coordinates', 'coords', 'ip', 'ip_address',
    'client_ip', 'remote_address', 'remote_addr', 'forwarded_for',
    'x_forwarded_for', 'user_agent', 'ua', 'device_serial', 'serial',
    'serial_number', 'imei', 'meid', 'idfa', 'idfv', 'advertising_id',
    'ga_id', 'udid', 'mac_address', 'hardware_id', 'device_id', 'device_name',
    'stack', 'stack_trace', 'stacktrace', 'error_stack', 'trace', 'token',
    'access_token', 'auth_token', 'password', 'ssn', 'dob', 'birthdate',
    'card_number', 'cvv', 'iban'
  ].map((key) => key)
);

const PRIVACY_KEY_SET = new Set(PRIVACY_FIELDS);
const PRIVACY_KEY_PATTERN =
  /(?:^|_)(?:email|phone|mobile|serial|latitude|longitude|lat|lng|ssn|password|passwd|token|stacktrace|stack_trace|ip|ipaddr)(?:_|$)/;

/**
 * Normalise an object key for privacy comparison.
 * @param {string} key
 * @returns {string}
 */
function privacyKey(key) {
  return key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Find private field names anywhere in a payload (depth limited).
 * @param {unknown} value
 * @param {number} [depth]
 * @param {Set<string>} [found]
 * @returns {Set<string>}
 */
export function findPrivateFields(value, depth = 0, found = new Set()) {
  if (!value || typeof value !== 'object' || depth > 4) return found;
  for (const [key, item] of Object.entries(value)) {
    const normalised = privacyKey(key);
    if (PRIVACY_KEY_SET.has(normalised) || PRIVACY_KEY_PATTERN.test(normalised)) {
      found.add(normalised);
    }
    if (item && typeof item === 'object') findPrivateFields(item, depth + 1, found);
  }
  return found;
}

/**
 * Generate a random identifier. Uses the Web Crypto API, available in both
 * modern browsers and Node 20+.
 * @param {string} [prefix]
 * @returns {string}
 */
export function randomId(prefix = '') {
  const webcrypto = globalThis.crypto;
  let value;
  if (webcrypto && typeof webcrypto.randomUUID === 'function') {
    value = webcrypto.randomUUID();
  } else {
    value = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }
  return `${prefix}${value}`;
}

/**
 * @param {unknown} value
 * @param {number} [min]
 * @param {number} [max]
 * @returns {boolean}
 */
function isFiniteWithin(value, min = 0, max = MAX_NUMBER) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

/**
 * Coerce numbers and numeric strings; anything else is invalid.
 * @param {unknown} value
 * @returns {number | undefined}
 */
function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * Remove stack frames, direct identifiers and long digit runs from free text,
 * collapse whitespace and cap the length.
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string | undefined}
 */
export function sanitizeText(value, maxLength = MAX_FREE_TEXT) {
  if (typeof value !== 'string') return undefined;
  let text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  // Remove JavaScript/Java/Python style stack frames.
  text = text.replace(/\bat\s+(?:async\s+)?[\w$.<>[\]/-]+\s*\([^)]*?:\d+:\d+\)/g, ' ');
  text = text.replace(/\s+(?:at|@)\s+[\w$.<>[\]/-]+[:(][^)\s]*\d+\)?/g, ' ');
  text = text.replace(/\bFile\s+"[^"]*",\s+line\s+\d+/g, ' ');
  // Drop a trailing single-line stack fragment such as: at foo (a.js:1:1).
  text = text.replace(/\s+\bat\b\s+\S*\d+:\d+.*$/g, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  text = text
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '[ip]')
    .replace(/\+\d[\d ().-]{6,}\d/g, '[phone]')
    .replace(/\b(?:\d[ -]?){13,19}\b/g, '[number]')
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s]*/g, '$1');
  const clipped = text.slice(0, maxLength).trim();
  return clipped || undefined;
}

/**
 * Engagement values are labels, not free text: a short lowercase token or an
 * emoji sequence. Sentences, names with spaces and long values are dropped.
 * @param {unknown} raw
 * @param {string[]} warnings
 * @returns {string | number | undefined}
 */
function normaliseEngagementValue(raw, warnings) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return String(raw).length <= MAX_ENGAGEMENT_VALUE_LENGTH ? raw : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  if (ENGAGEMENT_VALUE_TOKEN.test(value)) return value;
  const emojiOnly = [...value].length <= MAX_EMOJI_VALUE_LENGTH && !/[A-Za-z0-9]/.test(value);
  if (emojiOnly) return value;
  warnings.push('engagement.value was not a short token or emoji; removed.');
  return undefined;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {string[]} warnings
 * @param {{min?: number, max?: number, fallback?: number}} [options]
 * @returns {number | undefined}
 */
function readNumber(value, field, warnings, options = {}) {
  const { min = 0, max = MAX_NUMBER, fallback } = options;
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = toNumber(value);
  if (parsed === undefined || !isFiniteWithin(parsed, min, max)) {
    warnings.push(`${field} was not a valid number in range ${min}-${max}; ignored.`);
    return fallback;
  }
  return parsed;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {string[]} warnings
 * @param {{required?: boolean, maxLength?: number}} [options]
 * @returns {string | undefined}
 */
function readId(value, field, warnings, options = {}) {
  const { required = false, maxLength = 128 } = options;
  if (typeof value !== 'string') {
    if (required) throw new Error(`${field} is required and must be a string.`);
    return undefined;
  }
  const cleaned = value.trim();
  if (!cleaned) {
    if (required) throw new Error(`${field} is required.`);
    return undefined;
  }
  if (cleaned.length > maxLength || !ID_PATTERN.test(cleaned)) {
    if (required) throw new Error(`${field} must be an opaque identifier.`);
    warnings.push(`${field} was not an opaque identifier; removed.`);
    return undefined;
  }
  return cleaned;
}

/**
 * Map a raw event type name (including legacy aliases) to a canonical name.
 * @param {unknown} raw
 * @returns {string}
 */
export function canonicalizeEventType(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  const aliased = EVENT_ALIASES[value] ?? value;
  if (!EVENT_TYPES.includes(aliased)) {
    throw new Error(`Unsupported event_type "${value}".`);
  }
  return aliased;
}

/**
 * Best-effort platform detection from a user-agent string. No raw UA is
 * stored; only the normalised platform value leaves this function.
 * @param {unknown} userAgent
 * @returns {'android' | 'ios' | 'web' | 'unknown'}
 */
export function detectPlatformFromUserAgent(userAgent) {
  if (typeof userAgent !== 'string' || !userAgent) return 'unknown';
  if (/android/i.test(userAgent)) return 'android';
  if (/iphone|ipad|ipod/i.test(userAgent)) return 'ios';
  if (/macintosh|windows|linux|cros|mobile/i.test(userAgent)) return 'web';
  return 'unknown';
}

/**
 * @param {unknown} value
 * @param {unknown} userAgent
 * @returns {'android' | 'ios' | 'web' | 'unknown'}
 */
function normalisePlatform(value, userAgent) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (raw === 'android' || raw === 'ios' || raw === 'web') return raw;
  if (raw === 'desktop' || raw === 'windows' || raw === 'macos' || raw === 'linux' || raw === 'browser') {
    return 'web';
  }
  return detectPlatformFromUserAgent(userAgent);
}

/**
 * @param {string} experienceId
 * @param {{experiences?: Array<{id?: string, duration_seconds?: number}>, durationByExperience?: Map<string, number>}} options
 * @returns {number | undefined}
 */
function catalogDuration(experienceId, options) {
  const byId = options.durationByExperience;
  if (byId && byId.has(experienceId)) return byId.get(experienceId);
  if (Array.isArray(options.experiences)) {
    const found = options.experiences.find((item) => item && item.id === experienceId);
    if (found && isFiniteWithin(found.duration_seconds)) return found.duration_seconds;
  }
  return undefined;
}

/**
 * Normalise and validate one raw event. The returned event contains only
 * allowlisted analytics fields; sensitive/unknown data cannot leak through.
 *
 * @param {unknown} raw
 * @param {{
 *   now?: Date,
 *   experiences?: Array<{id?: string, duration_seconds?: number}>,
 *   durationByExperience?: Map<string, number>,
 *   userAgent?: string
 * }} [options]
 * @returns {{event: Record<string, any>, warnings: string[]}}
 */
export function normalizeEvent(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('An event must be a JSON object.');
  }

  const source = /** @type {Record<string, any>} */ (raw);
  const warnings = [];
  const now = options.now instanceof Date ? options.now : new Date();
  const nowMs = now.getTime();

  const privateFields = findPrivateFields(source);
  if (privateFields.size > 0) {
    warnings.push(`privacy: discarded ${[...privateFields].sort().join(', ')}.`);
  }

  const rawTypeValue = source.event_type ?? source.eventType ?? source.type;
  const rawType = typeof rawTypeValue === 'string' ? rawTypeValue.trim().toLowerCase() : '';
  const shorthandAction = ENGAGEMENT_ACTIONS.includes(rawType) ? rawType : undefined;
  const eventType = canonicalizeEventType(shorthandAction ? 'experience_engagement' : rawTypeValue);
  const isVideoEvent = VIDEO_EVENT_TYPES.includes(eventType);

  const eventId =
    readId(source.event_id ?? source.eventId ?? source.id, 'event_id', warnings, { maxLength: 128 }) ??
    randomId('evt-');
  const sessionId = readId(
    source.session_id ?? source.sessionId ?? source.anonymous_id ?? source.anon_id,
    'session_id',
    warnings,
    { required: true, maxLength: 128 }
  );
  const viewerId = readId(
    source.viewer_id ?? source.viewerId ?? source.user_id,
    'viewer_id',
    warnings,
    { maxLength: 128 }
  );

  const experienceId = readId(
    source.experience_id ?? source.experienceId ?? source.video_id ?? source.videoId,
    'experience_id',
    warnings
  );
  const viewId = readId(
    source.view_id ?? source.viewId ?? source.playback_id,
    'view_id',
    warnings
  );

  if (isVideoEvent) {
    if (!experienceId) throw new Error('experience_id is required for video events.');
    if (!viewId) throw new Error('view_id is required for video events.');
  }

  let occurredAt = now;
  if (source.occurred_at !== undefined && source.occurred_at !== null) {
    const parsed = typeof source.occurred_at === 'number'
      ? new Date(source.occurred_at)
      : new Date(String(source.occurred_at));
    if (Number.isNaN(parsed.getTime())) {
      warnings.push('occurred_at was invalid; server time was used.');
    } else if (parsed.getTime() > nowMs + 5 * 60 * 1000) {
      warnings.push('occurred_at was too far in the future; server time was used.');
    } else {
      occurredAt = parsed;
    }
  }

  const sequenceValue = source.sequence;
  const sequence = Number.isInteger(sequenceValue) && sequenceValue >= 0 ? sequenceValue : undefined;
  if (sequenceValue !== undefined && sequence === undefined) {
    warnings.push('sequence was not a non-negative integer; ignored.');
  }

  const devicePlatform = normalisePlatform(
    source.device_platform ?? source.platform,
    options.userAgent
  );

  const contextSource =
    source.context && typeof source.context === 'object' && !Array.isArray(source.context)
      ? /** @type {Record<string, any>} */ (source.context)
      : source;

  /** @type {Record<string, string>} */
  const context = {};
  for (const [alias, key] of [
    ['category_id', 'category_id'],
    ['category', 'category_id'],
    ['place_id', 'place_id'],
    ['place', 'place_id'],
    ['destination_id', 'destination_id'],
    ['destination', 'destination_id']
  ]) {
    const value = readId(contextSource[alias], key, warnings, { maxLength: 96 });
    if (value) context[key] = value;
  }

  /** @type {Record<string, any>} */
  const event = {
    event_id: eventId,
    schema_version: SCHEMA_VERSION,
    event_type: eventType,
    occurred_at: occurredAt.toISOString(),
    occurred_date: occurredAt.toISOString().slice(0, 10),
    session_id: sessionId,
    device_platform: devicePlatform
  };
  if (viewerId) event.viewer_id = viewerId;
  if (sequence !== undefined) event.sequence = sequence;
  if (Object.keys(context).length > 0) event.context = context;

  if (isVideoEvent) {
    const durationFallback = experienceId ? catalogDuration(experienceId, options) : undefined;
    const rawDuration = source.video_duration_seconds ??
      source.video_length_seconds ??
      source.duration_seconds;
    const rawWatch = source.watch_duration_seconds ??
      source.watched_seconds ??
      source.watch_time_seconds ??
      source.watch_seconds;
    const rawPosition = source.position_seconds ?? source.position ?? source.current_time_seconds;

    let videoDuration = readNumber(rawDuration, 'video_duration_seconds', warnings, {
      fallback: durationFallback
    });
    let position = readNumber(rawPosition, 'position_seconds', warnings, { fallback: 0 }) ?? 0;
    let watch = readNumber(rawWatch, 'watch_duration_seconds', warnings, { fallback: 0 }) ?? 0;

    if (videoDuration === undefined) {
      warnings.push('video_duration_seconds was not supplied and is not in the catalogue.');
      videoDuration = 0;
    }
    if (videoDuration > 0) {
      if (position > videoDuration) position = videoDuration;
      if (watch > videoDuration) watch = videoDuration;
    }

    const rawProgress = readNumber(
      source.progress_percent ?? source.completion_percent ?? source.progress,
      'progress_percent',
      warnings,
      { min: 0, max: 100 }
    );
    const derivedProgress = videoDuration ? (position / videoDuration) * 100 : 0;
    const progress = Math.min(100, Math.max(0, rawProgress ?? derivedProgress));

    event.experience_id = experienceId;
    event.view_id = viewId;
    event.video_duration_seconds = Number(videoDuration.toFixed(3));
    event.watch_duration_seconds = Number(watch.toFixed(3));
    event.position_seconds = Number(position.toFixed(3));
    event.progress_percent = Number(progress.toFixed(2));

    // Optional playback-quality facts. They are cumulative per view, so the
    // report can take the maximum without counting the same stall twice.
    const musicRaw = source.music_enabled ?? source.music_on ?? contextSource.music_enabled;
    if (typeof musicRaw === 'boolean') event.music_enabled = musicRaw;

    const startup = readNumber(
      source.time_to_first_play_ms ?? source.startup_ms ?? source.ttfp_ms,
      'time_to_first_play_ms',
      warnings,
      { min: 0, max: 600000 }
    );
    if (startup !== undefined) event.time_to_first_play_ms = Math.round(startup);

    const stalls = readNumber(source.stall_count ?? source.stalls, 'stall_count', warnings, {
      min: 0,
      max: 1000
    });
    if (stalls !== undefined) event.stall_count = Math.round(stalls);

    const buffering = readNumber(
      source.buffering_seconds ?? source.buffer_stall_seconds ?? source.stalled_seconds,
      'buffering_seconds',
      warnings,
      { min: 0, max: MAX_NUMBER }
    );
    if (buffering !== undefined) event.buffering_seconds = Number(buffering.toFixed(3));

    const replayOf = readId(source.replay_of_view_id, 'replay_of_view_id', warnings);
    if (replayOf) event.replay_of_view_id = replayOf;
  } else if (experienceId) {
    event.experience_id = experienceId;
  }

  // Reason is an enum, not free text: unknown values are recorded as `other`.
  const rawReason = source.reason;
  if (rawReason !== undefined && rawReason !== null && rawReason !== '') {
    const candidate = typeof rawReason === 'string' ? rawReason.trim().toLowerCase() : '';
    if (REASON_VALUES.includes(candidate)) {
      event.reason = candidate;
    } else {
      event.reason = 'other';
      warnings.push('reason was not an allowed value; recorded as "other".');
    }
  }

  // Error payload: only a short type/code/message, never a stack trace.
  const rawError =
    source.error && typeof source.error === 'object' && !Array.isArray(source.error)
      ? /** @type {Record<string, any>} */ (source.error)
      : {};
  const errorType = sanitizeText(rawError.type ?? source.error_type, 64);
  if (errorType || eventType === 'experience_error') {
    const type = errorType ?? 'unknown_error';
    /** @type {Record<string, any>} */
    const error = { type };
    const message = sanitizeText(rawError.message ?? source.error_message, MAX_ERROR_MESSAGE);
    if (message) error.message = message;
    const code = sanitizeText(rawError.code, 64);
    if (code) error.code = code;
    const fatalRaw = rawError.fatal ?? source.error_fatal;
    error.fatal = typeof fatalRaw === 'boolean'
      ? fatalRaw
      : !NON_FATAL_ERROR_TYPES.has(type);
    event.error = error;
    if (eventType !== 'experience_error') {
      warnings.push('error payload was present on a non-error event; it was kept but not counted as an error event.');
    }
  }

  // Engagement payload. Comment text is personal content, so only its
  // presence is recorded, never the text itself.
  const rawEngagement =
    source.engagement && typeof source.engagement === 'object' && !Array.isArray(source.engagement)
      ? /** @type {Record<string, any>} */ (source.engagement)
      : {};
  const engagementAction = shorthandAction ??
    (typeof rawEngagement.action === 'string' ? rawEngagement.action.trim().toLowerCase() : undefined);
  if (engagementAction || eventType === 'experience_engagement') {
    if (!engagementAction || !ENGAGEMENT_ACTIONS.includes(engagementAction)) {
      throw new Error('experience_engagement requires a supported engagement.action.');
    }
    /** @type {Record<string, any>} */
    const engagement = { action: engagementAction };
    const rawValue = rawEngagement.value ?? source.engagement_value;
    if (engagementAction === 'comment') {
      if (rawValue !== undefined) engagement.has_text = true;
    } else {
      const cleanValue = normaliseEngagementValue(rawValue, warnings);
      if (cleanValue !== undefined) engagement.value = cleanValue;
    }
    event.engagement = engagement;
  }

  // Navigation-specific validation: the useful context id should be present.
  if (['category_selected', 'place_selected', 'destination_selected'].includes(eventType)) {
    const expected = {
      category_selected: 'category_id',
      place_selected: 'place_id',
      destination_selected: 'destination_id'
    }[eventType];
    if (expected && !context[expected]) {
      warnings.push(`${expected} was missing for ${eventType}.`);
    }
  }

  return { event, warnings };
}

/**
 * Accept a single event, an array, or an {events: [...]} envelope. Enforces a
 * hard upper bound so a browser cannot accidentally flood the collector.
 *
 * @param {unknown} body
 * @returns {unknown[]}
 */
export function parseBatch(body) {
  let events;
  if (Array.isArray(body)) {
    events = body;
  } else if (body && typeof body === 'object' && Array.isArray(body.events)) {
    events = body.events;
  } else if (body && typeof body === 'object' && ('event_type' in body || 'type' in body)) {
    events = [body];
  } else {
    throw new Error('Expected an event object, an array of events, or {events: [...]}.');
  }
  if (events.length > MAX_BATCH_EVENTS) {
    throw new Error(`A batch may contain at most ${MAX_BATCH_EVENTS} events.`);
  }
  return events;
}

export { MAX_BATCH_EVENTS };
