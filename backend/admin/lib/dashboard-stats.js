'use strict';

// Everything the dashboard shows except the health probes (lib/health-probes.js): read-only
// queries over tools.db, the tool states and two directory sizes.
//
//   const dash = makeDashboard({ db, toolState, dbPath, uploadsDir, now });
//   dash.stats() → {
//     now, totals: { tools, nonLive, views, views30, reviews: {visible, hidden, deleted}, feedbackUnread,
//                    shortUrls, pastes, files, bans },
//     views: { days: [unix ms of each UTC day, oldest first, 30 of them], site: [count per day],
//              tools: [{ id, name, total, perDay: [30 counts] }] }       the 20 most viewed over those days
//     ratings: { visible, avg, dist: {1..5}, tools: [{ id, name, count, avg }] }   avg only once a tool has
//              >= 5 visible ratings, as on the public page (null below that); the 10 most reviewed tools
//     pending: { reported, autoHidden, feedbackUnread, abuseReports, items: [{ id, tool, stars, reports, status, comment }] }
//     nonLive: [{ id, name, state, until, expired, draft }]
//     uploads: { bytes, files, truncated, tracked }   the uploads directory, walked (cached for a minute)
//     database: { bytes, wal }                        tools.db and its -wal file on disk
//   }
// Day buckets are UTC midnights (tool_views_daily.day). A missing table or file reads as zero:
// the dashboard must open on a fresh install.

const fs = require('fs');
const path = require('path');

const DAY_MS = 86_400_000;
const DAYS = 30;
const TOP_VIEWS = 20;
const TOP_RATED = 10;
const MIN_FOR_AVERAGE = 5;
const WALK_MAX_ENTRIES = 100_000;
const WALK_CACHE_MS = 60_000;

function safe(fn, fallback) {
  try { return fn(); } catch { return fallback; }
}

/** Total size and file count under dir, symlinks not followed, at most WALK_MAX_ENTRIES entries. */
function walk(dir) {
  const out = { bytes: 0, files: 0, truncated: false };
  const stack = [dir];
  let seen = 0;
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (++seen > WALK_MAX_ENTRIES) { out.truncated = true; return out; }
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) {
        try { out.bytes += fs.statSync(p).size; out.files++; } catch { /* removed while walking */ }
      }
    }
  }
  return out;
}

function makeDashboard({ db, toolState, dbPath = null, uploadsDir = null, now = Date.now }) {
  let walked = null;
  let walkedAt = -Infinity;

  const nameOf = id => {
    const t = toolState.registry().get(id);
    return t ? t.name : id;
  };
  const count = (sql, ...a) => Number(safe(() => db.prepare(sql).get(...a).n, 0)) || 0;

  function viewsBlock(t) {
    const start = Math.floor(t / DAY_MS) * DAY_MS - (DAYS - 1) * DAY_MS;
    const days = Array.from({ length: DAYS }, (_, i) => start + i * DAY_MS);
    const idx = d => Math.round((d - start) / DAY_MS);
    const site = new Array(DAYS).fill(0);
    let top = [];
    safe(() => {
      for (const r of db.prepare('SELECT day, SUM(count) AS n FROM tool_views_daily WHERE day >= ? GROUP BY day').all(start)) {
        const i = idx(Number(r.day));
        if (i >= 0 && i < DAYS) site[i] = Number(r.n);
      }
      top = db.prepare('SELECT tool_id, SUM(count) AS n FROM tool_views_daily WHERE day >= ? GROUP BY tool_id ORDER BY n DESC, tool_id LIMIT ?').all(start, TOP_VIEWS)
        .map(r => ({ id: r.tool_id, name: nameOf(r.tool_id), total: Number(r.n), perDay: new Array(DAYS).fill(0) }));
      const byId = new Map(top.map(x => [x.id, x]));
      for (const r of db.prepare('SELECT tool_id, day, count FROM tool_views_daily WHERE day >= ?').all(start)) {
        const x = byId.get(r.tool_id);
        const i = idx(Number(r.day));
        if (x && i >= 0 && i < DAYS) x.perDay[i] = Number(r.count);
      }
    }, null);
    return { days, site, tools: top };
  }

  function ratingsBlock() {
    const dist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let visible = 0;
    let sum = 0;
    safe(() => {
      for (const r of db.prepare("SELECT stars, COUNT(*) AS n FROM reviews WHERE status = 'visible' GROUP BY stars").all()) {
        dist[r.stars] = Number(r.n);
        visible += Number(r.n);
        sum += Number(r.stars) * Number(r.n);
      }
    }, null);
    const tools = safe(() => db.prepare("SELECT tool_id, COUNT(*) AS n, AVG(stars) AS a FROM reviews WHERE status = 'visible' GROUP BY tool_id ORDER BY n DESC, tool_id LIMIT ?").all(TOP_RATED)
      .map(r => ({ id: r.tool_id, name: nameOf(r.tool_id), count: Number(r.n), avg: Number(r.n) >= MIN_FOR_AVERAGE ? Math.round(Number(r.a) * 10) / 10 : null })), []);
    return { visible, avg: visible >= MIN_FOR_AVERAGE ? Math.round((sum / visible) * 10) / 10 : null, dist, tools };
  }

  function pendingBlock() {
    const items = safe(() => db.prepare(`SELECT id, tool_id, stars, report_count, status, comment FROM reviews
      WHERE (status = 'visible' AND report_count > 0) OR (status = 'hidden' AND auto_hidden_at IS NOT NULL AND approved = 0)
      ORDER BY report_count DESC, id DESC LIMIT 5`).all()
      .map(r => ({ id: r.id, tool: r.tool_id, stars: r.stars, reports: r.report_count, status: r.status, comment: String(r.comment || '').slice(0, 120) })), []);
    return {
      reported: count("SELECT COUNT(*) AS n FROM reviews WHERE status = 'visible' AND report_count > 0"),
      autoHidden: count("SELECT COUNT(*) AS n FROM reviews WHERE status = 'hidden' AND auto_hidden_at IS NOT NULL AND approved = 0"),
      feedbackUnread: count('SELECT COUNT(*) AS n FROM feedback WHERE read_at IS NULL'),
      abuseReports: count("SELECT COUNT(*) AS n FROM feedback WHERE read_at IS NULL AND message LIKE 'Report abuse:%'"),
      items,
    };
  }

  function nonLiveBlock() {
    const out = [];
    for (const [id, s] of toolState.nonLive({ fresh: true })) {
      out.push({ id, name: nameOf(id), state: s.state, until: s.until ?? null, expired: Boolean(s.expired), draft: Boolean(s.draft) });
    }
    return out.sort((a, b) => a.state.localeCompare(b.state) || a.id.localeCompare(b.id));
  }

  function uploadsBlock(t) {
    if (!uploadsDir) return { bytes: 0, files: 0, truncated: false, tracked: 0 };
    if (!walked || t < walkedAt || t - walkedAt > WALK_CACHE_MS) { walked = walk(uploadsDir); walkedAt = t; }
    return { ...walked, tracked: count('SELECT COALESCE(SUM(file_size), 0) AS n FROM file_shares') };
  }

  const size = p => safe(() => fs.statSync(p).size, 0);

  function stats() {
    const t = now();
    const views = viewsBlock(t);
    const reg = toolState.registry();
    const nonLive = nonLiveBlock();
    return {
      now: t,
      totals: {
        tools: [...reg.values()].filter(x => x.release !== 'draft').length,
        nonLive: nonLive.length,
        views: count('SELECT COALESCE(SUM(count), 0) AS n FROM tool_views'),
        views30: views.site.reduce((a, b) => a + b, 0),
        reviews: {
          visible: count("SELECT COUNT(*) AS n FROM reviews WHERE status = 'visible'"),
          hidden: count("SELECT COUNT(*) AS n FROM reviews WHERE status = 'hidden'"),
          deleted: count("SELECT COUNT(*) AS n FROM reviews WHERE status = 'deleted'"),
        },
        feedbackUnread: count('SELECT COUNT(*) AS n FROM feedback WHERE read_at IS NULL'),
        shortUrls: count('SELECT COUNT(*) AS n FROM short_urls'),
        pastes: count('SELECT COUNT(*) AS n FROM pastes'),
        files: count('SELECT COUNT(*) AS n FROM file_shares'),
        bans: count('SELECT COUNT(*) AS n FROM bans WHERE until IS NULL OR until > ?', t),
      },
      views,
      ratings: ratingsBlock(),
      pending: pendingBlock(),
      nonLive,
      uploads: uploadsBlock(t),
      database: dbPath ? { bytes: size(dbPath), wal: size(`${dbPath}-wal`) } : { bytes: 0, wal: 0 },
    };
  }

  return { stats };
}

module.exports = { makeDashboard, walk, DAYS, TOP_VIEWS };
