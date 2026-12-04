'use strict';

// Access to the static admin UI.
//
//   ALL /gate      nginx auth_request for location /admin/ (an internal nginx location;
//                  the public /tools-admin-api/gate answers 404). The page nginx is about
//                  to serve arrives in X-OT-Original-URI ($request_uri). Answers:
//                    204  serve it
//                    401  network allowed, no session → nginx redirects to the login page
//                    403  network denied              → nginx answers a plain 404
//                  auth_request treats any other status as an error, which is why a
//                  denial is 403 here and the 404 is made by nginx.
//   GET /admin/*   the same decision, then the file itself, for a server whose nginx lacks
//                  the auth_request module (lib/nginx.sh then proxies /admin/ here).
//
// The login page and its assets need only the network check; every other admin file
// also needs a live session. The path is matched EXACTLY against LOGIN_ASSETS after
// dropping the query: an encoded, doubled or dotted variant of a login path is not on
// the list, so it falls back to needing a session (fail closed).
//
// Neither check counts as operator activity (userAction: false): a page load is followed
// by the page's own API call, which does.

const express = require('express');
const { gateFor, notFound, SAFE_METHODS } = require('../lib/middleware');

const LOGIN_ASSETS = new Set([
  '/admin/login.html',
  '/admin/admin.css',
  '/admin/js/login.js',
  '/admin/js/theme.js',
  '/admin/js/api.js',
  '/admin/js/pow-worker.js',
  '/admin/favicon.svg',
]);
const LOGIN_PAGE = '/admin/login.html';
const MAX_URI = 2048;

/** The path part of a raw request URI, or null when it is unusable. */
function pathOf(raw) {
  if (typeof raw !== 'string' || raw === '' || raw.length > MAX_URI) return null;
  const q = raw.indexOf('?');
  return q < 0 ? raw : raw.slice(0, q);
}

function makeGateRoutes({ settings, sessions, staticDir = null }) {
  const router = express.Router({ caseSensitive: true, strict: true });

  /** 'ok' | 'login' (needs a session) | 'deny' (network gate) */
  function access(req, path) {
    const e = gateFor(settings, req);
    if (!e.allow) return 'deny';
    if (path !== null && LOGIN_ASSETS.has(path)) return 'ok';
    const s = req.ot.cookieId ? sessions.load(req.ot.cookieId, { userAction: false }) : null;
    return s ? 'ok' : 'login';
  }

  router.all('/gate', (req, res) => {
    const raw = req.get('x-ot-original-uri');
    if (raw === undefined) return notFound(req, res);
    const d = access(req, pathOf(raw));
    res.status(d === 'ok' ? 204 : d === 'login' ? 401 : 403).end();
  });

  if (staticDir) {
    const serve = express.static(staticDir, {
      dotfiles: 'deny', index: 'index.html', redirect: false, fallthrough: false,
      etag: false, lastModified: false, cacheControl: false,   // keep the no-store set for every response
    });
    router.use('/admin', (req, res, next) => {
      if (!SAFE_METHODS.has(req.method)) return notFound(req, res);
      const d = access(req, pathOf(req.originalUrl));
      if (d === 'deny') return notFound(req, res);
      if (d === 'login') return res.redirect(302, LOGIN_PAGE);
      // /admin without the slash: only a visitor the gate admits learns that it exists.
      if (pathOf(req.originalUrl) === '/admin') return res.redirect(301, '/admin/');
      next();
    }, serve, (err, req, res, next) => {
      // serve-static's 403 (a dotfile) and 404 both read as "not here".
      if (Number(err?.status) < 500) return notFound(req, res);
      next(err);
    });
  }

  return router;
}

module.exports = { makeGateRoutes, LOGIN_ASSETS, LOGIN_PAGE, pathOf };
