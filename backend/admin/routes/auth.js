'use strict';

// Admin login and session routes (behind the network gate; see server.js for the stack).
//
//   GET  /auth/challenge                 bot-guard challenge for the login form
//   POST /auth/login    {password, …bot fields}  → 200 + session cookie
//   POST /auth/logout                    → 204, row deleted, cookie cleared
//   GET  /auth/me                        → session times (send X-OT-Poll: 1 from a timer)
//   POST /auth/password {current, next}  → 200 + a NEW cookie; every other session ends
//
// Status codes the UI relies on: 400 bot_check (fetch a new challenge) · 400 weak/same ·
// 401 invalid (wrong password) · 401 session (log in again) · 403 invalid_current ·
// 429 locked (Retry-After). A wrong password and "no password set yet" answer the same;
// the second is logged for the operator, who sets one with the deploy menu.
//
// The lockout is checked first (a locked source costs the server one query and burns no
// bot-check nonce), then the bot check, then the password, so a guess costs a solved
// challenge as well as a lockout slot. "trusted" means the gate admitted the request
// through the CIDR list: it is exempt from the 50/h global lock but has its own, higher
// cap and the same per-address lock (see lib/auth.js).

const express = require('express');
const auth = require('../lib/auth');
const audit = require('../lib/audit');
const { setCookie, clearCookie } = require('../lib/session');
const { requireSession, withTx } = require('../lib/middleware');
const { asyncRoute } = require('../../lib/http-guards');

const UA_MAX = 256;

function lockedResponse(res, r) {
  res.setHeader('Retry-After', String(Math.max(1, Math.ceil(r.retryAfterMs / 1000))));
  return res.status(429).json({ error: 'locked', scope: r.scope, retryAfterMs: r.retryAfterMs });
}

function makeAuthRoutes({ db, sessions, botGuard, now = Date.now }) {
  const router = express.Router({ caseSensitive: true, strict: true });
  const meta = req => ({ ip: req.ot.ip, ua: String(req.get('user-agent') || '').slice(0, UA_MAX) });

  router.get('/auth/challenge', (req, res) => {
    res.json(botGuard.issue('login'));
  });

  router.post('/auth/login', asyncRoute(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof body.password !== 'string') return res.status(400).json({ error: 'bad_request' });

    // Locked sources are answered BEFORE the bot check. A solved challenge burns a nonce in
    // the single-use memories, which refuse new entries when full (fail closed): if a locked
    // attacker could keep posting solved challenges, the memories would fill and every login,
    // the allow-listed operator's too, would answer bot_check/busy.
    const trusted = req.ot.via === 'cidr';
    const pre = auth.lockoutState(db, req.ot.ip, { trusted, now: now() });
    if (pre.locked) return lockedResponse(res, pre);

    const bot = await botGuard.verify('login', body, req);
    if (bot !== 'ok') return res.status(400).json({ error: 'bot_check', reason: bot });

    const r = await auth.attemptLogin(db, { password: body.password, ip: req.ot.ip, trusted, now: now() });
    if (!r.ok && r.reason === 'locked') return lockedResponse(res, r);
    if (!r.ok) {
      if (r.reason === 'no_password') console.warn('[admin] login attempted, but no admin password is set (deploy.sh option 6)');
      return res.status(401).json({ error: 'invalid' });
    }

    const { id } = withTx(db, () => {
      const s = sessions.login(req.ot.cookieId, meta(req));
      audit.record(db, { action: 'auth.login', target: 'admin', after: { via: req.ot.via }, ip: req.ot.ip }, now());
      return s;
    });
    res.setHeader('Set-Cookie', setCookie(id));
    res.json({ ok: true });
  }));

  router.post('/auth/logout', (req, res) => {
    withTx(db, () => {
      const n = req.ot.cookieId ? sessions.logout(req.ot.cookieId) : 0;
      if (n) audit.record(db, { action: 'auth.logout', target: 'admin', ip: req.ot.ip }, now());
    });
    res.setHeader('Set-Cookie', clearCookie());
    res.status(204).end();
  });

  router.get('/auth/me', requireSession, (req, res) => {
    const s = req.session;
    res.json({
      ok: true,
      created: s.created,
      lastActive: s.last_active,
      remainingMs: sessions.remainingMs(s, now()),
      ip: req.ot.ip,
      via: req.ot.via,
    });
  });

  router.post('/auth/password', requireSession, asyncRoute(async (req, res) => {
    const { current, next } = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof current !== 'string' || typeof next !== 'string') return res.status(400).json({ error: 'bad_request' });
    const weak = auth.validateNewPassword(next);
    if (weak) return res.status(400).json({ error: 'weak', message: weak });
    if (next.normalize('NFC') === current.normalize('NFC')) return res.status(400).json({ error: 'same' });

    // The current password goes through the same lockout as a login: a stolen session
    // must not be a way to guess it without limit.
    const r = await auth.attemptLogin(db, {
      password: current, ip: req.ot.ip, trusted: req.ot.via === 'cidr', now: now(),
    });
    if (!r.ok && r.reason === 'locked') return lockedResponse(res, r);
    if (!r.ok) return res.status(403).json({ error: 'invalid_current' });

    // The scrypt above yielded the event loop: the session may have ended meanwhile.
    if (!sessions.load(req.ot.cookieId, { userAction: true })) return res.status(401).json({ error: 'session' });

    await auth.setPassword(db, next, { now: now() });
    const { id, ended } = withTx(db, () => {
      const s = sessions.login(req.ot.cookieId, meta(req));   // rotates this session's id
      const n = sessions.endOthers(s.id);
      audit.record(db, { action: 'auth.password', target: 'admin', after: { endedSessions: n }, ip: req.ot.ip }, now());
      return { id: s.id, ended: n };
    });
    res.setHeader('Set-Cookie', setCookie(id));
    res.json({ ok: true, endedSessions: ended });
  }));

  return router;
}

module.exports = { makeAuthRoutes };
