'use strict';

// Page-view counters: the all-time total per tool (tool_views, behind /api/tools/popular) and
// the per-UTC-day count the admin dashboard charts (tool_views_daily). One transaction, so the
// two never disagree. The caller has already validated the tool id.

// 00:00 UTC of today as unix ms, computed by SQLite so the day matches the row's own clock.
const TODAY_SQL = "(CAST(strftime('%s', 'now') AS INTEGER) / 86400) * 86400000";

function bump(db, tool) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      INSERT INTO tool_views (tool_id, count, updated) VALUES (?, 1, datetime('now'))
      ON CONFLICT(tool_id) DO UPDATE SET count = count + 1, updated = datetime('now')
    `).run(tool);
    db.prepare(`
      INSERT INTO tool_views_daily (tool_id, day, count) VALUES (?, ${TODAY_SQL}, 1)
      ON CONFLICT(tool_id, day) DO UPDATE SET count = count + 1
    `).run(tool);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  }
}

module.exports = { bump };
