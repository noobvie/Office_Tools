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
// ADMIN_STATIC_DIR (the deployed admin UI), TURNSTILE_SITE_KEY + TURNSTILE_SECRET (optional).

const path = require('path');
const express = require('express');

const { makeSettings } = require('./lib/settings');
const { makeSessionStore } = require('./lib/session');
const auth = require('./lib/auth');
const mw = require('./lib/middleware');
const { makeGateRoutes } = require('./routes/gate');
const { makeAuthRoutes } = require('./routes/auth');
const { makeBotGuard } = require('../lib/bot-guard');
const { makePow } = require('../lib/bot-guard/pow');
const { makeTurnstile, isConfigured: turnstileConfigured } = require('../lib/bot-guard/turnstile');

const DEFAULT_PORT = 3002;
const HOST = '127.0.0.1';           // never configurable: nginx on this box is the only client
const PRUNE_EVERY_MS = 10 * 60_000;
const MIN_SECRET_BYTES = 32;

/**
 * Build the app without listening (tests call this with an in-memory DB and a fake clock).
 * `turnstile` is a provider instance or null; `botGuard` replaces the default guard.
 */
function createAdminApp({ db, sessionSecret, now = Date.now, staticDir = null, turnstile = null, botGuard, sessionOptions = {} }) {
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
  // Admin modules mount here, each behind mw.requireSession.
  app.use(mw.notFound);
  app.use(mw.errorHandler);

  return { app, settings, sessions, botGuard: guard };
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

  const ts = { siteKey: process.env.TURNSTILE_SITE_KEY, secret: process.env.TURNSTILE_SECRET };
  const turnstile = turnstileConfigured(ts) ? makeTurnstile(ts) : null;
  const staticDir = (process.env.ADMIN_STATIC_DIR || '').trim() || null;
  const { app, sessions } = createAdminApp({ db, sessionSecret: secret, staticDir, turnstile });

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
