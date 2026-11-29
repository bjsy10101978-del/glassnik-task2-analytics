#!/usr/bin/env node
// @ts-check
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { EventStore } from '../src/server/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const store = new EventStore({ filePath: path.join(DATA_DIR, 'events.ndjson') });

await store.reset();
console.log(`Cleared ${store.filePath}`);
