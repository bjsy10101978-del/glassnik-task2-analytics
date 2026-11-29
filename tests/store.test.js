// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { EventStore } from '../src/server/store.js';

/** @returns {Promise<{dir: string, filePath: string, store: EventStore}>} */
async function tempStore() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'glassnik-store-'));
  const filePath = path.join(dir, 'events.ndjson');
  return { dir, filePath, store: new EventStore({ filePath }) };
}

/** @param {string} id @param {string} [type] */
function event(id, type = 'premium_page_viewed') {
  return {
    event_id: id,
    event_type: type,
    session_id: 'session-1',
    occurred_at: '2026-11-23T10:00:00.000Z'
  };
}

test('events are appended as one JSON object per line', async () => {
  const { filePath, store } = await tempStore();
  const result = await store.addMany([event('e1'), event('e2')]);
  assert.equal(result.accepted, 2);
  assert.equal(result.rejected, 0);
  const raw = await fs.readFile(filePath, 'utf8');
  const lines = raw.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0]).event_id, 'e1');
  assert.equal(store.size, 2);
});

test('duplicate event ids are rejected on write and across reloads', async () => {
  const { filePath, store } = await tempStore();
  await store.addMany([event('dup'), event('dup')]);
  assert.equal(store.size, 1);
  const second = await store.addMany([event('dup')]);
  assert.equal(second.accepted, 0);
  assert.equal(second.duplicates, 1);

  await store.addMany([{ ...event('dup'), event_id: 'unique' }]);
  const reloaded = new EventStore({ filePath });
  const load = await reloaded.load();
  assert.equal(load.loaded, 2);
  assert.equal(load.skipped, 0);
  const after = await reloaded.addMany([event('dup')]);
  assert.equal(after.duplicates, 1);
});

test('corrupt lines and records without an event_id are skipped on load', async () => {
  const { filePath, store } = await tempStore();
  await fs.writeFile(filePath, [
    JSON.stringify(event('good')),
    '{broken json',
    JSON.stringify({ event_type: 'premium_page_viewed' }),
    '',
    JSON.stringify(event('good'))
  ].join('\n'));
  const load = await store.load();
  assert.equal(load.loaded, 1);
  assert.equal(load.skipped, 3);
  assert.equal(store.size, 1);
});

test('malformed records are counted as rejected, not duplicates', async () => {
  const { store } = await tempStore();
  const result = await store.addMany([
    event('ok'),
    /** @type {any} */ (null),
    /** @type {any} */ ({ event_id: 'no-type' }),
    /** @type {any} */ ({ event_type: 'premium_page_viewed' })
  ]);
  assert.equal(result.accepted, 1);
  assert.equal(result.duplicates, 0);
  assert.equal(result.rejected, 3);
});

test('concurrent batches are serialised without losing events', async () => {
  const { filePath, store } = await tempStore();
  await Promise.all(
    Array.from({ length: 5 }, (_unused, batch) => store.addMany([
      event(`c-${batch}-1`),
      event(`c-${batch}-2`)
    ]))
  );
  assert.equal(store.size, 10);
  const raw = await fs.readFile(filePath, 'utf8');
  assert.equal(raw.trim().split('\n').length, 10);
  const reloaded = new EventStore({ filePath });
  assert.equal((await reloaded.load()).loaded, 10);
});

test('reset truncates the file and clears memory', async () => {
  const { filePath, store } = await tempStore();
  await store.addMany([event('r1'), event('r2')]);
  await store.reset();
  assert.equal(store.size, 0);
  assert.equal(await fs.readFile(filePath, 'utf8'), '');
  assert.equal((await store.addMany([event('r1')])).accepted, 1);
});

test('a missing file loads as empty and creates its directory on write', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'glassnik-store-'));
  const filePath = path.join(dir, 'nested', 'events.ndjson');
  const store = new EventStore({ filePath });
  const load = await store.load();
  assert.equal(load.wasMissing, true);
  assert.equal(load.loaded, 0);
  await store.addMany([event('created')]);
  assert.equal((await fs.readFile(filePath, 'utf8')).trim().split('\n').length, 1);
});

test('countsByType summarises stored events', async () => {
  const { store } = await tempStore();
  await store.addMany([
    event('t1', 'experience_started'),
    event('t2', 'experience_started'),
    event('t3', 'experience_completed')
  ]);
  assert.deepEqual(store.countsByType(), {
    experience_started: 2,
    experience_completed: 1
  });
});
