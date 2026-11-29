// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EVENT_TYPES,
  MAX_BATCH_EVENTS,
  PLATFORMS,
  REASON_VALUES,
  canonicalizeEventType,
  detectPlatformFromUserAgent,
  findPrivateFields,
  normalizeEvent,
  parseBatch,
  sanitizeText
} from '../src/shared/event-schema.js';
import { EXPERIENCES, NOW, makeEvent } from './helpers.js';

test('every canonical event type is accepted and normalised', () => {
  assert.deepEqual(
    [...EVENT_TYPES].sort(),
    [
      'category_selected',
      'destination_selected',
      'experience_completed',
      'experience_engagement',
      'experience_error',
      'experience_paused',
      'experience_progress',
      'experience_replayed',
      'experience_resumed',
      'experience_skipped',
      'experience_started',
      'music_disabled',
      'music_enabled',
      'place_selected',
      'playlist_started',
      'premium_page_viewed'
    ].sort()
  );

  for (const eventType of EVENT_TYPES) {
    const extra = eventType === 'experience_error'
      ? { error: { type: 'network_error', message: 'boom', fatal: true } }
      : eventType === 'experience_engagement'
        ? { engagement: { action: 'like' } }
        : {};
    const event = makeEvent({ event_type: eventType, ...extra });
    assert.equal(event.event_type, eventType);
    assert.equal(event.schema_version, 1);
    assert.match(event.event_id, /^[A-Za-z0-9._:-]+$/);
    assert.equal(typeof event.occurred_at, 'string');
    assert.equal(typeof event.occurred_date, 'string');
    assert.equal(event.occurred_date, event.occurred_at.slice(0, 10));
    assert.equal(event.session_id, 'session-1');
    assert.ok(PLATFORMS.includes(event.device_platform));
  }
});

test('video events carry every required analytics field', () => {
  const event = makeEvent({
    event_type: 'experience_progress',
    watch_duration_seconds: 42.5,
    position_seconds: 40,
    progress_percent: 40
  });
  assert.equal(event.experience_id, 'exp-a');
  assert.equal(event.view_id, 'view-1');
  assert.equal(event.video_duration_seconds, 100);
  assert.equal(event.watch_duration_seconds, 42.5);
  assert.equal(event.position_seconds, 40);
  assert.equal(event.progress_percent, 40);
  assert.equal(event.device_platform, 'web');
});

test('navigation events are not forced to carry playback fields', () => {
  const event = makeEvent({
    event_type: 'category_selected',
    experience_id: undefined,
    view_id: undefined,
    context: { category_id: 'markets' }
  });
  assert.equal(event.event_type, 'category_selected');
  assert.equal(event.context.category_id, 'markets');
  assert.equal(event.watch_duration_seconds, undefined);
  assert.equal(event.view_id, undefined);
});

test('progress is derived from position when the client omits it', () => {
  const event = makeEvent({ event_type: 'experience_progress', position_seconds: 25 });
  assert.equal(event.progress_percent, 25);
});

test('numeric strings are coerced and values are clamped to the video length', () => {
  const event = makeEvent({
    event_type: 'experience_progress',
    watch_duration_seconds: '500',
    position_seconds: '900',
    progress_percent: '150'
  });
  assert.equal(event.watch_duration_seconds, 100);
  assert.equal(event.position_seconds, 100);
  // 150 is rejected as out of range, so progress falls back to the position.
  assert.equal(event.progress_percent, 100);
});

test('unknown event types are rejected', () => {
  assert.throws(() => canonicalizeEventType('video_played'), /Unsupported event_type/);
  assert.throws(() => makeEvent({ event_type: 'totally_made_up' }), /Unsupported event_type/);
});

test('video events require experience_id and view_id, all events require a session', () => {
  assert.throws(() => makeEvent({ experience_id: undefined }), /experience_id is required/);
  assert.throws(() => makeEvent({ view_id: undefined }), /view_id is required/);
  assert.throws(() => makeEvent({ session_id: undefined }), /session_id is required/);
});

test('engagement supports like, share, save, comment, reaction, unlike and unsave', () => {
  for (const action of ['like', 'share', 'save', 'comment', 'reaction', 'unlike', 'unsave']) {
    const event = makeEvent({ event_type: 'experience_engagement', engagement: { action } });
    assert.equal(event.engagement.action, action);
  }
  // Shorthand aliases map onto the same canonical event.
  const shorthand = makeEvent({ event_type: 'like' });
  assert.equal(shorthand.event_type, 'experience_engagement');
  assert.equal(shorthand.engagement.action, 'like');
  assert.throws(
    () => makeEvent({ event_type: 'experience_engagement', engagement: { action: 'clap' } }),
    /supported engagement.action/
  );
});

test('comment text is never stored, only that a comment happened', () => {
  const event = makeEvent({
    event_type: 'experience_engagement',
    engagement: { action: 'comment', value: 'Ada Lovelace, ada@example.com, great shot' }
  });
  assert.equal(event.engagement.value, undefined);
  assert.equal(event.engagement.has_text, true);
  assert.equal(JSON.stringify(event).includes('ada@example.com'), false);
  assert.equal(JSON.stringify(event).includes('Lovelace'), false);
});

test('direct identifiers, device serials, IPs and geo fields are stripped', () => {
  const raw = {
    event_type: 'experience_started',
    session_id: 'session-privacy',
    experience_id: 'exp-a',
    view_id: 'view-privacy',
    full_name: 'Ada Lovelace',
    email: 'ada@example.com',
    phone: '+1 415 555 0100',
    ip_address: '203.0.113.9',
    latitude: 37.7749,
    longitude: -122.4194,
    device_serial: 'SN-12345',
    user_agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)',
    stack_trace: 'Error: boom\n  at foo (/app/index.js:1:2)'
  };
  const { event, warnings } = normalizeEvent(raw, { now: NOW });
  const serialized = JSON.stringify(event);
  assert.equal(serialized.includes('Lovelace'), false);
  assert.equal(serialized.includes('ada@example.com'), false);
  assert.equal(serialized.includes('203.0.113.9'), false);
  assert.equal(serialized.includes('37.7749'), false);
  assert.equal(serialized.includes('SN-12345'), false);
  assert.equal(serialized.includes('Mozilla'), false);
  assert.equal(serialized.includes('index.js'), false);
  for (const key of ['full_name', 'email', 'phone', 'ip_address', 'latitude', 'longitude', 'device_serial', 'user_agent', 'stack_trace']) {
    assert.equal(Object.hasOwn(event, key), false, `${key} leaked into the event`);
  }
  assert.ok(warnings.some((warning) => warning.startsWith('privacy:')), 'privacy stripping should be reported');
});

test('privacy keys are detected in nested payloads too', () => {
  const found = findPrivateFields({
    context: { destination_id: 'japan' },
    error: { message: 'x', stack: 'at foo (a.js:1:1)' },
    device: { device_serial: 'ABC', model: 'Pixel' }
  });
  assert.ok(found.has('stack'));
  assert.ok(found.has('device_serial'));
  assert.equal(found.has('destination_id'), false);
});

test('error payloads are sanitised: no stack frames, no emails, no URLs with tokens', () => {
  const event = makeEvent({
    event_type: 'experience_error',
    error: {
      type: 'decode_error',
      message: 'TypeError: boom at handler (https://cdn.example.com/app.js:12:34)',
      stack: 'Error: boom\n at handler (/app/app.js:1:2)',
      fatal: true
    }
  });
  assert.equal(event.error.type, 'decode_error');
  assert.equal(event.error.fatal, true);
  assert.equal(event.error.message.includes('app.js'), false);
  assert.equal(event.error.message.includes('12:34'), false);
  assert.equal(Object.hasOwn(event.error, 'stack'), false);
});

test('free text is scrubbed of emails, phones and IP addresses', () => {
  assert.equal(sanitizeText('contact ada@example.com'), 'contact [email]');
  assert.equal(sanitizeText('call +1 415 555 0100 now'), 'call [phone] now');
  assert.equal(sanitizeText('from 203.0.113.9'), 'from [ip]');
  const event = makeEvent({
    event_type: 'experience_paused',
    reason: 'viewer ada@example.com paused'
  });
  assert.equal(event.reason.includes('ada@example.com'), false);
});

test('platform values normalise to android, ios or web', () => {
  assert.equal(makeEvent({ device_platform: 'Android' }).device_platform, 'android');
  assert.equal(makeEvent({ device_platform: 'iOS' }).device_platform, 'ios');
  assert.equal(makeEvent({ device_platform: 'web' }).device_platform, 'web');
  assert.equal(makeEvent({ device_platform: 'desktop' }).device_platform, 'web');
  assert.equal(detectPlatformFromUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)'), 'ios');
  assert.equal(detectPlatformFromUserAgent('Mozilla/5.0 (Linux; Android 14)'), 'android');
  assert.equal(detectPlatformFromUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'), 'web');
  const fromUa = normalizeEvent({
    event_type: 'premium_page_viewed',
    session_id: 'session-ua'
  }, { now: NOW, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)' });
  assert.equal(fromUa.event.device_platform, 'android');
  assert.equal(JSON.stringify(fromUa.event).includes('Pixel'), false);
});

test('legacy aliases map to canonical events', () => {
  assert.equal(canonicalizeEventType('play'), 'experience_started');
  assert.equal(canonicalizeEventType('heartbeat'), 'experience_progress');
  assert.equal(canonicalizeEventType('video_complete'), 'experience_completed');
  assert.equal(canonicalizeEventType('replay'), 'experience_replayed');
  assert.equal(canonicalizeEventType('skip'), 'experience_skipped');
  assert.equal(canonicalizeEventType('music_on'), 'music_enabled');
});

test('occurred_at is validated and future timestamps fall back to server time', () => {
  const invalid = normalizeEvent({ event_type: 'premium_page_viewed', session_id: 's', occurred_at: 'not-a-date' }, { now: NOW });
  assert.equal(invalid.event.occurred_at, NOW.toISOString());
  assert.ok(invalid.warnings.some((warning) => warning.includes('occurred_at')));

  const future = new Date(NOW.getTime() + 60 * 60 * 1000).toISOString();
  const fallback = normalizeEvent({ event_type: 'premium_page_viewed', session_id: 's', occurred_at: future }, { now: NOW });
  assert.equal(fallback.event.occurred_at, NOW.toISOString());

  const past = '2026-11-01T09:00:00.000Z';
  const kept = normalizeEvent({ event_type: 'premium_page_viewed', session_id: 's', occurred_at: past }, { now: NOW });
  assert.equal(kept.event.occurred_at, past);
});

test('identifiers must be opaque, so an email cannot become a viewer id', () => {
  const { event, warnings } = normalizeEvent({
    event_type: 'premium_page_viewed',
    session_id: 'session-ok',
    viewer_id: 'ada@example.com'
  }, { now: NOW });
  assert.equal(event.viewer_id, undefined);
  assert.equal(JSON.stringify(event).includes('ada@example.com'), false);
  assert.ok(warnings.some((warning) => warning.includes('viewer_id')));
});

test('batches accept a single event, an array or an envelope, and respect the cap', () => {
  const single = { event_type: 'premium_page_viewed', session_id: 's' };
  assert.equal(parseBatch(single).length, 1);
  assert.equal(parseBatch([single]).length, 1);
  assert.equal(parseBatch({ events: [single, single] }).length, 2);
  assert.throws(() => parseBatch({ nope: true }), /Expected an event/);
  const tooMany = Array.from({ length: MAX_BATCH_EVENTS + 1 }, () => single);
  assert.throws(() => parseBatch(tooMany), /at most/);
  assert.equal(MAX_BATCH_EVENTS, 200);
});

test('reason is restricted to the documented allowlist', () => {
  for (const reason of REASON_VALUES) {
    assert.equal(makeEvent({ event_type: 'experience_paused', reason }).reason, reason);
  }
  const { event, warnings } = normalizeEvent({
    event_type: 'experience_paused',
    session_id: 'session-reason',
    experience_id: 'exp-a',
    view_id: 'view-reason',
    reason: 'Ada Lovelace paused to read ada@example.com'
  }, { now: NOW, experiences: EXPERIENCES });
  assert.equal(event.reason, 'other');
  assert.equal(JSON.stringify(event).includes('Lovelace'), false);
  assert.equal(JSON.stringify(event).includes('ada@example.com'), false);
  assert.ok(warnings.some((warning) => warning.includes('reason')));
  // Case is normalised before the allowlist check.
  assert.equal(makeEvent({ event_type: 'experience_paused', reason: 'ENDED' }).reason, 'ended');
});

test('engagement values are limited to short tokens or emoji', () => {
  const token = makeEvent({
    event_type: 'experience_engagement',
    engagement: { action: 'share', value: 'whatsapp' }
  });
  assert.equal(token.engagement.value, 'whatsapp');
  const emoji = makeEvent({
    event_type: 'experience_engagement',
    engagement: { action: 'reaction', value: '🔥' }
  });
  assert.equal(emoji.engagement.value, '🔥');

  for (const value of ['Ada Lovelace', 'John Smith', 'great shot by ada', 'x'.repeat(20), 'ada@example.com', 'Great POV']) {
    const event = makeEvent({
      event_type: 'experience_engagement',
      engagement: { action: 'share', value }
    });
    assert.equal(event.engagement.value, undefined, `${value} was persisted`);
    assert.equal(JSON.stringify(event).includes(value), false, `${value} leaked`);
  }
});
