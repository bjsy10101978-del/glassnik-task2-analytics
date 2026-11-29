#!/usr/bin/env node
// @ts-check
/**
 * Deterministic demo seed.
 *
 * `npm run seed` rewrites data/events.ndjson with the same dataset for the
 * same --now/--seed/--sessions values, so analytics checks are repeatable.
 *
 * Usage: node scripts/seed-demo.js [--sessions 24] [--seed 20261124] [--now ISO]
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { EventStore } from '../src/server/store.js';
import { generateDemoEvents } from '../src/server/demo-data.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');

/**
 * @param {string[]} argv
 * @returns {Record<string, string>}
 */
function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) continue;
    const [key, inline] = token.slice(2).split('=');
    if (inline !== undefined) args[key] = inline;
    else if (argv[index + 1] && !argv[index + 1].startsWith('--')) {
      args[key] = argv[index + 1];
      index += 1;
    } else args[key] = 'true';
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const today = new Date().toISOString().slice(0, 10);
const now = args.now ? new Date(args.now) : new Date(`${today}T12:00:00.000Z`);
if (Number.isNaN(now.getTime())) {
  console.error(`Invalid --now value: ${args.now}`);
  process.exit(1);
}
const sessions = Number(args.sessions ?? 24);
const seed = Number(args.seed ?? 20261124);

const experiences = JSON.parse(await fs.readFile(path.join(ROOT, 'data', 'experiences.json'), 'utf8'));
const store = new EventStore({ filePath: path.join(DATA_DIR, 'events.ndjson') });
await store.reset();

const events = generateDemoEvents({ experiences, now, sessionCount: sessions, seed });
const result = await store.addMany(events);

const counts = store.countsByType();
console.log(`Seeded ${result.accepted} events (${result.duplicates} duplicates dropped) into ${store.filePath}`);
console.log(`Anchor time: ${now.toISOString()}  sessions: ${sessions}  seed: ${seed}`);
for (const [type, count] of Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))) {
  console.log(`  ${type.padEnd(24)} ${count}`);
}
