'use strict';

// The admin server's request pipeline, in the order server.js mounts it:
//
//   requestContext   req.ot = { ip, country, via, cookieId }; every response no-store
//   gateMiddleware   network gate; a denied visitor gets the same 404 as an unknown path
//   csrf             a state-changing request needs X-OT-Admin: 1 and a same-origin source
//   jsonOnly         a request body must be application/json
//   sessionLoader    req.session (null when absent or expired)
//   requireSession   401 for routes behind the login
//
// Trust: both proxy headers are believed only from the loopback nginx. X-Real-IP goes
// through lib/client-ip.js; X-OT-Country is nginx's $office_tools_country, which is empty
// unless the TCP peer was a Cloudflare edge, so a forged CF-IPCountry never gets here.

const { clientIp, isLoopback } = require('../../lib/client-ip');
const gate = require('./gate');
const { readCookie } = require('./session');

const SAFE_METHODS = new Set(['GET', 'HEAD']);

function notFound(req, res) {
  res.status(404).json({ error: 'not_found' });
}

function countryOf(req) {
  if (!isLoopback(req.socket?.remoteAddress || '')) return '';
  const h = req.headers['x-ot-country'];
  return typeof h === 'string' ? h.trim() : '';
}

function requestContext(req, res, next) {
  req.ot = { ip: clientIp(req), country: countryOf(req), via: null, cookieId: readCookie(req.headers.cookie) };
  res.setHeader('Cache-Control', 'no-store');
  next();
}

/** → { allow, via } for this request against the stored lists. */
function gateFor(settings, req) {
  return gate.explain(req.ot.ip, req.ot.country, settings.gateLists());
}

function makeGateMiddleware(settings) {
  return function gateMiddleware(req, res, next) {
    const e = gateFor(settings, req);
    if (!e.allow) return notFound(req, res);
    req.ot.via = e.via;
    next();
  };
}

/** Only the admin UI's own requests count as the operator doing something and extend the
 *  idle timeout: a state-changing request (csrf() below already demands X-OT-Admin: 1 on
 *  it), or a GET carrying X-OT-Admin: 1 that is not a timer poll (X-OT-Poll: 1). A plain
 *  GET never does: SameSite=Strict still sends the cookie with an <img> or a link on any
 *  same-site page (every *.grin.money host, every tool page), and such a page cannot add
 *  a custom header without a CORS preflight this server never answers. */
function isUserAction(req) {
  if (!SAFE_METHODS.has(req.method)) return true;
  return req.get('x-ot-admin') === '1' && req.get('x-ot-poll') !== '1';
}

// CSRF, belt and braces. SameSite=Strict already keeps the cookie off cross-site requests;
// the custom header cannot be sent cross-origin without a CORS preflight this server never
// answers; Origin and Sec-Fetch-Site, when the browser sends them, must say same-origin.
function csrf(req, res, next) {
  if (SAFE_METHODS.has(req.method)) return next();
  if (req.get('x-ot-admin') !== '1') return res.status(403).json({ error: 'csrf' });
  const site = req.get('sec-fetch-site');
  if (site !== undefined && site !== 'same-origin') return res.status(403).json({ error: 'csrf' });
  const origin = req.get('origin');
  if (origin !== undefined) {
    let host = null;
    try { host = new URL(origin).host; } catch { /* "null" or garbage */ }
    if (!host || host !== req.get('host')) return res.status(403).json({ error: 'csrf' });
  }
  next();
}

function hasBody(req) {
  const len = req.headers['content-length'];
  return (len !== undefined && len !== '0') || req.headers['transfer-encoding'] !== undefined;
}

function jsonOnly(req, res, next) {
  if (hasBody(req) && !req.is('application/json')) return res.status(415).json({ error: 'json_only' });
  next();
}

function makeSessionLoader(sessions) {
  return function sessionLoader(req, res, next) {
    req.session = req.ot.cookieId ? sessions.load(req.ot.cookieId, { userAction: isUserAction(req) }) : null;
    next();
  };
}

function requireSession(req, res, next) {
  if (!req.session) return res.status(401).json({ error: 'session' });
  next();
}

/** Run fn inside one write transaction (a write and its audit row land together). */
function withTx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  }
}

// Last middleware. Body-parser errors carry a 4xx status (bad JSON, too large); nothing
// internal goes into a response.
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  const status = Number(err?.status || err?.statusCode) || 500;
  if (res.headersSent) { try { res.end(); } catch { /* gone */ } return; }
  if (status === 404) return notFound(req, res);
  if (status >= 400 && status < 500) return res.status(status).json({ error: 'bad_request' });
  console.error(`[admin] ${req.method} ${req.path}:`, err?.stack || err?.message || err);
  res.status(500).json({ error: 'internal' });
}

module.exports = {
  notFound, requestContext, gateFor, makeGateMiddleware, isUserAction, csrf, jsonOnly,
  makeSessionLoader, requireSession, withTx, errorHandler, countryOf, SAFE_METHODS,
};
