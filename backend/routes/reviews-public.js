'use strict';

// Public star ratings and comments (API server, 3001). Shared infrastructure for the tool
// gate (lib/tool-state-routes.js): they are never switched off with a tool.
//
//   GET  /api/reviews/:tool?page=N          {summary, items, page, pages, total}
//          summary = {avg, count, dist} once the tool has 5 visible ratings, else null; items =
//          visible reviews, newest first, 10 a page, each {id, nickname, stars, comment,
//          owner_reply, created}. Cache-Control: public, max-age=60.
//   POST /api/reviews/:tool                 {stars, comment?, nickname?, browserToken, …bot fields}
//          → {ok, replaced, review: {id, created, stars, comment, nickname}}. Order of checks: tool →
//          body → ban → spam rules → everything the store would refuse (limits, same text, one review
//          per address, network caps) → bot guard (surface 'reviews') → write (lib/review-store.js).
//          The refusals that need no challenge come first, so a refused post never spends one.
//   POST /api/reviews/:tool/:id/report      {browserToken?, …bot fields}  → {ok} (a repeat adds {duplicate:true})
//          Needs a bot-guard solution like a post. Three distinct networks hide the review until a
//          moderator looks at it; nothing in the answer says whether it was hidden.
//
// The tool must be a registry id that is not a draft and is live now; anything else is 404
// unknown_tool. Without a REVIEW_SECRET the write routes answer 503 (reading still works).
//
// Errors are {error, …}: 400 bad_request | bad_token | bot_check{reason} | <field>_<reason>{field}
// (lib/review-rules.js), 403 banned | review_removed | own_review, 404 unknown_tool | not_found,
// 409 duplicate_text | network_has_review, 429 rate_hour | rate_day | network_day (+ Retry-After) |
// network_tool | rate_limited (the per-address and per-network windows), 503 reviews_unavailable |
// bot_check_unavailable. No address or token is ever logged here or stored in clear: the tables
// hold keyed hashes (lib/keyed-hash.js) and sha256 of the token.

const crypto = require('crypto');
const express = require('express');
const { clientIp, rateKey } = require('../lib/client-ip');
const { makeRateLimiter } = require('../lib/rate-limit');
const { asyncRoute } = require('../lib/http-guards');
const { validateReview } = require('../lib/review-rules');

const ID_RE = /^[a-z0-9-]{1,60}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{22,64}$/;     // 128+ bits when generated with crypto.getRandomValues
const STATUS = { review_removed: 403, network_has_review: 409, rate_hour: 429, rate_day: 429, network_tool: 429, network_day: 429, duplicate_text: 409 };

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const plainObject = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const tokenOf = body => (typeof body?.browserToken === 'string' && TOKEN_RE.test(body.browserToken) ? sha256(body.browserToken) : null);

function makeReviewsPublicRoutes({ toolState, store, keyed, botGuard, writePerMin = 12, reportsPerHour = 5, reportsPerDay = 20, netPerWindow = 30 }) {
  const router = express.Router({ caseSensitive: true, strict: true });
  // Per address, on top of nginx's zone: a submission or report costs the server a guard check
  // and a transaction. The per-network window bounds how many guard checks (each one burns a
  // stamp and a proof of work in the guard's bounded replay memory) a /48 or /24 can cause.
  const writeRL = makeRateLimiter({ windowMs: 60_000, max: writePerMin, message: 'rate_limited' });
  const reportHourRL = makeRateLimiter({ windowMs: 3_600_000, max: reportsPerHour, message: 'rate_limited' });
  const reportDayRL = makeRateLimiter({ windowMs: 86_400_000, max: reportsPerDay, message: 'rate_limited' });
  const netRL = makeRateLimiter({ windowMs: 600_000, max: netPerWindow, message: 'rate_limited' });

  const reviewable = id => {
    const t = ID_RE.test(id) ? toolState.registry().get(id) : null;
    return Boolean(t && t.release !== 'draft' && toolState.isLive(id));
  };
  const fail = (res, status, error, extra) => res.status(status).set('Cache-Control', 'no-store').json({ error, ...extra });

  /** The visitor's keys, or null after the response has been sent. */
  function visitor(req, res, tool) {
    if (!keyed) { fail(res, 503, 'reviews_unavailable'); return null; }
    try {
      const ip = clientIp(req);
      return { voterKey: keyed.voterKey(tool, ip), banKey: keyed.banKey(ip), netKey: keyed.netKey(ip), addr: rateKey(ip) };
    } catch { fail(res, 400, 'bad_request'); return null; }
  }

  /** The bot guard's verdict as a response: true when the request may go on. */
  async function guarded(res, body, req) {
    const bot = await botGuard.verify('reviews', body, req);
    if (bot === 'ok') return true;
    if (bot === 'busy' || bot === 'unavailable') fail(res, 503, 'bot_check_unavailable', { reason: bot });
    else fail(res, 400, 'bot_check', { reason: bot });
    return false;
  }

  const refuse = (res, r) => {
    if (r.retryAfterSec) res.set('Retry-After', String(r.retryAfterSec));
    return fail(res, STATUS[r.error] || 400, r.error);
  };

  router.get('/api/reviews/:tool', (req, res) => {
    const tool = req.params.tool;
    if (!reviewable(tool)) return fail(res, 404, 'unknown_tool');
    res.set('Cache-Control', 'public, max-age=60');
    return res.json({ summary: store.summary(tool), ...store.list(tool, typeof req.query.page === 'string' ? Number(req.query.page) : NaN) });
  });

  router.post('/api/reviews/:tool', writeRL.middleware, asyncRoute(async (req, res) => {
    const tool = req.params.tool;
    if (!reviewable(tool)) return fail(res, 404, 'unknown_tool');
    const v = visitor(req, res, tool);
    if (!v) return undefined;
    const body = plainObject(req.body);
    if (!body) return fail(res, 400, 'bad_request');
    const tokenHash = tokenOf(body);
    if (!tokenHash) return fail(res, 400, 'bad_token');

    if (store.isBannedVisitor(v.banKey, tokenHash)) return fail(res, 403, 'banned');
    const rules = validateReview(body);
    if (!rules.ok) return fail(res, 400, rules.error, { field: rules.field });
    const args = { toolId: tool, voterKey: v.voterKey, banKey: v.banKey, netKey: v.netKey, tokenHash, value: rules.value };
    const pre = store.precheck(args);
    if (!pre.ok) return refuse(res, pre);
    if (!netRL.allow(v.netKey)) return fail(res, 429, 'rate_limited');
    if (!await guarded(res, body, req)) return undefined;

    const r = store.submit(args);
    if (!r.ok) return refuse(res, r);
    res.set('Cache-Control', 'no-store');
    return res.json({ ok: true, replaced: r.replaced, review: { id: r.id, created: r.created, ...rules.value } });
  }));

  router.post('/api/reviews/:tool/:id/report', asyncRoute(async (req, res) => {
    const tool = req.params.tool;
    if (!reviewable(tool)) return fail(res, 404, 'unknown_tool');
    const v = visitor(req, res, tool);
    if (!v) return undefined;
    const body = plainObject(req.body) || {};
    if (body.browserToken !== undefined && !tokenOf(body)) return fail(res, 400, 'bad_token');
    const tokenHash = tokenOf(body);
    if (store.isBannedVisitor(v.banKey, tokenHash)) return fail(res, 403, 'banned');
    if (!reportHourRL.allow(v.addr) || !reportDayRL.allow(v.addr)) return fail(res, 429, 'rate_limited');
    const id = /^\d{1,12}$/.test(req.params.id) ? Number(req.params.id) : NaN;
    const args = { toolId: tool, reviewId: id, reporterKey: v.voterKey, banKey: v.banKey, netKey: v.netKey, tokenHash };
    const pre = store.canReport(args);
    if (!pre.ok) return fail(res, pre.error === 'own_review' ? 403 : 404, pre.error);
    if (!netRL.allow(v.netKey)) return fail(res, 429, 'rate_limited');
    if (!await guarded(res, body, req)) return undefined;

    const r = store.report(args);
    if (!r.ok) return fail(res, r.error === 'own_review' ? 403 : 404, r.error);
    res.set('Cache-Control', 'no-store');
    return res.json(r.duplicate ? { ok: true, duplicate: true } : { ok: true });
  }));

  return router;
}

module.exports = { makeReviewsPublicRoutes };
