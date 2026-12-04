'use strict';

// Admin routes for acting on every review a filter matches (behind the session; see server.js).
// The clean-up tool for a wave of spam or fake reviews. The same X-OT-Admin / session rules as every
// other write; lib/review-bulk.js has the actions and what each one counts.
//
//   POST /reviews/bulk/preview {filter, action}
//          → { ok, matched, affected, authors, networks, byStatus, byTool, needsConfirm, phrase, tooMany }
//          Nothing changes. `filter` = { tool, status, reported, stars, q, author, net, from, to } with the
//          same meaning as GET /reviews (from/to are unix ms); it must name at least one condition.
//          `phrase` is what the operator types when `needsConfirm` (more than 20 rows), e.g. "ERASE 137".
//   POST /reviews/bulk {filter, action: hide|unhide|delete|erase|ban, expected, confirm?, days?, reason?, hideAll?}
//          → { ok, affected, hidden? }. `expected` is the count the preview showed: if the filter now
//          matches a different number the answer is 409 count_changed with the new preview and nothing
//          is done. Above 20 rows `confirm` must equal the typed phrase exactly. All in ONE transaction,
//          with ONE audit row 'review.bulk' (filter, counts, per-tool breakdown, a sample, the ids).
//   POST /reviews/reset-tool {tool, expected, confirm}
//          erase every review of one tool, statuses included: `confirm` must be the tool id. One audit
//          row 'review.reset_tool'.

const express = require('express');
const audit = require('../lib/audit');
const { requireSession, withTx } = require('../lib/middleware');
const { where } = require('../lib/review-moderation');
const { makeBulk, ACTIONS, MAX_AFFECTED } = require('../lib/review-bulk');
const { parseQuery } = require('./reviews');

const FILTER_KEYS = ['tool', 'status', 'reported', 'stars', 'q', 'author', 'net', 'from', 'to'];
const ID_RE = /^[a-z0-9-]{1,60}$/;
const NO_CONDITION = 'Pick at least one filter: a bulk action never applies to every review.';
const bad = (res, detail, error = 'bad_request', extra) => res.status(400).json({ error, detail, ...extra });
const DETAIL = {
  bad_days: 'Days must be a whole number from 1 to 3650, or empty for no expiry.',
  reason_too_long: 'The reason is at most 200 characters.',
  too_many: `That would change more than ${MAX_AFFECTED} reviews at once. Narrow the filter.`,
};

/** The filter object from a request body, validated like a list query string, or { error }. */
function parseFilter(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'filter must be an object' };
  const q = {};
  for (const k of FILTER_KEYS) {
    const v = raw[k];
    if (v === undefined || v === null || v === '' || v === false) continue;
    q[k] = v === true ? '1' : (typeof v === 'string' || typeof v === 'number') ? String(v) : '\u0000';
  }
  if (Object.values(q).includes('\u0000')) return { error: 'filter values must be text or numbers' };
  if (!Object.keys(q).length) return { error: NO_CONDITION };
  const p = parseQuery(q);
  if (p.error) return { error: p.error };
  // A value the list would ignore (reported: 'no', q: '   ', from: 0) must not turn into "no condition", which matches every review.
  const f = p.filters;
  if (!(['tool', 'status', 'reported', 'stars', 'q', 'author', 'net'].some(k => f[k]) || f.from > 0 || Number.isSafeInteger(f.to))) return { error: NO_CONDITION };
  return { filter: f };
}

function makeReviewsBulkRoutes({ db, now = Date.now }) {
  const router = express.Router({ caseSensitive: true, strict: true });
  const bulk = makeBulk(db, { now, where });

  router.post('/reviews/bulk/preview', requireSession, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (!ACTIONS.includes(body.action)) return bad(res, `action must be one of ${ACTIONS.join(', ')}`);
    const f = parseFilter(body.filter);
    if (f.error) return bad(res, f.error);
    res.json({ ok: true, ...bulk.preview(f.filter, body.action) });
  });

  router.post('/reviews/bulk', requireSession, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (!ACTIONS.includes(body.action)) return bad(res, `action must be one of ${ACTIONS.join(', ')}`);
    const f = parseFilter(body.filter);
    if (f.error) return bad(res, f.error);
    if (!Number.isSafeInteger(body.expected) || body.expected < 0) return bad(res, 'expected must be the count the preview showed');

    const out = withTx(db, () => {
      const now0 = bulk.preview(f.filter, body.action);
      if (now0.affected !== body.expected) return { status: 409, body: { error: 'count_changed', detail: `The filter now matches ${now0.affected}, not ${body.expected}. Preview it again.`, preview: now0 } };
      if (now0.needsConfirm && body.confirm !== now0.phrase) return { status: 400, body: { error: 'confirm_required', detail: `Type ${now0.phrase} to confirm.`, phrase: now0.phrase } };
      const days = body.days === null || body.days === undefined || body.days === '' ? null : body.days;
      const r = bulk.run(f.filter, body.action, { days, reason: body.reason, hideAll: body.hideAll === true });
      if (r.error) return { status: 400, body: { error: r.error, detail: DETAIL[r.error] || 'Bad request.' } };
      audit.record(db, { action: 'review.bulk', target: `bulk:${body.action}`, before: { filter: r.audit.filter, matched: now0.matched }, after: r.audit, ip: req.ot.ip }, now());
      return { status: 200, body: { ok: true, affected: r.affected, ...(r.hidden !== undefined ? { hidden: r.hidden } : {}) } };
    });
    res.status(out.status).json(out.body);
  });

  router.post('/reviews/reset-tool', requireSession, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof body.tool !== 'string' || !ID_RE.test(body.tool)) return bad(res, 'tool must be a tool id');
    if (!Number.isSafeInteger(body.expected) || body.expected < 0) return bad(res, 'expected must be the count the preview showed');
    if (body.confirm !== body.tool) return bad(res, `Type the tool id (${body.tool}) to confirm.`, 'confirm_required', { phrase: body.tool });

    const out = withTx(db, () => {
      const now0 = bulk.preview({ tool: body.tool }, 'erase');
      if (now0.affected !== body.expected) return { status: 409, body: { error: 'count_changed', detail: `That tool now has ${now0.affected} reviews, not ${body.expected}. Preview it again.`, preview: now0 } };
      const r = bulk.resetTool(body.tool);
      if (r.error) return { status: 400, body: { error: r.error, detail: DETAIL[r.error] || 'Bad request.' } };
      audit.record(db, { action: 'review.reset_tool', target: body.tool, before: { matched: now0.matched, byStatus: now0.byStatus }, after: r.audit, ip: req.ot.ip }, now());
      return { status: 200, body: { ok: true, affected: r.affected } };
    });
    res.status(out.status).json(out.body);
  });

  return router;
}

module.exports = { makeReviewsBulkRoutes, parseFilter };
