'use strict';

// Admin routes for banned review authors (behind the session; see server.js).
//
//   GET    /bans                list, newest first: { bans: [{key, author, reason, until, created,
//                               active, reviews, visible}], now }. `key` is the stored keyed hash
//                               (the operator's own table, never an address); `until` null = no
//                               expiry; an expired ban stays listed (active:false) until removed.
//   POST   /bans                {reviewIds?: [1..100], reportersOf?: [1..100], days: 1..3650 | null, reason, hideAll}
//                               ban the AUTHORS of the reviews in reviewIds (one ban per distinct author, found
//                               from the ban key stored on the review; hideAll also hides every visible review
//                               they have) and/or the REPORTERS of the reviews in reportersOf (the ban key stored
//                               on each report). Re-banning replaces the reason and the end.
//                               → { ok, banned: [{author, until, hidden}], skipped: [{id, error}] }
//   DELETE /bans/:key           unban (the key is 64 hex characters).
//
// A ban stops posting AND reporting from that address (routes/reviews-public.js), on every tool,
// and the address cannot be recovered from the key. Banning is never a side effect of hiding or
// deleting a review. Each change writes 'ban.add' or 'ban.remove' in the same transaction.

const express = require('express');
const audit = require('../lib/audit');
const { requireSession, withTx } = require('../lib/middleware');
const { makeModeration, parseIds } = require('../lib/review-moderation');

const KEY_RE = /^[0-9a-f]{64}$/;
const bad = (res, detail, error = 'bad_request') => res.status(400).json({ error, detail });
const DETAIL = {
  bad_days: 'Days must be a whole number from 1 to 3650, or empty for no expiry.',
  reason_too_long: 'The reason is at most 200 characters.',
};

function makeBansRoutes({ db, now = Date.now }) {
  const router = express.Router({ caseSensitive: true, strict: true });
  const mod = makeModeration(db, { now });

  router.get('/bans', requireSession, (req, res) => {
    res.json({ bans: mod.bans(), now: now() });
  });

  router.post('/bans', requireSession, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const ids = body.reviewIds === undefined ? [] : parseIds(body.reviewIds);
    const reporterOf = body.reportersOf === undefined ? [] : parseIds(body.reportersOf);
    if (!ids || !reporterOf || ids.length + reporterOf.length === 0) return bad(res, 'reviewIds and reportersOf must be lists of 1 to 100 review ids, at least one of them given');
    const days = body.days === null || body.days === undefined || body.days === '' ? null : body.days;
    const opts = { days, reason: body.reason, hideAll: body.hideAll === true };

    let out;
    try { out = withTx(db, () => {
      const banned = [];
      const skipped = [];
      const seen = new Set();
      for (const id of ids) {
        const r = mod.ban(id, opts);
        if (!r.ok) {
          // A malformed request (days, reason) rolls the whole batch back.
          if (r.error !== 'not_found') throw Object.assign(new Error(r.error), { badRequest: r.error });
          skipped.push({ id, error: r.error });
          continue;
        }
        if (seen.has(r.author)) continue;                          // several reviews, one author
        seen.add(r.author);
        audit.record(db, { action: 'ban.add', target: `author:${r.author}`, before: r.before, after: { ...r.after, review: id }, ip: req.ot.ip }, now());
        banned.push({ author: r.author, until: r.after.until, hidden: r.after.hidden });
      }
      for (const id of reporterOf) {
        const r = mod.banReporters(id, opts);
        if (!r.ok) {
          if (r.error !== 'not_found' && r.error !== 'no_reporters') throw Object.assign(new Error(r.error), { badRequest: r.error });
          skipped.push({ id, error: r.error });
          continue;
        }
        for (const b of r.bans) {
          if (seen.has(b.author)) continue;
          seen.add(b.author);
          audit.record(db, { action: 'ban.add', target: `author:${b.author}`, before: b.before, after: { ...b.after, reporterOf: id }, ip: req.ot.ip }, now());
          banned.push({ author: b.author, until: b.after.until, hidden: 0 });
        }
      }
      return { banned, skipped };
    }); } catch (e) {
      if (e.badRequest) return bad(res, DETAIL[e.badRequest] || 'Bad request.', e.badRequest);
      throw e;
    }
    res.json({ ok: true, ...out });
  });

  router.delete('/bans/:key', requireSession, (req, res) => {
    if (!KEY_RE.test(req.params.key)) return bad(res, 'Not a ban key.');
    const r = withTx(db, () => {
      const out = mod.unban(req.params.key);
      if (out.ok) audit.record(db, { action: 'ban.remove', target: `author:${out.author}`, before: out.before, ip: req.ot.ip }, now());
      return out;
    });
    if (!r.ok) return res.status(404).json({ error: 'not_found', detail: 'That ban no longer exists.' });
    res.json({ ok: true });
  });

  return router;
}

module.exports = { makeBansRoutes };
