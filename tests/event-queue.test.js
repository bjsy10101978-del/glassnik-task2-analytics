// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';

import { EventQueue } from '../src/client/event-queue.js';
import { memoryStorage } from './helpers.js';

/** @param {string} id */
function event(id) {
  return {
    event_id: id,
    event_type: 'experience_progress',
    session_id: 's',
    view_id: 'v',
    experience_id: 'exp-a'
  };
}

/** @returns {{calls: Array<{url: string, init: any}>, fetchImpl: any}} */
function recordingFetch() {
  /** @type {Array<{url: string, init: any}>} */
  const calls = [];
  return {
    calls,
    fetchImpl: async (/** @type {string} */ url, /** @type {any} */ init) => {
      calls.push({ url, init });
      return { ok: true, status: 202 };
    }
  };
}

test('the global fetch is bound, because browsers reject a foreign `this`', async () => {
  const original = globalThis.fetch;
  /** @type {unknown} */
  let receiver;
  globalThis.fetch = function fakeFetch() {
    receiver = this;
    return Promise.resolve({ ok: true, status: 202 });
  };
  try {
    const queue = new EventQueue({ batchSize: 20 });
    queue.enqueue(event('evt-bound'));
    const result = await queue.flush();
    assert.equal(result.failed, false);
    assert.equal(queue.size, 0);
    assert.notEqual(receiver, queue, 'fetch must not be invoked with the queue as `this`');
    assert.equal(receiver, globalThis);
    queue.stop();
  } finally {
    globalThis.fetch = original;
  }
});

test('defaults are 20 events per batch and an 8 second flush interval', () => {
  const queue = new EventQueue({ fetchImpl: async () => ({ ok: true, status: 202 }) });
  assert.equal(queue.batchSize, 20);
  assert.equal(queue.flushIntervalMs, 8000);
  assert.equal(queue.endpoint, '/api/events');
  assert.equal(queue.maxRetries, 3);
});

test('a full batch flushes immediately, one request per batch', async () => {
  const { calls, fetchImpl } = recordingFetch();
  const queue = new EventQueue({ fetchImpl, batchSize: 20 });
  for (let index = 0; index < 20; index += 1) queue.enqueue(event(`evt-${index}`));
  const result = await queue.flush();
  assert.equal(result.failed, false);
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.events.length, 20);
  assert.equal(queue.size, 0);
  queue.stop();
});

test('flush drains more than one batch', async () => {
  const { calls, fetchImpl } = recordingFetch();
  const queue = new EventQueue({ fetchImpl, batchSize: 20 });
  for (let index = 0; index < 45; index += 1) queue.enqueue(event(`evt-${index}`));
  const result = await queue.flush();
  assert.equal(result.sent, 45);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((call) => JSON.parse(call.init.body).events.length), [20, 20, 5]);
  assert.equal(queue.size, 0);
  queue.stop();
});

test('partial batches wait for the interval instead of firing per event', async () => {
  const { calls, fetchImpl } = recordingFetch();
  const queue = new EventQueue({ fetchImpl, batchSize: 20, flushIntervalMs: 8000 });
  for (let index = 0; index < 5; index += 1) queue.enqueue(event(`evt-partial-${index}`));
  await Promise.resolve();
  assert.equal(calls.length, 0);
  assert.equal(queue.size, 5);
  await queue.flush();
  assert.equal(calls.length, 1);
  queue.stop();
});

test('events are kept and retried when the collector fails', async () => {
  /** @type {any[]} */
  const errors = [];
  let attempts = 0;
  const queue = new EventQueue({
    batchSize: 20,
    maxRetries: 2,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('offline');
      return { ok: true, status: 202 };
    },
    onError: (error) => errors.push(error)
  });
  queue.enqueue(event('evt-retry'));
  const failed = await queue.flush();
  assert.equal(failed.failed, true);
  assert.equal(queue.size, 1, 'failed events must stay queued');
  assert.equal(errors.length, 1);
  assert.ok(queue.retryTimer, 'a retry should be scheduled');

  const succeeded = await queue.flush();
  assert.equal(succeeded.failed, false);
  assert.equal(queue.size, 0);
  queue.stop();
});

test('pending events survive a reload through localStorage', async () => {
  const storage = memoryStorage();
  const { calls, fetchImpl } = recordingFetch();
  const first = new EventQueue({ storage, fetchImpl, batchSize: 20 });
  first.enqueue(event('evt-persist-1'));
  first.enqueue(event('evt-persist-2'));
  assert.equal(first.size, 2);

  const reloaded = new EventQueue({ storage, fetchImpl, batchSize: 20 });
  assert.equal(reloaded.size, 2);
  assert.deepEqual(reloaded.pending().map((item) => item.event_id), ['evt-persist-1', 'evt-persist-2']);
  await reloaded.flush();
  assert.equal(calls.length, 1);
  assert.equal(reloaded.size, 0);
  assert.deepEqual(storage.getItem('glassnik:analytics:queue:v1'), '[]');
  reloaded.stop();
});

test('corrupt persisted data is ignored instead of throwing', () => {
  const storage = memoryStorage();
  storage.setItem('glassnik:analytics:queue:v1', '{not json');
  const queue = new EventQueue({ storage, fetchImpl: async () => ({ ok: true, status: 202 }) });
  assert.equal(queue.size, 0);
  storage.setItem('glassnik:analytics:queue:v1', JSON.stringify([{ nope: true }, event('evt-valid')]));
  const reloaded = new EventQueue({ storage, fetchImpl: async () => ({ ok: true, status: 202 }) });
  assert.equal(reloaded.size, 1);
  queue.stop();
  reloaded.stop();
});

test('sendBeacon is used for unload flushes', async () => {
  const storage = memoryStorage();
  /** @type {{url?: string, blob?: any}} */
  const captured = {};
  const queue = new EventQueue({
    storage,
    batchSize: 20,
    beaconImpl: (/** @type {string} */ url, /** @type {any} */ blob) => {
      captured.url = url;
      captured.blob = blob;
      return true;
    },
    fetchImpl: async () => {
      throw new Error('fetch should not be used for a beacon flush');
    }
  });
  queue.enqueue(event('evt-beacon-1'));
  queue.enqueue(event('evt-beacon-2'));
  const result = await queue.flush({ beacon: true });
  assert.equal(result.failed, false);
  assert.equal(captured.url, '/api/events');
  const body = JSON.parse(await captured.blob.text());
  assert.equal(body.events.length, 2);
  assert.equal(queue.size, 0);
  assert.deepEqual(storage.getItem('glassnik:analytics:queue:v1'), '[]');
  queue.stop();
});

test('a refused beacon keeps events queued', async () => {
  const queue = new EventQueue({
    batchSize: 20,
    beaconImpl: () => false,
    fetchImpl: async () => ({ ok: true, status: 202 })
  });
  queue.enqueue(event('evt-beacon-refused'));
  const result = await queue.flush({ beacon: true });
  assert.equal(result.failed, true);
  assert.equal(queue.size, 1);
  queue.stop();
});

test('malformed and duplicate events are not queued', async () => {
  const queue = new EventQueue({ fetchImpl: async () => ({ ok: true, status: 202 }) });
  assert.equal(queue.enqueue(/** @type {any} */ (null)), false);
  assert.equal(queue.enqueue(/** @type {any} */ ({ event_type: 'x' })), false);
  assert.equal(queue.enqueue(event('evt-dup')), true);
  assert.equal(queue.enqueue(event('evt-dup')), false);
  assert.equal(queue.size, 1);
  queue.stop();
});

test('the stored queue is capped and reports drops', () => {
  const queue = new EventQueue({
    maxStored: 10,
    fetchImpl: async () => ({ ok: true, status: 202 })
  });
  for (let index = 0; index < 15; index += 1) queue.enqueue(event(`evt-cap-${index}`));
  assert.equal(queue.size, 10);
  assert.equal(queue.dropped, 5);
  assert.equal(queue.pending()[0].event_id, 'evt-cap-5');
  queue.stop();
});
