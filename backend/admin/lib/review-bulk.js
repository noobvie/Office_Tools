'use strict';

// Acting on EVERY review a filter matches, in one statement per kind of change (the moderator's
// clean-up tool for a spam or fake-review wave; routes/reviews-bulk.js is the HTTP side).
//
//   const bulk = makeBulk(db, { now, where });          // where: lib/review-moderation.js `where`
//   bulk.preview(filter, action)  → { matched, affected, authors, networks, byStatus, byTool, needsConfirm, phrase }
//   bulk.run(filter, action, opts) → { affected, ...detail, audit }   inside the caller's transaction
//   bulk.resetTool(tool)           → the same, erasing every review of one tool
//
// Actions and what `affected` counts:
//   hide     visible rows → hidden
//   unhide   hidden or deleted rows, and visible ones with reports → visible and approved, reports cleared
//   delete   rows not yet deleted → tombstones (their authors stay blocked)
//   erase    every matching row, with its reports, gone for good (the authors may post again)
//   ban      the distinct authors of the matching rows (opts.days, opts.reason; opts.hideAll also hides
//            every visible review each of them has)
//
// A filter must name at least one condition: "everything" is never a filter. More than MAX_AFFECTED rows
// is refused (narrow the filter); more than CONFIRM_ABOVE needs the operator to type `phrase`, e.g.
// "ERASE 137", which the HTTP layer checks against the count it computes again at that moment.
//
// The audit detail returned in `audit` is what lets the log answer "what did that clean-up touch": the
// filter, the counts, a per-tool breakdown, up to SAMPLE_ROWS short excerpts and, for up to MAX_IDS rows,
// their ids (only the id range beyond that). One audit row for the whole operation, not one per review.

const DAY = 86_400_000;
const MAX_AFFECTED = 10_000;
const CONFIRM_ABOVE = 20;
const SAMPLE_ROWS = 25;
const MAX_IDS = 300;
const MAX_DAYS = 3650;
const ACTIONS = ['hide', 'unhide', 'delete', 'erase', 'ban'];

// The extra condition that selects the rows an action would change.
const EXTRA = {
  hide: "status = 'visible'",
  unhide: "(status != 'visible' OR report_count > 0)",
  delete: "status != 'deleted'",
  erase: '1=1',
  ban: "ban_key != ''",
};

const excerpt = (s, n) => (s && s.length > n ? `${s.slice(0, n)}…` : s || '');
const short = k => String(k || '').slice(0, 12);

function makeBulk(db, { now = Date.now, where }) {
  function conds(filter, action) {
    const w = where(filter);
    return { sql: `${w.sql} AND ${EXTRA[action]}`, args: w.args, filterSql: w.sql, filterArgs: w.args };
  }
  const one = (sql, args) => db.prepare(sql).get(...args);
  const all = (sql, args) => db.prepare(sql).all(...args);

  function preview(filter, action) {
    if (!ACTIONS.includes(action)) return { error: 'bad_action' };
    const c = conds(filter, action);
    const total = one(`SELECT COUNT(*) AS n FROM reviews WHERE ${c.filterSql}`, c.filterArgs).n;
    const hit = one(`SELECT COUNT(*) AS n, COUNT(DISTINCT ban_key) AS authors, COUNT(DISTINCT net_key) AS nets FROM reviews WHERE ${c.sql}`, c.args);
    const affected = action === 'ban' ? hit.authors : hit.n;
    const byStatus = Object.fromEntries(all(`SELECT status, COUNT(*) AS n FROM reviews WHERE ${c.filterSql} GROUP BY status`, c.filterArgs).map(r => [r.status, r.n]));
    const byTool = all(`SELECT tool_id AS tool, COUNT(*) AS n FROM reviews WHERE ${c.filterSql} GROUP BY tool_id ORDER BY n DESC, tool_id LIMIT 10`, c.filterArgs);
    return {
      matched: total, affected, authors: hit.authors, networks: hit.nets, byStatus, byTool,
      needsConfirm: affected > CONFIRM_ABOVE, phrase: `${action.toUpperCase()} ${affected}`, tooMany: hit.n > MAX_AFFECTED,
    };
  }

  /** What the audit row keeps of the rows about to change. */
  function describe(c, filter, action, affected) {
    const rows = all(`SELECT id, tool_id, stars, nickname, comment, status, ban_key FROM reviews WHERE ${c.sql} ORDER BY id LIMIT ${MAX_IDS}`, c.args);
    const range = one(`SELECT MIN(id) AS lo, MAX(id) AS hi FROM reviews WHERE ${c.sql}`, c.args);
    const byTool = all(`SELECT tool_id AS tool, COUNT(*) AS n FROM reviews WHERE ${c.sql} GROUP BY tool_id ORDER BY n DESC, tool_id LIMIT 20`, c.args);
    return {
      filter, action, affected, byTool,
      ids: rows.length === affected ? rows.map(r => r.id) : undefined,
      idRange: [range.lo, range.hi],
      sample: rows.slice(0, SAMPLE_ROWS).map(r => ({ id: r.id, tool: r.tool_id, stars: r.stars, nickname: excerpt(r.nickname, 30), comment: excerpt(r.comment, 120), status: r.status, author: short(r.ban_key) })),
    };
  }

  function run(filter, action, opts = {}) {
    if (!ACTIONS.includes(action)) return { error: 'bad_action' };
    const c = conds(filter, action);
    const hit = one(`SELECT COUNT(*) AS n, COUNT(DISTINCT ban_key) AS authors FROM reviews WHERE ${c.sql}`, c.args);
    if (hit.n > MAX_AFFECTED) return { error: 'too_many', count: hit.n };
    const affected = action === 'ban' ? hit.authors : hit.n;
    if (action === 'ban') {
      const days = opts.days === undefined ? null : opts.days;
      if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= MAX_DAYS)) return { error: 'bad_days' };
      if (typeof opts.reason === 'string' && [...opts.reason].length > 200) return { error: 'reason_too_long' };
    }
    const audit = describe(c, filter, action, affected);
    if (affected === 0) return { affected, audit };
    const sub = `SELECT id FROM reviews WHERE ${c.sql}`;
    let extra = {};
    if (action === 'hide') db.prepare(`UPDATE reviews SET status = 'hidden' WHERE ${c.sql}`).run(...c.args);
    else if (action === 'delete') db.prepare(`UPDATE reviews SET status = 'deleted' WHERE ${c.sql}`).run(...c.args);
    else if (action === 'unhide') {
      db.prepare(`DELETE FROM review_reports WHERE review_id IN (${sub})`).run(...c.args);
      db.prepare(`UPDATE reviews SET status = 'visible', report_count = 0, approved = 1, auto_hidden_at = NULL WHERE ${c.sql}`).run(...c.args);
    } else if (action === 'erase') {
      db.prepare(`DELETE FROM review_reports WHERE review_id IN (${sub})`).run(...c.args);
      db.prepare(`DELETE FROM reviews WHERE ${c.sql}`).run(...c.args);
    } else {
      const days = opts.days === undefined ? null : opts.days;
      const until = days === null ? null : now() + days * DAY;
      const reason = typeof opts.reason === 'string' ? opts.reason.slice(0, 200) : '';
      const keys = `SELECT DISTINCT ban_key FROM reviews WHERE ${c.sql}`;
      db.prepare(`INSERT INTO bans (ban_key, reason, until, created) SELECT DISTINCT ban_key, ?, ?, ? FROM reviews WHERE ${c.sql}
                  ON CONFLICT(ban_key) DO UPDATE SET reason = excluded.reason, until = excluded.until`).run(reason, until, now(), ...c.args);
      const hidden = opts.hideAll !== true ? 0 : Number(db.prepare(`UPDATE reviews SET status = 'hidden' WHERE status = 'visible' AND ban_key IN (${keys})`).run(...c.args).changes);
      extra = { hidden, days, reason };
    }
    return { affected, ...extra, audit: { ...audit, ...extra } };
  }

  /** Erase every review of one tool (statuses and reports included). */
  const resetTool = tool => run({ tool }, 'erase');

  return { preview, run, resetTool };
}

module.exports = { makeBulk, ACTIONS: ACTIONS.slice(), MAX_AFFECTED, CONFIRM_ABOVE, SAMPLE_ROWS, MAX_IDS };
