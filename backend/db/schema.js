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
  {
    version: 2,
    sql: `
      -- When the tool's current maintenance stretch began (unix ms). A re-save of maintenance
      -- keeps it, so the 48 h cap counts the whole stretch and not each save; any other
      -- state clears it. NULL on rows saved before this column existed (lib/tool-state.js
      -- then falls back to the row's 'updated').
      ALTER TABLE tool_state ADD COLUMN maintenance_since INTEGER;
    `,
  },
  {
    version: 3,
    sql: `
      -- Public star ratings and comments, one row per (tool, visitor). A visitor is the
      -- keyed hash of their address (voter_key, per tool) OR their browser token: either
      -- matching means the same person, and a new submission replaces the row. No raw
      -- address is stored anywhere here (lib/keyed-hash.js), nor the raw browser token.
      --   ban_key     keyed hash of the address alone, the same value for every tool: what
      --               a ban matches and what the posting limits count. Refreshed to the
      --               address of the latest submission.
      --   text_hash   sha256 of the comment folded to letters and digits, so "the same
      --               text from anyone in 24 h" is an index lookup (lib/review-rules.js).
      --   status      visible | hidden | deleted. Hidden and deleted rows stay as tombstones:
      --               the UNIQUE key keeps their author from posting a fresh visible row.
      --   updated     last write by the author (limits and the 24 h window read it); a
      --               report or a moderator action does not move it.
      CREATE TABLE IF NOT EXISTS reviews (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        tool_id            TEXT NOT NULL,
        voter_key          TEXT NOT NULL,
        browser_token_hash TEXT NOT NULL,
        ban_key            TEXT NOT NULL,
        stars              INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
        comment            TEXT NOT NULL DEFAULT '',
        text_hash          TEXT NOT NULL DEFAULT '',
        nickname           TEXT NOT NULL DEFAULT 'Anonymous',
        status             TEXT NOT NULL DEFAULT 'visible' CHECK (status IN ('visible','hidden','deleted')),
        report_count       INTEGER NOT NULL DEFAULT 0,
        owner_reply        TEXT NOT NULL DEFAULT '',
        created            INTEGER NOT NULL,
        updated            INTEGER NOT NULL,
        UNIQUE (tool_id, voter_key)
      );
      CREATE INDEX IF NOT EXISTS idx_reviews_list  ON reviews(tool_id, status, created);
      CREATE INDEX IF NOT EXISTS idx_reviews_token ON reviews(tool_id, browser_token_hash);
      CREATE INDEX IF NOT EXISTS idx_reviews_ban   ON reviews(ban_key, updated);
      CREATE INDEX IF NOT EXISTS idx_reviews_btok  ON reviews(browser_token_hash, updated);
      CREATE INDEX IF NOT EXISTS idx_reviews_text  ON reviews(text_hash, updated);

      -- One row per (review, reporter). reporter_key is the reporter's voter_key for that
      -- tool, so reporting your own review is detectable and a second report is a no-op.
      CREATE TABLE IF NOT EXISTS review_reports (
        review_id    INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
        reporter_key TEXT NOT NULL,
        ts           INTEGER NOT NULL,
        UNIQUE (review_id, reporter_key)
      );

      -- Banned authors, keyed by reviews.ban_key. until is unix ms; NULL = no expiry.
      CREATE TABLE IF NOT EXISTS bans (
        ban_key TEXT PRIMARY KEY,
        reason  TEXT NOT NULL DEFAULT '',
        until   INTEGER,
        created INTEGER NOT NULL
      );
    `,
  },
  {
    version: 4,
    sql: `
      -- Abuse controls for the public reviews.
      --   reviews.net_key         keyed hash of the author's NETWORK (IPv4 /24, IPv6 /48; lib/keyed-hash.js),
      --                           the same for every tool, set when the row is created and never
      --                           changed: the per-network caps count it. '' on a row older than this column.
      --   reviews.ban_key         from now on also fixed at creation (an edit no longer refreshes it), so a
      --                           ban keeps matching the row an author later edits from another address.
      --   reviews.approved        1 once a moderator restored the review: later reports only flag it,
      --                           they never hide it again. A changed comment clears it.
      --   reviews.auto_hidden_at  when the reports hid it (unix ms), NULL otherwise: the site-wide cap
      --                           on automatic hides counts it.
      --   review_reports.ban_key / net_key   the reporter's address key and network key, so the operator can
      --                           see and ban reporters and the threshold counts distinct networks.
      --   review_reports.counts   1 when the report counts toward auto-hide, 0 once its reporter has used up
      --                           the daily allowance (the report is still stored and shown).
      ALTER TABLE reviews ADD COLUMN net_key TEXT NOT NULL DEFAULT '';
      ALTER TABLE reviews ADD COLUMN approved INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE reviews ADD COLUMN auto_hidden_at INTEGER;
      ALTER TABLE review_reports ADD COLUMN ban_key TEXT NOT NULL DEFAULT '';
      ALTER TABLE review_reports ADD COLUMN net_key TEXT NOT NULL DEFAULT '';
      ALTER TABLE review_reports ADD COLUMN counts INTEGER NOT NULL DEFAULT 1;
      CREATE INDEX IF NOT EXISTS idx_reviews_net     ON reviews(net_key, created);
      CREATE INDEX IF NOT EXISTS idx_reviews_autohid ON reviews(auto_hidden_at);
      CREATE INDEX IF NOT EXISTS idx_reports_ban     ON review_reports(ban_key, ts);
    `,
  },
  {
    version: 5,
    sql: `
      -- The feedback inbox.
      --   feedback.read_at   unix ms the operator marked the message read, NULL = unread.
      -- The public server creates the feedback table itself (office-tools-server.js) after this
      -- runs, with this same definition, so it is created here first: the admin process may open
      -- a fresh database before the public one ever has.
      CREATE TABLE IF NOT EXISTS feedback (
        id      TEXT PRIMARY KEY,
        page    TEXT DEFAULT '',
        message TEXT NOT NULL,
        ip      TEXT DEFAULT '',
        created TEXT DEFAULT (datetime('now'))
      );
      ALTER TABLE feedback ADD COLUMN read_at INTEGER;
    `,
  },
  {
    version: 6,
    sql: `
      -- Page views per tool per UTC day, written next to the all-time tool_views counter
      -- (lib/tool-views.js). day is unix ms of 00:00 UTC, like every other time column.
      CREATE TABLE IF NOT EXISTS tool_views_daily (
        tool_id TEXT    NOT NULL,
        day     INTEGER NOT NULL,
        count   INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tool_id, day)
      );
      CREATE INDEX IF NOT EXISTS idx_tool_views_daily_day ON tool_views_daily(day);
    `,
  },
  {
    version: 7,
    sql: `
      -- Codes the operator took down (kind = 'short' | 'paste' | 'file'). The public create
      -- routes refuse a code listed here, so a link that already circulated cannot be
      -- registered again by the person who made it (lib/shares.js isTakenDown).
      CREATE TABLE IF NOT EXISTS share_takedowns (
        kind TEXT    NOT NULL,
        code TEXT    NOT NULL,
        ts   INTEGER NOT NULL,
        PRIMARY KEY (kind, code)
      );
      -- login_failures.cleared: 1 once the operator unlocked the login (or the owner logged
      -- in). The row stays as the security log; only rows with cleared = 0 count toward a lock.
      ALTER TABLE login_failures ADD COLUMN cleared INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 8,
    sql: `
      -- YouTube download codes. Only a keyed hash of the code is stored (lib/yt-codes.js);
      -- hint is its last 4 characters, for the operator's list.
      CREATE TABLE IF NOT EXISTS yt_codes (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        code_hash TEXT    NOT NULL UNIQUE,
        hint      TEXT    NOT NULL,
        label     TEXT    NOT NULL DEFAULT '',
        total     INTEGER NOT NULL CHECK (total BETWEEN 1 AND 10000),
        used      INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
        enabled   INTEGER NOT NULL DEFAULT 1,
        expires   INTEGER,
        created   INTEGER NOT NULL,
        last_used INTEGER
      );
      -- Download jobs (lib/yt-jobs.js). id is the requester's 128-bit bearer; who_key is a keyed
      -- hash of the visitor's rate key, never an address. Rows are deleted 7 days after they end.
      CREATE TABLE IF NOT EXISTS yt_jobs (
        id           TEXT PRIMARY KEY,
        code_id      INTEGER,
        who_key      TEXT    NOT NULL,
        video_id     TEXT    NOT NULL,
        spec_json    TEXT    NOT NULL,
        cache_key    TEXT    NOT NULL,
        state        TEXT    NOT NULL,
        engine       TEXT,
        lease        TEXT,
        attempts     INTEGER NOT NULL DEFAULT 0,
        claimed_at   INTEGER,
        heartbeat_at INTEGER,
        phase        TEXT,
        progress     INTEGER,
        upload_json  TEXT,
        title        TEXT,
        ext          TEXT,
        size         INTEGER,
        error_code   TEXT,
        error_msg    TEXT,
        charged      INTEGER NOT NULL DEFAULT 0,
        refunded     INTEGER NOT NULL DEFAULT 0,
        created      INTEGER NOT NULL,
        updated      INTEGER NOT NULL,
        expires      INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_yt_jobs_state ON yt_jobs(state, created);
      CREATE INDEX IF NOT EXISTS idx_yt_jobs_who   ON yt_jobs(who_key, state);
      CREATE INDEX IF NOT EXISTS idx_yt_jobs_code  ON yt_jobs(code_id, state);
      -- Finished files, keyed by video id + normalised options (lib/yt-files.js).
      CREATE TABLE IF NOT EXISTS yt_cache (
        key          TEXT    PRIMARY KEY,
        video_id     TEXT    NOT NULL,
        spec_json    TEXT    NOT NULL,
        ext          TEXT    NOT NULL,
        size         INTEGER NOT NULL,
        title        TEXT    NOT NULL DEFAULT '',
        created      INTEGER NOT NULL,
        last_used    INTEGER NOT NULL,
        hits         INTEGER NOT NULL DEFAULT 0,
        pinned_until INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_yt_cache_lru ON yt_cache(last_used);
      -- The single home worker: sha256 of its key, last contact, reported tool versions, and the
      -- address it last called from (shown in the admin so a leaked key in use elsewhere shows).
      CREATE TABLE IF NOT EXISTS yt_worker (
        id        INTEGER PRIMARY KEY CHECK (id = 1),
        key_hash  TEXT,
        rotated   INTEGER,
        last_seen INTEGER,
        info_json TEXT NOT NULL DEFAULT '{}',
        last_ip   TEXT
      );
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
