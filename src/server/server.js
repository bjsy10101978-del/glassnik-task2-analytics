// @ts-check
import http from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { EventStore } from './store.js';
import { generateDemoEvents } from './demo-data.js';
import {
  MAX_BATCH_EVENTS,
  SCHEMA_VERSION,
  normalizeEvent,
  parseBatch,
  randomId
} from '../shared/event-schema.js';
import {
  DEFAULT_ABANDON_AFTER_MS,
  buildReport,
  buildViews,
  reportToCsv
} from '../shared/metrics.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BODY_LIMIT_BYTES = 512 * 1024;
const MIME_TYPES = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.js': 'text/javascript; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml'
};

/** @param {string} value @param {string} fallback */
function envBool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return !['false', '0', 'no', 'off'].includes(String(value).toLowerCase());
}

/**
 * @param {string} dataDir
 * @returns {Promise<Array<Record<string, any>>>}
 */
async function loadExperiences(dataDir) {
  for (const candidate of [path.join(dataDir, 'experiences.json'), path.join(ROOT, 'data', 'experiences.json')]) {
    try {
      const raw = await fs.readFile(candidate, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch (error) {
      if (error && typeof error === 'object' && /** @type {any} */ (error).code === 'ENOENT') continue;
      throw error;
    }
  }
  return [];
}

/**
 * @param {http.IncomingMessage} req
 * @param {number} limit
 * @returns {Promise<string>}
 */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const error = /** @type {any} */ (new Error('Payload too large.'));
        error.statusCode = 413;
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 * @param {Record<string, string>} [headers]
 */
function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...headers
  });
  res.end(payload);
}

/** @param {http.ServerResponse} res @param {string} csv */
function sendCsv(res, csv) {
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Length': Buffer.byteLength(csv),
    'Cache-Control': 'no-store'
  });
  res.end(csv);
}

/**
 * @param {http.ServerResponse} res
 * @param {string} filePath
 * @param {string} contentType
 */
async function sendFile(res, filePath, contentType) {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) throw new Error('not a file');
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    });
    const content = await fs.readFile(filePath);
    res.end(content);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
}

const STATUS_PAGE = `<!doctype html>
<meta charset="utf-8" />
<title>Glassnik events collector</title>
<nav><a href="/">Status</a> &middot; <a href="/player">Player</a> &middot;
<a href="/dashboard">Dashboard</a> &middot; <a href="/creator">Creator</a></nav>
<h1>Glassnik events collector</h1>
<p>POST /api/events &middot; GET /api/report?range=30d&amp;format=json|csv &middot;
GET /api/creator/report?videographer_id=... &middot; GET /api/experiences &middot; GET /api/health</p>
<p><a href="/player">Open the player</a> to record a foreground session,
<a href="/dashboard">open the analytics dashboard</a>, or
<a href="/creator">open Creator Insights</a>.</p>
<p>__COUNTS__</p>`;

/**
 * Create the collector without starting to listen.
 * @param {{
 *   host?: string,
 *   port?: number,
 *   dataDir?: string,
 *   autoSeed?: boolean,
 *   allowAdmin?: boolean,
 *   corsOrigin?: string,
 *   experiences?: Array<Record<string, any>>,
 *   seed?: number,
 *   seedSessions?: number,
 *   now?: Date,
 *   quiet?: boolean,
 *   abandonAfterMs?: number,
 *   sweepIntervalMs?: number
 * }} [options]
 */
export async function createCollector(options = {}) {
  const abandonAfterMs = Number(
    options.abandonAfterMs ?? process.env.ABANDON_AFTER_MS ?? DEFAULT_ABANDON_AFTER_MS
  );
  const sweepIntervalMs = Number(
    options.sweepIntervalMs ?? process.env.SWEEP_INTERVAL_MS ?? 60_000
  );
  const config = {
    host: options.host ?? process.env.HOST ?? '127.0.0.1',
    port: Number(options.port ?? process.env.PORT ?? 4173),
    dataDir: path.resolve(options.dataDir ?? process.env.DATA_DIR ?? path.join(ROOT, 'data')),
    autoSeed: options.autoSeed ?? envBool(process.env.AUTO_SEED, true),
    allowAdmin: options.allowAdmin ?? envBool(process.env.ALLOW_ADMIN, true),
    corsOrigin: options.corsOrigin ?? process.env.CORS_ORIGIN ?? '*',
    seed: options.seed ?? 20261124,
    seedSessions: options.seedSessions ?? 24,
    quiet: options.quiet ?? false,
    abandonAfterMs: Number.isFinite(abandonAfterMs) && abandonAfterMs > 0
      ? abandonAfterMs
      : DEFAULT_ABANDON_AFTER_MS,
    sweepIntervalMs: Number.isFinite(sweepIntervalMs) && sweepIntervalMs >= 0
      ? sweepIntervalMs
      : 60_000,
    // The browser tracker is served from /src during development so a page can
    // import it without a bundler. Never needed in production.
    serveSource: options.serveSource ?? process.env.NODE_ENV !== 'production'
  };

  const experiences = options.experiences ?? await loadExperiences(config.dataDir);
  const store = new EventStore({ filePath: path.join(config.dataDir, 'events.ndjson') });
  await store.load();

  const startedAt = Date.now();

  /**
   * Normalise and persist a batch. Invalid events are rejected individually;
   * privacy fields are stripped from every event that is accepted.
   * @param {unknown} body
   * @param {{userAgent?: string, receivedAt?: Date}} [meta]
   */
  async function ingest(body, meta = {}) {
    const raws = parseBatch(body);
    const now = meta.receivedAt instanceof Date ? meta.receivedAt : new Date();
    /** @type {Array<Record<string, any>>} */
    const accepted = [];
    /** @type {string[]} */
    const rejected = [];
    /** @type {string[]} */
    const warnings = [];

    for (const raw of raws) {
      try {
        const result = normalizeEvent(raw, { now, experiences, userAgent: meta.userAgent });
        for (const warning of result.warnings) {
          if (!warnings.includes(warning)) warnings.push(warning);
        }
        accepted.push({ ...result.event, received_at: now.toISOString() });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Invalid event.';
        if (!rejected.includes(message)) rejected.push(message);
      }
    }

    const result = await store.addMany(accepted);
    return {
      received: raws.length,
      accepted: result.accepted,
      duplicates: result.duplicates,
      rejected: rejected.length + result.rejected,
      rejected_reasons: rejected.slice(0, 5),
      warnings: warnings.slice(0, 10)
    };
  }

  /** @param {{sessions?: number, seed?: number, reset?: boolean, now?: Date}} [seedOptions] */
  async function seed(seedOptions = {}) {
    const now = seedOptions.now instanceof Date ? seedOptions.now : new Date();
    if (seedOptions.reset !== false) {
      await store.reset();
    }
    const generated = generateDemoEvents({
      experiences,
      now,
      sessionCount: seedOptions.sessions ?? config.seedSessions,
      seed: seedOptions.seed ?? config.seed
    });
    const result = await store.addMany(generated);
    return { generated: generated.length, ...result };
  }

  if (config.autoSeed && store.size === 0) {
    await seed({ now: options.now ?? new Date() });
  }

  let sweepInFlight = false;
  let sweepTimer = null;
  let sweptTotal = 0;
  let lastSweptAt = null;

  /**
   * Stale views in the currently committed log.
   * @param {Date} now
   * @returns {Array<Record<string, any>>}
   */
  function staleViews(now) {
    const views = buildViews(store.snapshot(), {
      experiences,
      now,
      abandonAfterMs: config.abandonAfterMs
    });
    return views.filter((view) => view.abandoned && !view.abandoned_closed);
  }

  /**
   * Close views that have been idle past the timeout by appending one terminal
   * `experience_skipped` event with reason `inactivity`. The report keeps its
   * idle fallback for old data, but once this runs the store itself is closed.
   * @param {Date} [now]
   * @returns {Promise<{swept: number, skipped?: boolean}>}
   */
  async function sweepStaleViews(now = new Date()) {
    if (sweepInFlight) return { swept: 0, skipped: true };
    sweepInFlight = true;
    try {
      if (staleViews(now).length === 0) return { swept: 0 };
      // A completion can be queued but not yet written when that snapshot was
      // taken. Let in-flight writes land, then decide again from the committed
      // log so a finished view never receives a closure event.
      await store.flush();
      const stale = staleViews(now);
      if (stale.length === 0) return { swept: 0 };

      const events = [];
      for (const view of stale) {
        const occurredAt = new Date(Math.min(
          now.getTime(),
          view.endedAt + config.abandonAfterMs
        )).toISOString();
        const { event } = normalizeEvent({
          event_id: randomId('sweep-'),
          event_type: 'experience_skipped',
          session_id: view.session_id,
          viewer_id: view.viewer_id,
          device_platform: view.platform,
          experience_id: view.experience_id,
          view_id: view.view_id,
          occurred_at: occurredAt,
          video_duration_seconds: view.duration,
          watch_duration_seconds: view.watch,
          position_seconds: view.position,
          progress_percent: view.progress,
          reason: 'inactivity',
          context: view.context
        }, { now, experiences });
        events.push({ ...event, received_at: now.toISOString() });
      }

      const result = await store.addMany(events);
      sweptTotal += result.accepted;
      lastSweptAt = now.toISOString();
      if (!config.quiet && result.accepted > 0) {
        console.log(`[collector] closed ${result.accepted} abandoned view(s) after inactivity`);
      }
      return { swept: result.accepted };
    } finally {
      sweepInFlight = false;
    }
  }

  if (config.sweepIntervalMs > 0) {
    // Close whatever the previous process left open before serving, then keep
    // sweeping on the interval. SWEEP_INTERVAL_MS=0 disables both.
    await sweepStaleViews();
    sweepTimer = setInterval(() => {
      void sweepStaleViews().catch((error) => {
        if (!config.quiet) {
          console.error('[collector] abandoned-view sweep failed:', error instanceof Error ? error.message : error);
        }
      });
    }, config.sweepIntervalMs);
    sweepTimer.unref();
  }

  /**
   * Report filters shared by the platform and creator reports. Creator scoping
   * is added by the caller, never taken from an arbitrary query value here.
   * @param {URL} url
   */
  function reportOptions(url) {
    return {
      experiences,
      range: url.searchParams.get('range') ?? '30d',
      from: url.searchParams.get('from') ?? undefined,
      to: url.searchParams.get('to') ?? undefined,
      platform: url.searchParams.get('platform') ?? undefined,
      category: url.searchParams.get('category') ?? undefined,
      place: url.searchParams.get('place') ?? undefined,
      destination: url.searchParams.get('destination') ?? undefined,
      music: url.searchParams.get('music') ?? undefined,
      abandonAfterMs: config.abandonAfterMs,
      recentLimit: Number(url.searchParams.get('recent_limit') ?? 50),
      now: new Date()
    };
  }

  /**
   * Build a report and send it as JSON, or as CSV when `format=csv`.
   * @param {http.ServerResponse} res
   * @param {URL} url
   * @param {Record<string, any>} [extra]
   */
  function sendReport(res, url, extra = {}) {
    const report = buildReport(store.snapshot(), { ...reportOptions(url), ...extra });
    if ((url.searchParams.get('format') ?? 'json') === 'csv') {
      sendCsv(res, reportToCsv(report));
      return;
    }
    sendJson(res, 200, report);
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const started = Date.now();
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      try {
        res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-videographer-id');
        res.setHeader('Access-Control-Max-Age', '600');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');

        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        if (url.pathname === '/api/events') {
          if (req.method !== 'POST') {
            sendJson(res, 405, { error: 'Use POST for /api/events.' });
            return;
          }
          const contentType = String(req.headers['content-type'] ?? '');
          if (contentType && !contentType.includes('json') && !contentType.startsWith('text/plain')) {
            sendJson(res, 415, { error: 'Content-Type must be application/json.' });
            return;
          }
          let body;
          try {
            body = JSON.parse(await readBody(req, BODY_LIMIT_BYTES));
          } catch (error) {
            const statusCode = /** @type {any} */ (error)?.statusCode ?? 400;
            sendJson(res, statusCode, {
              error: statusCode === 413 ? 'Payload too large.' : 'Body must be valid JSON.'
            });
            return;
          }
          const result = await ingest(body, {
            userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
            receivedAt: new Date()
          });
          const status = result.accepted + result.duplicates > 0 ? 202 : 422;
          sendJson(res, status, { ok: status === 202, schema_version: SCHEMA_VERSION, ...result });
          return;
        }

        if (url.pathname === '/api/report') {
          if (req.method !== 'GET') {
            sendJson(res, 405, { error: 'Use GET for /api/report.' });
            return;
          }
          sendReport(res, url);
          return;
        }

        // Creator-scoped report. In production the identity comes from verified
        // auth middleware (JWT/session), never from a browser-supplied value.
        if (url.pathname === '/api/creator/report') {
          if (req.method !== 'GET') {
            sendJson(res, 405, { error: 'Use GET for /api/creator/report.' });
            return;
          }
          const headerValue = req.headers['x-videographer-id'];
          const headerId = Array.isArray(headerValue) ? headerValue[0] : headerValue;
          // A verified header from auth middleware wins over the query value, so
          // a browser cannot widen or change its own scope with ?videographer_id.
          const creatorId = String(headerId ?? url.searchParams.get('videographer_id') ?? '').trim();
          if (!creatorId) {
            sendJson(res, 400, {
              error: 'videographer_id is required (query parameter or x-videographer-id header).'
            });
            return;
          }
          if (creatorId.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(creatorId)) {
            sendJson(res, 400, { error: 'videographer_id must be an opaque identifier.' });
            return;
          }
          sendReport(res, url, { videographerId: creatorId });
          return;
        }

        if (url.pathname === '/api/experiences') {
          sendJson(res, 200, { experiences });
          return;
        }

        if (url.pathname === '/api/health') {
          sendJson(res, 200, {
            ok: true,
            schema_version: SCHEMA_VERSION,
            events: store.size,
            uptime_seconds: Math.round((Date.now() - startedAt) / 1000),
            admin_enabled: config.allowAdmin,
            max_batch_events: MAX_BATCH_EVENTS,
            abandon_after_seconds: Math.round(config.abandonAfterMs / 1000),
            swept_views: sweptTotal,
            last_swept_at: lastSweptAt
          });
          return;
        }

        if (url.pathname === '/api/admin/seed' ||
          url.pathname === '/api/admin/reset' ||
          url.pathname === '/api/admin/sweep') {
          if (!config.allowAdmin) {
            sendJson(res, 403, { error: 'Admin endpoints are disabled.' });
            return;
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { error: 'Use POST.' });
            return;
          }
          if (url.pathname === '/api/admin/sweep') {
            const result = await sweepStaleViews();
            sendJson(res, 200, {
              ok: true,
              swept: result.swept,
              skipped: Boolean(result.skipped),
              events: store.size,
              swept_total: sweptTotal,
              last_swept_at: lastSweptAt
            });
            return;
          }
          if (url.pathname === '/api/admin/reset') {
            await store.reset();
            sendJson(res, 200, { ok: true, events: store.size });
            return;
          }
          let body = {};
          try {
            const raw = await readBody(req, BODY_LIMIT_BYTES);
            body = raw.trim() ? JSON.parse(raw) : {};
          } catch {
            sendJson(res, 400, { error: 'Body must be valid JSON.' });
            return;
          }
          const result = await seed({
            sessions: Number(body.sessions ?? config.seedSessions),
            seed: Number(body.seed ?? config.seed),
            reset: body.reset !== false
          });
          sendJson(res, 200, {
            ok: true,
            generated: result.generated,
            accepted: result.accepted,
            duplicates: result.duplicates,
            events: store.size
          });
          return;
        }

        if (req.method === 'GET' && url.pathname.startsWith('/media/')) {
          const name = path.basename(decodeURIComponent(url.pathname));
          const filePath = path.join(ROOT, 'public', 'media', name);
          await sendFile(res, filePath, MIME_TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream');
          return;
        }

        if (config.serveSource && req.method === 'GET' && url.pathname.startsWith('/src/')) {
          const srcRoot = path.join(ROOT, 'src');
          const filePath = path.resolve(srcRoot, decodeURIComponent(url.pathname.slice('/src/'.length)));
          if (!filePath.startsWith(`${srcRoot}${path.sep}`)) {
            sendJson(res, 404, { error: 'Not found.' });
            return;
          }
          await sendFile(res, filePath,
            MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'text/plain; charset=utf-8');
          return;
        }

        // Static Experience artwork. Paths are resolved and confined to the
        // assets directory so `..` segments cannot escape it.
        if (req.method === 'GET' && url.pathname.startsWith('/assets/')) {
          const assetsRoot = path.join(ROOT, 'web', 'assets');
          let relative;
          try {
            relative = decodeURIComponent(url.pathname.slice('/assets/'.length));
          } catch {
            sendJson(res, 400, { error: 'Malformed asset path.' });
            return;
          }
          const filePath = path.resolve(assetsRoot, relative);
          if (!filePath.startsWith(`${assetsRoot}${path.sep}`)) {
            sendJson(res, 404, { error: 'Not found.' });
            return;
          }
          await sendFile(res, filePath,
            MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream');
          return;
        }

        if (req.method === 'GET' && (url.pathname === '/player' || url.pathname === '/player/')) {
          await sendFile(res, path.join(ROOT, 'web', 'player.html'), MIME_TYPES['.html']);
          return;
        }

        if (req.method === 'GET' && (url.pathname === '/dashboard' || url.pathname === '/dashboard/')) {
          await sendFile(res, path.join(ROOT, 'web', 'dashboard.html'), MIME_TYPES['.html']);
          return;
        }

        if (req.method === 'GET' && (url.pathname === '/creator' || url.pathname === '/creator/')) {
          await sendFile(res, path.join(ROOT, 'web', 'creator.html'), MIME_TYPES['.html']);
          return;
        }

        if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
          const summary = [
            `events: ${store.size}`,
            ...Object.entries(store.countsByType())
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([type, count]) => `${type}: ${count}`)
          ].join(' | ');
          const html = STATUS_PAGE.replace('__COUNTS__', summary);
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': Buffer.byteLength(html),
            'Cache-Control': 'no-store'
          });
          res.end(html);
          return;
        }

        sendJson(res, 404, { error: 'Not found.' });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unexpected error.';
        if (!config.quiet) console.error(`[collector] ${req.method} ${url.pathname} failed: ${message}`);
        if (!res.headersSent) sendJson(res, 400, { error: message });
        else res.end();
      } finally {
        if (!config.quiet) {
          console.log(`[collector] ${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - started}ms`);
        }
      }
    })();
  });

  /** @param {{port?: number, host?: string}} [listenOptions] */
  async function listen(listenOptions = {}) {
    const host = listenOptions.host ?? config.host;
    const port = listenOptions.port ?? config.port;
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve(undefined);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    return { url: `http://${host}:${actualPort}`, port: actualPort, host };
  }

  async function close() {
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve(undefined)));
    });
    await store.flush();
  }

  return { server, store, config, experiences, ingest, seed, listen, close, sweepStaleViews };
}

/**
 * CLI entry point.
 */
async function main() {
  const collector = await createCollector();
  const { url } = await collector.listen();
  console.log(`Glassnik analytics collector listening on ${url}`);
  console.log(`Store: ${collector.store.filePath} (${collector.store.size} events)`);
  console.log('Endpoints: POST /api/events, GET /api/report, GET /api/creator/report, GET /api/experiences, GET /api/health');
  console.log('Pages: /, /player, /dashboard, /creator');

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    console.log(`\nReceived ${signal}; flushing events and shutting down.`);
    try {
      await collector.close();
      process.exit(0);
    } catch (error) {
      console.error('Failed to shut down cleanly:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  };
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
}

const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error) => {
    console.error('Collector failed to start:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
