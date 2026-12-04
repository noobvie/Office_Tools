'use strict';

// Admin routes for the feedback inbox (behind the session; see server.js). The rows are written
// by the public POST /api/feedback, which keeps the full address (the operator's decision: the
// notify e-mail carries it too), so it is shown here and nowhere else.
//
//   GET  /feedback?status=all|unread&q=&before=<n>&limit=  newest first
//        → { rows: [{ id, n, page, message, ip, created, readAt, report }], counts: {total, unread},
//            next }   created/readAt are unix ms; `n` is the paging cursor (pass it as `before`);
//        `report` is { kind: 'paste'|'file'|'short URL', code } when the message is a "Report abuse"
//        message from a public share page, so the UI can link to the Shares page, else null.
//   POST /feedback/action   { ids: [1..100 ids], action: 'read' | 'unread' | 'delete' }
//        → { ok, changed, missing }   one transaction and ONE audit row per request
//          (feedback.read / feedback.unread / feedback.delete; a delete keeps the page, address, time
//          and the first 200 characters of each message as the before value).
//
// Message text is user input: the UI shows it as text only.

const express = require('express');
const audit = require('../lib/audit');
const { requireSession, withTx } = require('../lib/middleware');

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;
const MAX_IDS = 100;
const ID_RE = /^[0-9a-z]{1,40}$/;
const ACTIONS = new Set(['read', 'unread', 'delete']);
const REPORT_RE = /^Report abuse: (paste|file|short URL) ([A-Za-z0-9-]{4,20})(?:\s|$)/;

const bad = (res, detail, error = 'bad_request') => res.status(400).json({ error, detail });
const escapeLike = s => s.replace(/[\\%_]/g, c => `\\${c}`);

/** feedback.created is SQLite datetime('now') text, UTC → unix ms (null when unreadable). */
function createdMs(s) {
  const t = typeof s === 'string' && s ? Date.parse(`${s.replace(' ', 'T')}Z`) : NaN;
  return Number.isFinite(t) ? t : null;
}

function present(r) {
  const m = REPORT_RE.exec(r.message || '');
  return {
    id: r.id, n: r.n, page: r.page || '', message: r.message, ip: r.ip || '',
    created: createdMs(r.created), readAt: r.read_at === null ? null : Number(r.read_at),
    report: m ? { kind: m[1], code: m[2] } : null,
  };
}

function makeFeedbackRoutes({ db, now = Date.now }) {
  const router = express.Router({ caseSensitive: true, strict: true });

  router.get('/feedback', requireSession, (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const status = req.query.status === 'unread' ? 'unread' : 'all';
    if (req.query.status !== undefined && !['all', 'unread'].includes(req.query.status)) return bad(res, 'status must be all or unread.');
    const lim = req.query.limit === undefined ? DEFAULT_LIMIT : Number(req.query.limit);
    const before = req.query.before === undefined ? null : Number(req.query.before);
    if (!Number.isInteger(lim) || lim < 1 || (before !== null && (!Number.isSafeInteger(before) || before < 1))) return bad(res, 'Bad limit or before.');
    const w = [];
    const args = [];
    if (status === 'unread') w.push('read_at IS NULL');
    if (q) {
      w.push("(message LIKE ? ESCAPE '\\' OR page LIKE ? ESCAPE '\\' OR ip LIKE ? ESCAPE '\\')");
      args.push(...Array(3).fill(`%${escapeLike(q)}%`));
    }
    if (before !== null) { w.push('rowid < ?'); args.push(before); }
    const n = Math.min(MAX_LIMIT, lim);
    const rows = db.prepare(`SELECT rowid AS n, id, page, message, ip, created, read_at FROM feedback
      ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY rowid DESC LIMIT ?`).all(...args, n).map(present);
    const c = db.prepare('SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE read_at IS NULL) AS unread FROM feedback').get();
    res.json({ rows, counts: { total: Number(c.total), unread: Number(c.unread) }, next: rows.length === n ? rows[rows.length - 1].n : null });
  });

  router.post('/feedback/action', requireSession, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const ids = body.ids;
    if (!ACTIONS.has(body.action)) return bad(res, 'action must be read, unread or delete.');
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_IDS || !ids.every(i => typeof i === 'string' && ID_RE.test(i))) {
      return bad(res, `ids must be a list of 1 to ${MAX_IDS} message ids.`);
    }
    const unique = [...new Set(ids)];
    const out = withTx(db, () => {
      const found = [];
      for (const id of unique) {
        const r = db.prepare('SELECT id, page, message, ip, created, read_at FROM feedback WHERE id = ?').get(id);
        if (r) found.push(r);
      }
      const missing = unique.length - found.length;
      if (!found.length) return { changed: 0, missing };
      let changed = 0;
      if (body.action === 'delete') {
        for (const r of found) changed += Number(db.prepare('DELETE FROM feedback WHERE id = ?').run(r.id).changes);
      } else {
        const stamp = body.action === 'read' ? now() : null;
        const sql = body.action === 'read' ? 'UPDATE feedback SET read_at = ? WHERE id = ? AND read_at IS NULL'
          : 'UPDATE feedback SET read_at = NULL WHERE id = ? AND read_at IS NOT NULL';
        for (const r of found) changed += Number((body.action === 'read' ? db.prepare(sql).run(stamp, r.id) : db.prepare(sql).run(r.id)).changes);
      }
      const before = body.action === 'delete'
        ? found.map(r => ({ id: r.id, page: r.page, ip: r.ip, created: r.created, message: String(r.message).slice(0, 200) }))
        : undefined;
      audit.record(db, { action: `feedback.${body.action}`, target: `${found.length} message${found.length === 1 ? '' : 's'}`, before, after: { ids: found.map(r => r.id), changed }, ip: req.ot.ip }, now());
      return { changed, missing };
    });
    res.json({ ok: true, ...out });
  });

  return router;
}

module.exports = { makeFeedbackRoutes, REPORT_RE, createdMs };
