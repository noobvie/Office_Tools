'use strict';

// The moderator's side of the review tables (db/schema.js migration 3): every query and
// every state change behind routes/reviews.js and routes/bans.js. The public side is
// lib/review-store.js; the two meet only in the rows.
//
//   const mod = makeModeration(db, { now });
//   mod.list({ tool, status, reported, stars, q, author, net, from, to, before, limit }) → { rows, next }
//   mod.where(filter)                    → { sql, args }   the one filter both the list and the bulk tool use
//   mod.counts()                         → { visible, hidden, deleted, reported }
//   mod.apply(id, 'hide'|'unhide'|'delete'|'erase') → { ok, before, after } | { ok:false, error }
//   mod.reply(id, text)                  → { ok, before, after }        ('' clears it)
//   mod.ban(id, { days, reason, hideAll }) → { ok, author, before, after }
//   mod.reports(id)                      → [{ author, net, counts, ts, banned }]   who reported it (keyed, never an address)
//   mod.banReporters(id, { days, reason }) → { ok, bans: [{ author, before, after }] } | { ok:false, error }
//   mod.unban(key)                       → { ok, author, before }
//   mod.bans()                           → [{ key, author, reason, until, created, active, reviews, visible }]
//
// Every writer runs inside the caller's transaction (middleware.withTx) together with its
// audit row, and returns the before/after values that row stores.
//
// What each action means:
//   hide     visible → hidden. Its stars leave the average; the reports stay.
//   unhide   hidden or deleted → visible and APPROVED, and the review's reports are deleted
//            with report_count reset to 0. An approved review is never auto-hidden by
//            reports again (review-store.js): later reports only flag it for the operator.
//            Clearing the reports empties the queue; the reporters can be banned first.
//   delete   status 'deleted': a tombstone. The row stays so the author's unique key still
//            blocks them: they cannot post a fresh review of that tool (403 review_removed).
//   erase    a real DELETE (reports go with it). It frees the author to post again.
//   ban      a row in `bans` from the review's stored ban_key (the keyed hash of the author's
//            address, the same for every tool). Posting and reporting both check it. The same
//            for the ban_key stored on each REPORT of a review (banReporters).
//            `until` null = no expiry. Hiding or deleting a review never bans by itself.
// `updated` is never touched: the public posting limits and the same-text window read it.

const { clean } = require('../../lib/review-rules');

const DAY = 86_400_000;
const REPLY_MAX = 500;
const REASON_MAX = 200;
const MAX_DAYS = 3650;
const MAX_LIMIT = 100;
const STATUSES = ['visible', 'hidden', 'deleted'];
const ACTIONS = ['hide', 'unhide', 'delete', 'erase'];
const HEX_RE = /^[0-9a-f]{8,64}$/;
const KEY_RE = /^[0-9a-f]{64}$/;

/** The WHERE clause of a review filter (the list's, and the bulk tool's). Values are bound, never inlined. */
function where(f = {}) {
  const w = [];
  const args = [];
  if (f.tool) { w.push('tool_id = ?'); args.push(f.tool); }
  if (STATUSES.includes(f.status)) { w.push('status = ?'); args.push(f.status); }
  if (f.reported) w.push('report_count > 0');
  if (Number.isInteger(f.stars) && f.stars >= 1 && f.stars <= 5) { w.push('stars = ?'); args.push(f.stars); }
  if (f.author && HEX_RE.test(f.author)) { w.push('ban_key LIKE ?'); args.push(`${f.author}%`); }
  if (f.net && HEX_RE.test(f.net)) { w.push('net_key LIKE ?'); args.push(`${f.net}%`); }
  if (Number.isSafeInteger(f.from)) { w.push('created >= ?'); args.push(f.from); }
  if (Number.isSafeInteger(f.to)) { w.push('created <= ?'); args.push(f.to); }
  if (f.q) {
    // Escape LIKE's own wildcards: the operator searches for text, not for a pattern.
    const like = `%${String(f.q).slice(0, 100).replace(/[\\%_]/g, c => `\\${c}`)}%`;
    w.push("(comment LIKE ? ESCAPE '\\' OR nickname LIKE ? ESCAPE '\\' OR owner_reply LIKE ? ESCAPE '\\')");
    args.push(like, like, like);
  }
  return { sql: w.length ? w.join(' AND ') : '1=1', args };
}

/** A non-empty list of at most MAX_LIMIT distinct positive integer ids, or null. */
function parseIds(v) {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_LIMIT) return null;
  const out = [...new Set(v)];
  return out.every(n => Number.isSafeInteger(n) && n > 0) ? out : null;
}

const shortKey = k => String(k || '').slice(0, 12);
const excerpt = (s, n) => (s && s.length > n ? `${s.slice(0, n)}…` : s || '');

/** What an audit row keeps of a review: enough to know what was acted on after an erase. */
function snapshot(r) {
  return {
    tool: r.tool_id, author: shortKey(r.ban_key), stars: r.stars, nickname: r.nickname,
    comment: excerpt(r.comment, 500), status: r.status, reports: r.report_count, ...(r.approved ? { approved: true } : {}),
    ...(r.owner_reply ? { reply: excerpt(r.owner_reply, 500) } : {}),
  };
}

function makeModeration(db, { now = Date.now } = {}) {
  const one = db.prepare('SELECT * FROM reviews WHERE id = ?');
  const setStatus = db.prepare('UPDATE reviews SET status = ?, report_count = ?, approved = ?, auto_hidden_at = ? WHERE id = ?');
  const dropReports = db.prepare('DELETE FROM review_reports WHERE review_id = ?');
  const dropReview = db.prepare('DELETE FROM reviews WHERE id = ?');
  const setReply = db.prepare('UPDATE reviews SET owner_reply = ? WHERE id = ?');
  const banRow = db.prepare('SELECT * FROM bans WHERE ban_key = ?');
  const putBan = db.prepare(`INSERT INTO bans (ban_key, reason, until, created) VALUES (?, ?, ?, ?)
                             ON CONFLICT(ban_key) DO UPDATE SET reason = excluded.reason, until = excluded.until`);
  const delBan = db.prepare('DELETE FROM bans WHERE ban_key = ?');
  const hideAuthor = db.prepare("UPDATE reviews SET status = 'hidden' WHERE ban_key = ? AND status = 'visible'");
  const countBy = db.prepare('SELECT status, COUNT(*) AS n FROM reviews GROUP BY status');
  const countReported = db.prepare('SELECT COUNT(*) AS n FROM reviews WHERE report_count > 0 AND status != \'deleted\'');

  function list(f = {}) {
    const w = where(f);
    const clauses = [w.sql];
    const args = [...w.args];
    if (Number.isSafeInteger(f.before)) { clauses.push('id < ?'); args.push(f.before); }
    const n = Math.min(MAX_LIMIT, Math.max(1, Math.floor(f.limit) || 50));
    const sql = `SELECT r.id, r.tool_id, r.ban_key, r.net_key, r.stars, r.comment, r.nickname, r.status, r.report_count, r.approved,
                        r.owner_reply, r.created, r.updated,
                        (SELECT b.until IS NULL OR b.until > ? FROM bans b WHERE b.ban_key = r.ban_key) AS banned
                 FROM reviews r WHERE ${clauses.join(' AND ')} ORDER BY r.id DESC LIMIT ?`;
    const t = now();
    const rows = db.prepare(sql).all(t, ...args, n).map(r => ({
      id: r.id, tool: r.tool_id, author: shortKey(r.ban_key), net: shortKey(r.net_key), stars: r.stars, comment: r.comment, nickname: r.nickname,
      status: r.status, reports: r.report_count, approved: r.approved === 1, reply: r.owner_reply || '', created: r.created, updated: r.updated,
      banned: r.banned === 1,
    }));
    return { rows, next: rows.length === n ? rows[rows.length - 1].id : null };
  }

  function counts() {
    const out = { visible: 0, hidden: 0, deleted: 0, reported: Number(countReported.get().n) };
    for (const r of countBy.all()) if (r.status in out) out[r.status] = Number(r.n);
    return out;
  }

  function apply(id, action) {
    const r = Number.isSafeInteger(id) ? one.get(id) : null;
    if (!r) return { ok: false, error: 'not_found' };
    const before = snapshot(r);
    if (action === 'erase') {
      dropReports.run(id);
      dropReview.run(id);
      return { ok: true, before, after: null };
    }
    let next;
    let reports = r.report_count;
    let approved = r.approved;
    let autoHidden = r.auto_hidden_at;
    if (action === 'hide') next = 'hidden';
    else if (action === 'delete') next = 'deleted';
    else if (action === 'unhide') { next = 'visible'; reports = 0; approved = 1; autoHidden = null; }
    else return { ok: false, error: 'bad_action' };
    if (r.status === next && !(action === 'unhide' && (r.report_count > 0 || !r.approved))) return { ok: false, error: 'no_change' };
    if (action === 'unhide') dropReports.run(id);
    setStatus.run(next, reports, approved, autoHidden, id);
    return { ok: true, before, after: snapshot({ ...r, status: next, report_count: reports, approved }) };
  }

  function reply(id, text) {
    const r = Number.isSafeInteger(id) ? one.get(id) : null;
    if (!r) return { ok: false, error: 'not_found' };
    const value = typeof text === 'string' ? clean(text, { multiline: true }) : '';
    if ([...value].length > REPLY_MAX) return { ok: false, error: 'reply_too_long' };
    setReply.run(value, id);
    return { ok: true, before: snapshot(r), after: snapshot({ ...r, owner_reply: value }) };
  }

  /** Put `key` on the ban list. The shared core of banning an author and banning a reporter. */
  function banKeyNow(key, { days, reason, hideAll }) {
    const prev = banRow.get(key) || null;
    const until = days === null ? null : now() + days * DAY;
    putBan.run(key, reason, until, prev ? prev.created : now());
    const hidden = hideAll ? Number(hideAuthor.run(key).changes) : 0;
    return { author: shortKey(key), before: prev ? { reason: prev.reason, until: prev.until } : null, after: { reason, until, hidden } };
  }

  /** The ban options checked, or { error }. */
  function banOptions({ days = null, reason = '', hideAll = false } = {}) {
    if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= MAX_DAYS)) return { error: 'bad_days' };
    const why = clean(typeof reason === 'string' ? reason : '', { multiline: false });
    if ([...why].length > REASON_MAX) return { error: 'reason_too_long' };
    return { days, reason: why, hideAll };
  }

  function ban(id, opts) {
    const r = Number.isSafeInteger(id) ? one.get(id) : null;
    if (!r) return { ok: false, error: 'not_found' };
    const o = banOptions(opts);
    if (o.error) return { ok: false, error: o.error };
    return { ok: true, ...banKeyNow(r.ban_key, o) };
  }

  const reportRows = db.prepare('SELECT ban_key, net_key, counts, ts FROM review_reports WHERE review_id = ? ORDER BY ts, rowid');
  const reporterKeys = db.prepare("SELECT DISTINCT ban_key FROM review_reports WHERE review_id = ? AND ban_key != ''");

  /** Who reported a review: keyed prefixes only, with whether each reporter is banned now. */
  function reports(id) {
    const t = now();
    return reportRows.all(id).map(r => {
      const b = r.ban_key ? banRow.get(r.ban_key) : null;
      return { author: shortKey(r.ban_key), net: shortKey(r.net_key), counts: r.counts === 1, ts: r.ts, banned: Boolean(b) && (b.until === null || b.until > t) };
    });
  }

  /** Ban every reporter of one review. A report older than the keyed columns has no key and is skipped. */
  function banReporters(id, opts) {
    const r = Number.isSafeInteger(id) ? one.get(id) : null;
    if (!r) return { ok: false, error: 'not_found' };
    const o = banOptions({ ...opts, hideAll: false });
    if (o.error) return { ok: false, error: o.error };
    const keys = reporterKeys.all(id).map(k => k.ban_key);
    if (!keys.length) return { ok: false, error: 'no_reporters' };
    return { ok: true, bans: keys.map(k => banKeyNow(k, o)) };
  }

  function unban(key) {
    const row = KEY_RE.test(String(key)) ? banRow.get(key) : null;
    if (!row) return { ok: false, error: 'not_found' };
    delBan.run(key);
    return { ok: true, author: shortKey(key), before: { reason: row.reason, until: row.until, created: row.created } };
  }

  function bans() {
    const t = now();
    const rows = db.prepare(`SELECT b.ban_key, b.reason, b.until, b.created,
        (SELECT COUNT(*) FROM reviews r WHERE r.ban_key = b.ban_key) AS reviews,
        (SELECT COUNT(*) FROM reviews r WHERE r.ban_key = b.ban_key AND r.status = 'visible') AS visible
      FROM bans b ORDER BY b.created DESC, b.ban_key`).all();
    return rows.map(b => ({
      key: b.ban_key, author: shortKey(b.ban_key), reason: b.reason, until: b.until, created: b.created,
      active: b.until === null || b.until > t, reviews: Number(b.reviews), visible: Number(b.visible),
    }));
  }

  return { list, where, counts, apply, reply, ban, reports, banReporters, unban, bans };
}

module.exports = { makeModeration, where, ACTIONS, STATUSES, REPLY_MAX, REASON_MAX, MAX_DAYS, MAX_LIMIT, shortKey, parseIds };
