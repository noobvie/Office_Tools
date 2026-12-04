'use strict';

// Admin routes for moderating public reviews (behind the session; see server.js).
//
//   GET  /reviews?tool=&status=&reported=1&stars=&q=&author=&net=&from=&to=&before=&limit=
//          → { rows, next, counts, tools }   newest first, 50 a page (max 100). rows carry the
//          author and network as 12-character prefixes of the stored keyed hashes (never an
//          address), the tool's name, whether that author is banned now and whether a moderator
//          approved the review. from/to are unix ms bounds on the posting time. `counts` is every tool;
//          `tools` lists the ids that have reviews, for the filter.
//   POST /reviews/action  {ids: [1..100], action: hide|unhide|delete|erase}
//          → { ok, done, skipped, results: [{id, ok, error?}] }. One transaction for the
//          whole batch; an id that is gone or already in the target state is skipped, the
//          rest still applies. delete leaves a tombstone (the author stays blocked), erase
//          really deletes (the author may post again), unhide also clears the review's
//          reports (lib/review-moderation.js).
//   GET  /reviews/:id/reports → { reports: [{author, net, counts, ts, banned}] }   who reported it, as keyed prefixes
//   PUT  /reviews/:id/reply {reply}   the owner reply shown under the comment; '' removes it.
// Filtering and acting on EVERY match of a filter at once is routes/reviews-bulk.js.
//
// Every change writes an audit row 'review.<action>' (or 'review.reply') in the same
// transaction, with the review's content as the before value so an erased review can still
// be reconstructed from the log. Banning an author is routes/bans.js.

const express = require('express');
const audit = require('../lib/audit');
const { requireSession, withTx } = require('../lib/middleware');
const { makeModeration, ACTIONS, STATUSES, parseIds } = require('../lib/review-moderation');

const ID_RE = /^[a-z0-9-]{1,60}$/;
const bad = (res, detail) => res.status(400).json({ error: 'bad_request', detail });

/** The list filters from a query string, or { error } naming the first bad one. */
function parseQuery(query) {
  const f = {};
  const str = k => (typeof query[k] === 'string' ? query[k] : undefined);
  if (str('tool')) { if (!ID_RE.test(str('tool'))) return { error: 'tool must be a tool id' }; f.tool = str('tool'); }
  if (str('status')) { if (!STATUSES.includes(str('status'))) return { error: 'status must be visible, hidden or deleted' }; f.status = str('status'); }
  if (str('reported') === '1') f.reported = true;
  if (str('stars')) { if (!/^[1-5]$/.test(str('stars'))) return { error: 'stars must be 1 to 5' }; f.stars = Number(str('stars')); }
  if (str('q')) f.q = str('q').trim().slice(0, 100);
  for (const k of ['author', 'net']) {
    if (str(k)) { if (!/^[0-9a-f]{8,64}$/.test(str(k))) return { error: `${k} must be hex` }; f[k] = str(k); }
  }
  for (const k of ['from', 'to']) {
    if (str(k)) { if (!/^\d{1,15}$/.test(str(k))) return { error: `${k} must be a time in milliseconds` }; f[k] = Number(str(k)); }
  }
  for (const k of ['before', 'limit']) {
    if (str(k) === undefined) continue;
    if (!/^\d{1,12}$/.test(str(k))) return { error: `${k} must be a number` };
    f[k] = Number(str(k));
  }
  return { filters: f };
}

function makeReviewsRoutes({ db, toolState, now = Date.now }) {
  const router = express.Router({ caseSensitive: true, strict: true });
  const mod = makeModeration(db, { now });
  const toolsWithReviews = db.prepare('SELECT DISTINCT tool_id FROM reviews ORDER BY tool_id');
  const nameOf = id => { const t = toolState.registry().get(id); return t ? t.name : id; };

  router.get('/reviews', requireSession, (req, res) => {
    const p = parseQuery(req.query);
    if (p.error) return bad(res, p.error);
    const { rows, next } = mod.list(p.filters);
    res.json({
      rows: rows.map(r => ({ ...r, toolName: nameOf(r.tool) })),
      next,
      counts: mod.counts(),
      tools: toolsWithReviews.all().map(r => ({ id: r.tool_id, name: nameOf(r.tool_id) })),
    });
  });

  router.get('/reviews/:id/reports', requireSession, (req, res) => {
    const id = /^\d{1,12}$/.test(req.params.id) ? Number(req.params.id) : NaN;
    if (!Number.isSafeInteger(id)) return bad(res, 'id must be a review id');
    res.json({ reports: mod.reports(id) });
  });

  router.post('/reviews/action', requireSession, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const ids = parseIds(body.ids);
    if (!ids) return bad(res, 'ids must be a list of 1 to 100 review ids');
    if (!ACTIONS.includes(body.action)) return bad(res, `action must be one of ${ACTIONS.join(', ')}`);
    const results = withTx(db, () => ids.map(id => {
      const r = mod.apply(id, body.action);
      if (!r.ok) return { id, ok: false, error: r.error };
      audit.record(db, { action: `review.${body.action}`, target: `${r.before.tool}#${id}`, before: r.before, after: r.after, ip: req.ot.ip }, now());
      return { id, ok: true };
    }));
    const done = results.filter(r => r.ok).length;
    res.json({ ok: true, done, skipped: results.length - done, results });
  });

  router.put('/reviews/:id/reply', requireSession, (req, res) => {
    const id = /^\d{1,12}$/.test(req.params.id) ? Number(req.params.id) : NaN;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof body.reply !== 'string') return bad(res, 'reply must be text');
    const r = withTx(db, () => {
      const out = mod.reply(id, body.reply);
      if (out.ok) audit.record(db, { action: 'review.reply', target: `${out.before.tool}#${id}`, before: out.before, after: out.after, ip: req.ot.ip }, now());
      return out;
    });
    if (!r.ok) return res.status(r.error === 'not_found' ? 404 : 400).json({ error: r.error, detail: r.error === 'reply_too_long' ? 'An owner reply is at most 500 characters.' : 'No such review.' });
    res.json({ ok: true, reply: r.after.reply || '' });
  });

  return router;
}

module.exports = { makeReviewsRoutes, parseQuery };
