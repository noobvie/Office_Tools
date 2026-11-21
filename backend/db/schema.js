'use strict';

// Versioned schema for the tables added after the original inline `CREATE TABLE IF NOT
// EXISTS` block in office-tools-server.js (short_urls, pastes, file_shares, tool_views,
// feedback, temp_inbox, temp_mail). Those stay where they are and are never touched here.
//
// The version lives in SQLite's own `PRAGMA user_version` (0 on a database that has
// never seen this file). MIGRATIONS is append-only: a migration that has shipped is
// never edited, a change is a new entry with the next number.
//
// Time columns hold UNIX MILLISECONDS as INTEGER (compared with Date.now() for lockouts,
// idle timeouts and maintenance windows). The legacy tables' datetime('now') TEXT is not
// reused: it has no timezone and compares as text.
//
// Two processes open this file (the public API and, later, the admin server). Both call
// init() at start; the migration runs in a BEGIN IMMEDIATE transaction and re-reads the
// version after taking the write lock, so whichever starts second sees it already done.

const MIGRATIONS = [
  {
    version: 1,
    sql: `
      -- Per-tool public state. A tool with no row is 'live'. The state vocabulary and
      -- its rules (maintenance needs 'until', retired needs 'redirect_to') are validated
      -- in lib/tool-state.js, not here, so adding a state needs no table rebuild.
      CREATE TABLE IF NOT EXISTS tool_state (
        tool_id     TEXT PRIMARY KEY,
        state       TEXT NOT NULL DEFAULT 'live',
        message     TEXT NOT NULL DEFAULT '',
        until       INTEGER,
        redirect_to TEXT,
        updated     INTEGER NOT NULL DEFAULT 0,
        updated_by  TEXT NOT NULL DEFAULT ''
      );

      -- The single operator account: id is pinned to 1, so a second row cannot exist.
      CREATE TABLE IF NOT EXISTS admin_user (
        id        INTEGER PRIMARY KEY CHECK (id = 1),
        pass_hash TEXT NOT NULL,
        updated   INTEGER NOT NULL
      );

      -- Only sha256(session id) is stored; the id itself lives in the cookie.
      CREATE TABLE IF NOT EXISTS admin_session (
        id_hash     TEXT PRIMARY KEY,
        created     INTEGER NOT NULL,
        last_active INTEGER NOT NULL,
        ip          TEXT NOT NULL DEFAULT '',
        ua          TEXT NOT NULL DEFAULT ''
      );

      -- Security log of operator actions. Full IP by design (it is the operator's own log).
      CREATE TABLE IF NOT EXISTS admin_audit (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        ts          INTEGER NOT NULL,
        action      TEXT NOT NULL,
        target      TEXT NOT NULL DEFAULT '',
        before_json TEXT,
        after_json  TEXT,
        ip          TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_admin_audit_ts ON admin_audit(ts);

      CREATE TABLE IF NOT EXISTS admin_settings (
        key        TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      -- One row per failed admin login. rate_key is the IPv6-/64-folded key (lib/client-ip.js).
      CREATE TABLE IF NOT EXISTS login_failures (
        ip       TEXT NOT NULL,
        rate_key TEXT NOT NULL,
        ts       INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_login_failures_key ON login_failures(rate_key, ts);
      CREATE INDEX IF NOT EXISTS idx_login_failures_ts ON login_failures(ts);
    `,
  },
];

const BUSY_TIMEOUT_MS = 5000;

/** WAL + busy_timeout. Returns the journal mode SQLite actually granted ('wal', or
 *  'memory' for :memory:, or the old mode if the filesystem refuses WAL). */
function applyPragmas(db) {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  return String(db.prepare('PRAGMA journal_mode = WAL').get().journal_mode).toLowerCase();
}

function userVersion(db) { return db.prepare('PRAGMA user_version').get().user_version; }

/** Apply every migration above the stored version, each in its own transaction.
 *  `migrations` is injectable for tests. Returns the resulting version.
 *  A database NEWER than this code (a rollback of the app) is left alone: the
 *  tables are additive, so older code keeps working against them. */
function migrate(db, migrations = MIGRATIONS) {
  for (const m of migrations) {
    if (userVersion(db) >= m.version) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (userVersion(db) < m.version) {          // re-check under the write lock
        db.exec(m.sql);
        db.exec(`PRAGMA user_version = ${Number(m.version)}`);
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    }
  }
  return userVersion(db);
}

/** Call once right after opening the database. */
function init(db) {
  const journalMode = applyPragmas(db);
  return { journalMode, version: migrate(db) };
}

module.exports = { MIGRATIONS, BUSY_TIMEOUT_MS, applyPragmas, migrate, userVersion, init };
