'use strict';

// The review tables (db/schema.js, migrations 3 and 4): what the public routes read and write.
//
//   const store = makeReviewStore({ db, now });
//   store.summary(tool)            → { avg, count, dist: {1..5} } | null   (null below 5 visible ratings)
//   store.list(tool, page)         → { items, page, pages, total }         (visible, newest first, 10 a page)
//   store.isBanned(banKey)         → boolean                               (a ban with no `until` never expires)
//   store.isBannedVisitor(banKey, tokenHash)  → boolean   (the address, or a browser token that wrote a review under a banned address key)
//   store.precheck(args)           → { ok: true } | { ok: false, error, retryAfterSec? }   (read only: what submit would refuse)
//   store.submit({ toolId, voterKey, banKey, netKey, tokenHash, value })
//       → { ok: true, replaced, id, created } | { ok: false, error, retryAfterSec? }
//         error: review_removed | network_has_review | rate_hour | rate_day | network_tool | network_day | duplicate_text
//   store.canReport({ toolId, reviewId, reporterKey, tokenHash })           → { ok: true } | { ok: false, error }
//   store.report({ toolId, reviewId, reporterKey, banKey, netKey, tokenHash })
//       → { ok: true, duplicate?, hidden? } | { ok: false, error }
//         error: not_found | own_review
//
// Who is "the same visitor": the browser token first. A submission whose token
// matches a row of this tool EDITS that row (created kept, the keys it was written under kept).
// A submission with no matching token but the same address key (voter_key, per tool) is a
// different person on a shared address (carrier NAT, household, office): it is refused with
// network_has_review and nothing is overwritten, so one review per address holds without
// anyone's text being replaced. Two rows are never merged: no path deletes a row that only an
// address matched.
//
// Keys are fixed when the row is created. voter_key, ban_key (the author's address) and net_key
// (the author's network: IPv4 /24, IPv6 /48) never change on an edit, so a ban keeps matching
// the row it was made from however the author moves.
//
// Moderation survives an edit:
//   - a deleted row blocks its author (the submission is refused: review_removed);
//   - a hidden row stays hidden whatever the edit says. The author is not told which of
//     visible and hidden they have.
// Reports belong to the text they were made about, so they and `approved` are cleared when the
// comment changes (a hidden row stays hidden until a moderator restores it).
//
// Limits on NEW reviews (an edit adds no row and is not counted):
//   - per address (ban_key, every tool) or token, inside the window: 3 an hour, 10 a day;
//   - per network (net_key): 3 on one tool, 15 a day across the site. Three is below the five
//     visible ratings that switch the average on, so one network can never produce the
//     aggregate on its own; fifteen leaves a busy mobile block room for an honest day.
//     Hidden and deleted rows count: a moderator hiding spam does not hand the network a refill.
// The same text, folded to letters and digits, is refused when ANY other row carries it (every
// status) with an update inside 24 h. Everything runs in one BEGIN IMMEDIATE transaction, so two
// submissions cannot both pass a limit.
//
// Reports: one row per (review, reporter). Three distinct NETWORKS among the reports that
// count hide a visible review that no moderator has restored (`approved`). A reporter's
// reports count on at most 3 reviews a day (the rest are stored and shown to the moderator
// but do not count), and the whole site auto-hides at most 10 reviews a day: past that, reports
// only flag. A restored review is never auto-hidden again; reports on it only flag it.

const { textHash } = require('./review-rules');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LIMIT_HOUR = 3;
const LIMIT_DAY = 10;
const NET_PER_TOOL = 3;
const NET_PER_DAY = 15;
const PAGE_SIZE = 10;
const MAX_PAGE = 10_000;
const SUMMARY_MIN_COUNT = 5;
const REPORT_HIDE_AT = 3;
const REPORTER_COUNTED_PER_DAY = 3;
const AUTO_HIDES_PER_DAY = 10;

function makeReviewStore({ db, now = Date.now }) {
  const q = {
    stats: db.prepare("SELECT stars, COUNT(*) AS n FROM reviews WHERE tool_id = ? AND status = 'visible' GROUP BY stars"),
    page: db.prepare(`SELECT id, nickname, stars, comment, owner_reply, created FROM reviews
                      WHERE tool_id = ? AND status = 'visible' ORDER BY created DESC, id DESC LIMIT ? OFFSET ?`),
    ban: db.prepare('SELECT until FROM bans WHERE ban_key = ?'),
    tokenBan: db.prepare(`SELECT b.until FROM reviews r JOIN bans b ON b.ban_key = r.ban_key
                          WHERE r.browser_token_hash = ? AND (b.until IS NULL OR b.until > ?) LIMIT 1`),
    byToken: db.prepare('SELECT * FROM reviews WHERE tool_id = ? AND browser_token_hash = ? ORDER BY id LIMIT 1'),
    byVoter: db.prepare('SELECT id, status FROM reviews WHERE tool_id = ? AND voter_key = ?'),
    recent: db.prepare('SELECT id, updated FROM reviews WHERE (ban_key = ? OR browser_token_hash = ?) AND updated > ?'),
    netTool: db.prepare('SELECT COUNT(*) AS n FROM reviews WHERE tool_id = ? AND net_key = ?'),
    netDay: db.prepare('SELECT created FROM reviews WHERE net_key = ? AND created > ? ORDER BY created'),
    sameText: db.prepare('SELECT id FROM reviews WHERE text_hash = ? AND updated > ?'),
    insert: db.prepare(`INSERT INTO reviews (tool_id, voter_key, browser_token_hash, ban_key, net_key, stars, comment, text_hash, nickname, status, created, updated)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'visible', ?, ?)`),
    update: db.prepare('UPDATE reviews SET stars = ?, comment = ?, text_hash = ?, nickname = ?, report_count = ?, approved = ?, updated = ? WHERE id = ?'),
    delReports: db.prepare('DELETE FROM review_reports WHERE review_id = ?'),
    one: db.prepare('SELECT id, tool_id, voter_key, browser_token_hash, status, approved FROM reviews WHERE id = ?'),
    addReport: db.prepare('INSERT OR IGNORE INTO review_reports (review_id, reporter_key, ban_key, net_key, counts, ts) VALUES (?, ?, ?, ?, ?, ?)'),
    countReports: db.prepare('SELECT COUNT(*) AS n FROM review_reports WHERE review_id = ?'),
    reporterCounted: db.prepare("SELECT COUNT(*) AS n FROM review_reports WHERE ban_key = ? AND ban_key != '' AND counts = 1 AND ts > ?"),
    networks: db.prepare(`SELECT COUNT(DISTINCT CASE WHEN net_key != '' THEN net_key ELSE reporter_key END) AS n
                          FROM review_reports WHERE review_id = ? AND counts = 1`),
    autoHides: db.prepare('SELECT COUNT(*) AS n FROM reviews WHERE auto_hidden_at > ?'),
    setReports: db.prepare('UPDATE reviews SET report_count = ? WHERE id = ?'),
    autoHide: db.prepare("UPDATE reviews SET status = 'hidden', auto_hidden_at = ? WHERE id = ?"),
  };

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; }
    catch (e) { try { db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw e; }
  }

  /** Star counts of the visible reviews of one tool. */
  function visibleStats(toolId) {
    const dist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let count = 0, sum = 0;
    for (const r of q.stats.all(toolId)) { dist[r.stars] = r.n; count += r.n; sum += r.stars * r.n; }
    return { dist, count, sum };
  }

  function summary(toolId) {
    const { dist, count, sum } = visibleStats(toolId);
    if (count < SUMMARY_MIN_COUNT) return null;
    return { avg: Math.round((sum / count) * 10) / 10, count, dist };
  }

  function list(toolId, page) {
    const p = Number.isSafeInteger(page) && page >= 1 ? Math.min(page, MAX_PAGE) : 1;
    const total = visibleStats(toolId).count;
    const items = q.page.all(toolId, PAGE_SIZE, (p - 1) * PAGE_SIZE).map(r => ({
      id: r.id, nickname: r.nickname, stars: r.stars, comment: r.comment, owner_reply: r.owner_reply, created: r.created,
    }));
    return { items, page: p, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)), total };
  }

  const active = row => Boolean(row) && (row.until === null || row.until === undefined || Number(row.until) > now());
  const isBanned = banKey => active(q.ban.get(banKey));
  // A banned author who moves to another address keeps their browser token: any review that
  // token wrote under a banned address key still binds it.
  const isBannedVisitor = (banKey, tokenHash) => isBanned(banKey) || (Boolean(tokenHash) && Boolean(q.tokenBan.get(tokenHash, now())));

  /** The address/token quota. `others` = this visitor's rows that are not the one being edited. */
  function overLimit(a, matchedIds, t) {
    const others = q.recent.all(a.banKey, a.tokenHash, t - DAY).filter(r => !matchedIds.has(r.id));
    const hour = others.filter(r => r.updated > t - HOUR).sort((x, y) => x.updated - y.updated);
    if (hour.length + 1 > LIMIT_HOUR) return { error: 'rate_hour', retryAfterSec: Math.ceil((hour[hour.length - LIMIT_HOUR].updated + HOUR - t) / 1000) };
    const day = others.sort((x, y) => x.updated - y.updated);
    if (day.length + 1 > LIMIT_DAY) return { error: 'rate_day', retryAfterSec: Math.ceil((day[day.length - LIMIT_DAY].updated + DAY - t) / 1000) };
    return null;
  }

  /** The network caps for a NEW review. */
  function overNetwork(a, t) {
    if (!a.netKey) return null;
    if (q.netTool.get(a.toolId, a.netKey).n >= NET_PER_TOOL) return { error: 'network_tool' };
    const day = q.netDay.all(a.netKey, t - DAY);
    if (day.length >= NET_PER_DAY) return { error: 'network_day', retryAfterSec: Math.ceil((day[day.length - NET_PER_DAY].created + DAY - t) / 1000) };
    return null;
  }

  const refusal = d => ({ ok: false, error: d.error, ...(d.retryAfterSec ? { retryAfterSec: d.retryAfterSec } : {}) });

  /** Every refusal a submission can meet, without writing: { error, … } or { mine } (the row to edit, or null). */
  function decide(a, t) {
    const mine = q.byToken.get(a.toolId, a.tokenHash) || null;
    if (mine && mine.status === 'deleted') return { error: 'review_removed' };
    if (!mine) {
      const theirs = q.byVoter.get(a.toolId, a.voterKey);
      if (theirs) return { error: theirs.status === 'deleted' ? 'review_removed' : 'network_has_review' };
    }
    const limit = overLimit(a, new Set(mine ? [mine.id] : []), t);
    if (limit) return limit;
    const hash = textHash(a.value.comment);
    if (hash && q.sameText.all(hash, t - DAY).some(r => !mine || r.id !== mine.id)) return { error: 'duplicate_text' };
    if (!mine) return overNetwork(a, t) || { mine };
    return { mine };
  }

  function submitTx(a) {
    const t = now();
    const d = decide(a, t);
    if (d.error) return refusal(d);
    const { stars, comment, nickname } = a.value;
    const hash = textHash(comment);
    if (!d.mine) {
      const r = q.insert.run(a.toolId, a.voterKey, a.tokenHash, a.banKey, a.netKey || '', stars, comment, hash, nickname, t, t);
      return { ok: true, replaced: false, id: Number(r.lastInsertRowid), created: t };
    }
    const keep = d.mine;
    const same = comment === keep.comment;
    if (!same) q.delReports.run(keep.id);
    q.update.run(stars, comment, hash, nickname, same ? keep.report_count : 0, same ? keep.approved : 0, t, keep.id);
    return { ok: true, replaced: true, id: keep.id, created: keep.created };
  }

  const submit = a => tx(() => submitTx(a));
  const precheck = a => { const d = decide(a, now()); return d.error ? refusal(d) : { ok: true }; };

  /** The review a report is about, or the reason it cannot be reported. */
  function target({ toolId, reviewId, reporterKey, tokenHash }) {
    const r = Number.isSafeInteger(reviewId) ? q.one.get(reviewId) : null;
    if (!r || r.tool_id !== toolId || r.status !== 'visible') return { error: 'not_found' };
    if (r.voter_key === reporterKey || (tokenHash && r.browser_token_hash === tokenHash)) return { error: 'own_review' };
    return { r };
  }
  const canReport = a => { const t = target(a); return t.error ? { ok: false, error: t.error } : { ok: true }; };

  function report(a) {
    return tx(() => {
      const found = target(a);
      if (found.error) return { ok: false, error: found.error };
      const r = found.r;
      const t = now();
      const counts = q.reporterCounted.get(a.banKey, t - DAY).n < REPORTER_COUNTED_PER_DAY ? 1 : 0;
      if (q.addReport.run(r.id, a.reporterKey, a.banKey, a.netKey || '', counts, t).changes === 0) return { ok: true, duplicate: true };
      q.setReports.run(q.countReports.get(r.id).n, r.id);
      const hide = counts === 1 && !r.approved && q.networks.get(r.id).n >= REPORT_HIDE_AT && q.autoHides.get(t - DAY).n < AUTO_HIDES_PER_DAY;
      if (hide) q.autoHide.run(t, r.id);
      return { ok: true, hidden: hide };
    });
  }

  return { summary, list, isBanned, isBannedVisitor, precheck, submit, canReport, report };
}

module.exports = {
  makeReviewStore, LIMIT_HOUR, LIMIT_DAY, NET_PER_TOOL, NET_PER_DAY, PAGE_SIZE, SUMMARY_MIN_COUNT,
  REPORT_HIDE_AT, REPORTER_COUNTED_PER_DAY, AUTO_HIDES_PER_DAY,
};
