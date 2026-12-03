'use strict';

// Office Tools admin server: its own process (systemd office-tools-admin), listening on
// 127.0.0.1:ADMIN_PORT (3002) only. nginx is its only client: /tools-admin-api/ (prefix
// stripped) and the auth_request for the static /admin/ files (lib/nginx.sh). It shares
// tools.db with the public API process, which never loads anything under admin/.
//
// Stack, in order (admin/lib/middleware.js):
//   requestContext → /gate + static /admin/ (each runs the gate itself) → network gate
//   (404) → CSRF header on non-GET → JSON-only bodies → session loader → routes → 404
//
// Environment: ADMIN_SESSION_SECRET (≥ 32 bytes, required), TOOLS_DB, ADMIN_PORT,
// ADMIN_STATIC_DIR (the deployed admin UI), TURNSTILE_SITE_KEY + TURNSTILE_SECRET (optional),
// TOOLS_DIR (the deployed tools/, whose parent is the web root), OT_TOOLSTATE_DIR (nginx
// marker files), CF_API_TOKEN + CF_ZONE_ID + CORS_ORIGINS (Cloudflare purge, optional),
// UPLOADS_DIR (share takedown, uploads size), PORT (the API's port, for its health probe),
// YT_SERVER_PORT (default 9000), TURN_URLS (the coturn probe; empty = not checked), YT_SECRET (the
// same value as the API process: keys the download codes and the proxy encryption), YT_DATA_DIR
// (the download cache, for its purge).

const path = require('path');
const express = require('express');

const { makeSettings } = require('./lib/settings');
const { makeSessionStore } = require('./lib/session');
const auth = require('./lib/auth');
const mw = require('./lib/middleware');
const { makeGateRoutes } = require('./routes/gate');
const { makeAuthRoutes } = require('./routes/auth');
const { makeToolsRoutes } = require('./routes/tools');
const { makeAuditRoutes } = require('./routes/audit');
const { makeReviewsRoutes } = require('./routes/reviews');
const { makeReviewsBulkRoutes } = require('./routes/reviews-bulk');
const { makeBansRoutes } = require('./routes/bans');
const { makeFeedbackRoutes } = require('./routes/feedback');
const { makeSharesRoutes } = require('./routes/shares');
const { makeDashboardRoutes } = require('./routes/dashboard');
const { makeDashboard } = require('./lib/dashboard-stats');
const { makeHealth, turnPortFrom } = require('./lib/health-probes');
const { makeSettingsRoutes } = require('./routes/settings');
const { makeYoutubeRoutes } = require('./routes/youtube');
const { ytWorkerFrom, DEFAULT_DATA_DIR: YT_DEFAULT_DATA_DIR } = require('./lib/yt-admin');
const { makeYtDownloadReader } = require('../lib/yt-download-switch');
const { makeRegistrySource, findWebRoot } = require('./lib/registry-source');
const { makeToolState, DEFAULT_STATE_DIR } = require('../lib/tool-state');
const { purgeToolUrls, originFromEnv } = require('../lib/cf-purge');
const { makeRendererHealth } = require('./lib/renderer-health');
const { makeBotGuard } = require('../lib/bot-guard');
const { makePow } = require('../lib/bot-guard/pow');
const { makeTurnstile, isConfigured: turnstileConfigured, hostnamesFromEnv } = require('../lib/bot-guard/turnstile');

const DEFAULT_PORT = 3002;
const HOST = '127.0.0.1';           // never configurable: nginx on this box is the only client
const PRUNE_EVERY_MS = 10 * 60_000;
const MIN_SECRET_BYTES = 32;

/**
 * Build the app without listening (tests call this with an in-memory DB and a fake clock).
 * `turnstile` is a provider instance or null; `botGuard` replaces the default guard.
 * `tools` wires the tool-state routes: { webRoot, stateDir, getRegistry, toolState, purge,
 * purgeConfigured } (all optional; without a registry the tool list is empty), and `yt`
 * ({ secret, dataDir }) for the YouTube page: without a 32-byte secret its code and proxy writes
 * answer 503 not_configured.
 */
function createAdminApp({ db, sessionSecret, now = Date.now, staticDir = null, turnstile = null, botGuard, sessionOptions = {}, tools = {} }) {
  if (!db) throw new Error('admin: db is required');
  const settings = makeSettings(db, { turnstileConfigured: Boolean(turnstile) });
  const sessions = makeSessionStore(db, { secret: sessionSecret, now, ...sessionOptions });
  const guard = botGuard || makeBotGuard({
    providers: { pow: makePow({ bits: () => settings.powBits(), now }), turnstile },
    surfaces: surface => settings.botProvider(surface),
    surfaceNames: ['login'],
    now,
  });

  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.set('trust proxy', false);           // the client address comes from lib/client-ip.js only
  app.set('case sensitive routing', true);
  app.set('strict routing', true);

  app.use(mw.requestContext);
  app.use(makeGateRoutes({ settings, sessions, staticDir }));
  app.use(mw.makeGateMiddleware(settings));
  app.use(mw.csrf);
  app.use(mw.jsonOnly);
  app.use(express.json({ limit: '16kb', strict: true, type: 'application/json' }));
  app.use(mw.makeSessionLoader(sessions));
  app.use(makeAuthRoutes({ db, sessions, botGuard: guard, now }));
  const toolState = tools.toolState || makeToolState({
    db, now, webRoot: tools.webRoot || null, stateDir: tools.stateDir || null,
    getRegistry: tools.getRegistry || (() => null),
  });
  // Admin modules mount here, each route behind mw.requireSession.
  app.use(makeToolsRoutes({ db, toolState, webRoot: tools.webRoot || null, purge: tools.purge, purgeConfigured: tools.purgeConfigured, health: tools.health, now }));
  app.use(makeAuditRoutes({ db }));
  app.use(makeReviewsRoutes({ db, toolState, now }));
  app.use(makeReviewsBulkRoutes({ db, now }));
  app.use(makeBansRoutes({ db, now }));
  app.use(makeSettingsRoutes({ db, settings, turnstileConfigured: Boolean(turnstile), stateDir: tools.stateDir || null, now }));
  app.use(makeFeedbackRoutes({ db, now }));
  app.use(makeSharesRoutes({ db, uploadsDir: tools.uploadsDir || null, now }));
  app.use(makeYoutubeRoutes({ db, secret: tools.yt?.secret || '', dataDir: tools.yt?.dataDir || YT_DEFAULT_DATA_DIR, now }));
  app.use(makeDashboardRoutes({
    dashboard: makeDashboard({ db, toolState, dbPath: tools.dbPath || null, uploadsDir: tools.uploadsDir || null, now }),
    health: tools.probes || makeHealth({ now, ytOff: ytOffFrom(db), ytWorker: ytWorkerFrom(db, now) }),
  }));
  app.use(mw.notFound);
  app.use(mw.errorHandler);

  return { app, settings, sessions, botGuard: guard, toolState };
}

/** For the dashboard: true while the YouTube Downloader's server downloads are switched off. */
function ytOffFrom(db) {
  const reader = makeYtDownloadReader(db);
  return () => !reader.get().enabled;
}

/** Delete expired sessions and old login failures. */
function prune(db, sessions, now = Date.now()) {
  return { sessions: sessions.prune(now), failures: auth.pruneFailures(db, { now }) };
}

function start() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const { installProcessGuards } = require('../lib/http-guards');
  const { DatabaseSync } = require('node:sqlite');
  const schema = require('../db/schema');
  installProcessGuards();

  const secret = process.env.ADMIN_SESSION_SECRET || '';
  if (Buffer.byteLength(secret, 'utf8') < MIN_SECRET_BYTES) {
    console.error('[admin] ADMIN_SESSION_SECRET is missing or shorter than 32 bytes; run deploy.sh option 5 to generate it');
    process.exit(1);
  }
  const dbPath = process.env.TOOLS_DB || '/opt/office-tools/data/tools.db';
  const db = new DatabaseSync(dbPath);
  schema.init(db);

  const uploadsDir = process.env.UPLOADS_DIR || '/opt/office-tools/data/uploads';
  const ts = { siteKey: process.env.TURNSTILE_SITE_KEY, secret: process.env.TURNSTILE_SECRET };
  const turnstile = turnstileConfigured(ts) ? makeTurnstile({ ...ts, hostnames: hostnamesFromEnv() }) : null;
  const staticDir = (process.env.ADMIN_STATIC_DIR || '').trim() || null;
  const webRoot = findWebRoot();
  const stateDir = (process.env.OT_TOOLSTATE_DIR || '').trim() || DEFAULT_STATE_DIR;
  const cf = { token: process.env.CF_API_TOKEN, zoneId: process.env.CF_ZONE_ID, origin: originFromEnv() };
  const tools = {
    webRoot, stateDir,
    getRegistry: makeRegistrySource({ webRoot }).getRegistry,
    purgeConfigured: Boolean(cf.token && cf.zoneId),
    purge: toolId => purgeToolUrls({ ...cf, toolId }),
    dbPath, uploadsDir,
    probes: makeHealth({ apiPort: Number(process.env.PORT) || 3001, ytPort: Number(process.env.YT_SERVER_PORT) || 9000, ytOff: ytOffFrom(db), ytWorker: ytWorkerFrom(db), turnPort: turnPortFrom(process.env.TURN_URLS), dataDir: path.dirname(dbPath) }),
    yt: { secret: process.env.YT_SECRET || '', dataDir: (process.env.YT_DATA_DIR || '').trim() || YT_DEFAULT_DATA_DIR },
    health: makeRendererHealth({ port: Number(process.env.PORT) || 3001, secret: process.env.OT_INTERNAL_SECRET }),
  };
  if (!webRoot) console.warn('[admin] no deployed site root found (TOOLS_DIR); the tool list is empty');
  if (Buffer.byteLength(tools.yt.secret, 'utf8') < MIN_SECRET_BYTES) console.warn('[admin] YT_SECRET is missing or short: the YouTube page cannot manage download codes or the proxy');
  const { app, sessions, toolState } = createAdminApp({ db, sessionSecret: secret, staticDir, turnstile, tools });
  // The deploy already synced the markers; doing it again here repairs a drift (a marker
  // deleted by hand) and makes the sitemap match the rows after a restore. Without a
  // registry it changes nothing (draft markers must not be taken for orphans).
  const synced = toolState.syncFiles();
  if (!synced.ok) console.warn(`[admin] tool-state files NOT synced (${synced.error}):`, synced.detail || synced.error);

  const timer = setInterval(() => {
    try { prune(db, sessions); } catch (e) { console.error('[admin] prune failed:', e?.message || e); }
  }, PRUNE_EVERY_MS);
  timer.unref();

  const port = Number(process.env.ADMIN_PORT) || DEFAULT_PORT;
  app.listen(port, HOST, () => {
    console.info(`[admin] listening on ${HOST}:${port}${staticDir ? ` (static UI: ${staticDir})` : ''}`);
  });
}

if (require.main === module) start();

module.exports = { createAdminApp, prune, DEFAULT_PORT, HOST };
