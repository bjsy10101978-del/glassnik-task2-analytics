#!/usr/bin/env node
// @ts-check
/**
 * Post a scripted viewing session to a running collector, in batches, and
 * print what the collector accepted. Useful for exercising batching by hand.
 *
 * Usage: npm start  (in one shell)
 *        npm run simulate
 */
import {
  EventQueue
} from '../src/client/event-queue.js';
import { ExperienceTracker } from '../src/client/index.js';
import { randomId } from '../src/shared/event-schema.js';

const endpoint = process.env.COLLECTOR_URL ?? 'http://127.0.0.1:4173/api/events';
const experiences = await fetch(endpoint.replace(/\/api\/events$/, '/api/experiences'))
  .then((response) => response.json())
  .then((body) => body.experiences ?? [])
  .catch(() => {
    console.error(`Could not reach the collector at ${endpoint}. Start it with \`npm start\` first.`);
    process.exit(1);
  });

let clock = Date.now();
const now = () => new Date(clock);
const advance = (seconds) => { clock += seconds * 1000; };

const queue = new EventQueue({
  endpoint,
  batchSize: 5,
  flushIntervalMs: 60000,
  maxRetries: 2
});
const tracker = new ExperienceTracker({
  queue,
  sessionId: randomId('sim-session-'),
  viewerId: randomId('sim-viewer-'),
  platform: 'web',
  experiences,
  now
});

const first = experiences[0]?.id ?? 'exp-demo';
const second = experiences[1]?.id ?? first;

console.log(`Simulating a session against ${endpoint}`);
tracker.start(first, { durationSeconds: 10 });
advance(1);
tracker.update(1);
advance(1);
tracker.update(2);
tracker.pause('user');
advance(2);
tracker.resume();
tracker.update(3);
tracker.engage('like');
tracker.skip('viewer_switched_experience');
tracker.start(second, { durationSeconds: 10 });
for (let position = 1; position <= 10; position += 1) {
  advance(1);
  tracker.update(position);
}
tracker.update(10);
tracker.ended();
tracker.loop();
tracker.update(1);
tracker.categorySelected(experiences[0]?.category_id ?? 'markets');
advance(1);

// Drain every batch before exiting; the interval timer is not needed here.
let sent = 0;
let failed = false;
for (let round = 0; round < 10 && queue.size > 0; round += 1) {
  const result = await queue.flush();
  sent += result.sent;
  failed = result.failed;
  if (failed) break;
}
queue.stop();

console.log(`Sent ${sent} events in batches of ${queue.batchSize}; ${queue.size} left in queue.`);
if (failed) {
  console.error('The collector rejected a batch; events remain queued for a retry.');
  process.exitCode = 1;
}
