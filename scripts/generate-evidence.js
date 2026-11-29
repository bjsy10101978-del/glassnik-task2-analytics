#!/usr/bin/env node
// @ts-check
/**
 * Rebuild the deterministic evidence bundle.
 *
 * Runs the seed, the full test suite and the analytics verification, saves
 * their console output under test-evidence/, and writes the all-time
 * per-Experience CSV to exports/. Any failing command aborts the run with its
 * exit code, so partial evidence is never reported as success.
 */
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { EventStore } from '../src/server/store.js';
import { buildReport, reportToCsv } from '../src/shared/metrics.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const EVIDENCE_DIR = path.join(ROOT, 'test-evidence');
const EXPORT_DIR = path.join(ROOT, 'exports');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

/**
 * @param {string} label
 * @param {string[]} args
 * @returns {string}
 */
function runNpm(label, args) {
  const result = spawnSync(npm, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: process.env,
    shell: process.platform === 'win32'
  });
  if (result.error) throw result.error;
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trimEnd();
  if (result.status !== 0) {
    console.error(`\n${label} failed with exit ${result.status}:`);
    console.error(output);
    process.exit(result.status ?? 1);
  }
  return output;
}

await fs.mkdir(EVIDENCE_DIR, { recursive: true });
await fs.mkdir(EXPORT_DIR, { recursive: true });

console.log('Seeding deterministic demo data...');
runNpm('npm run seed', ['run', 'seed']);

console.log('Running the full test suite...');
const testOutput = runNpm('npm test', ['test']);

console.log('Verifying analytics invariants...');
const verifyOutput = runNpm('npm run verify:analytics', ['run', 'verify:analytics']);

const experiences = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'experiences.json'), 'utf8'));
const store = new EventStore({ filePath: path.join(DATA_DIR, 'events.ndjson') });
await store.load();
const report = buildReport(store.snapshot(), { experiences, range: 'all', now: new Date() });
const csv = reportToCsv(report);
const generatedAt = new Date().toISOString();

await fs.writeFile(
  path.join(EVIDENCE_DIR, 'npm-test-results.txt'),
  `npm test\nGenerated: ${generatedAt}\n\n${testOutput}\n`,
  'utf8'
);
await fs.writeFile(
  path.join(EVIDENCE_DIR, 'verify-analytics.txt'),
  `npm run verify:analytics\nGenerated: ${generatedAt}\n\n${verifyOutput}\n`,
  'utf8'
);
await fs.writeFile(path.join(EXPORT_DIR, 'analytics-report.csv'), `${csv}\n`, 'utf8');

console.log('\nEvidence written:');
console.log('  test-evidence/npm-test-results.txt');
console.log('  test-evidence/verify-analytics.txt');
console.log(`  exports/analytics-report.csv (${report.experiences.length} Experience rows)`);
