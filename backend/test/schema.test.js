'use strict';

// db/schema.js — WAL + busy_timeout at open, versioned migrations on PRAGMA user_version.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../db/schema');

const LATEST = schema.MIGRATIONS.length;
const NEW_TABLES = ['tool_state', 'admin_user', 'admin_session', 'admin_audit', 'admin_settings', 'login_failures'];
const tables = db => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name).sort();
const columns = (db, t) => db.prepare(`PRAGMA table_info(${t})`).all().map(r => r.name);

function tmpDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-schema-'));
  try { return fn(path.join(dir, 'tools.db')); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('schema migrations', () => {
  test('migration 1 creates exactly the planned tables and columns', () => {
    const db = new DatabaseSync(':memory:');
    assert.equal(schema.userVersion(db), 0);
    assert.equal(schema.migrate(db, schema.MIGRATIONS.slice(0, 1)), 1);
    assert.deepEqual(tables(db), [...NEW_TABLES].sort());
    assert.deepEqual(columns(db, 'tool_state'), ['tool_id', 'state', 'message', 'until', 'redirect_to', 'updated', 'updated_by']);
    assert.deepEqual(columns(db, 'admin_user'), ['id', 'pass_hash', 'updated']);
    assert.deepEqual(columns(db, 'admin_session'), ['id_hash', 'created', 'last_active', 'ip', 'ua']);
    assert.deepEqual(columns(db, 'admin_audit'), ['id', 'ts', 'action', 'target', 'before_json', 'after_json', 'ip']);
    assert.deepEqual(columns(db, 'admin_settings'), ['key', 'value_json']);
    assert.deepEqual(columns(db, 'login_failures'), ['ip', 'rate_key', 'ts']);
    db.close();
  });

  test('migration 2 adds tool_state.maintenance_since and keeps existing rows', () => {
    const db = new DatabaseSync(':memory:');
    schema.migrate(db, schema.MIGRATIONS.slice(0, 1));
    db.prepare("INSERT INTO tool_state (tool_id, state, updated) VALUES ('old', 'paused', 5)").run();
    assert.equal(schema.migrate(db, schema.MIGRATIONS.slice(0, 2)), 2);
    assert.deepEqual(columns(db, 'tool_state'), ['tool_id', 'state', 'message', 'until', 'redirect_to', 'updated', 'updated_by', 'maintenance_since']);
    assert.deepEqual({ ...db.prepare("SELECT state, maintenance_since AS s FROM tool_state WHERE tool_id = 'old'").get() }, { state: 'paused', s: null });
    db.close();
  });

  test('migration 3 adds the review tables on top of version 2 and keeps its rows', () => {
    const db = new DatabaseSync(':memory:');
    schema.migrate(db, schema.MIGRATIONS.slice(0, 2));
    db.prepare("INSERT INTO tool_state (tool_id, state, updated) VALUES ('old', 'paused', 5)").run();
    assert.equal(schema.migrate(db, schema.MIGRATIONS.slice(0, 3)), 3);
    assert.deepEqual(tables(db), [...NEW_TABLES, 'reviews', 'review_reports', 'bans'].sort());
    assert.deepEqual(columns(db, 'reviews'), ['id', 'tool_id', 'voter_key', 'browser_token_hash', 'ban_key', 'stars', 'comment',
      'text_hash', 'nickname', 'status', 'report_count', 'owner_reply', 'created', 'updated']);
    assert.deepEqual(columns(db, 'review_reports'), ['review_id', 'reporter_key', 'ts']);
    assert.deepEqual(columns(db, 'bans'), ['ban_key', 'reason', 'until', 'created']);
    assert.equal(db.prepare("SELECT state FROM tool_state WHERE tool_id = 'old'").get().state, 'paused');
    db.close();
  });

  test('migration 4 adds the abuse-control columns and keeps the review rows', () => {
    const db = new DatabaseSync(':memory:');
    schema.migrate(db, schema.MIGRATIONS.slice(0, 3));
    db.prepare("INSERT INTO reviews (tool_id, voter_key, browser_token_hash, ban_key, stars, created, updated) VALUES ('ping', 'v', 't', 'b', 4, 1, 1)").run();
    db.prepare("INSERT INTO review_reports (review_id, reporter_key, ts) VALUES (1, 'r', 1)").run();
    assert.equal(schema.migrate(db, schema.MIGRATIONS.slice(0, 4)), 4);
    assert.deepEqual(columns(db, 'reviews').slice(14), ['net_key', 'approved', 'auto_hidden_at']);
    assert.deepEqual(columns(db, 'review_reports').slice(3), ['ban_key', 'net_key', 'counts']);
    assert.deepEqual({ ...db.prepare('SELECT net_key, approved, auto_hidden_at FROM reviews').get() }, { net_key: '', approved: 0, auto_hidden_at: null });
    assert.deepEqual({ ...db.prepare('SELECT ban_key, net_key, counts FROM review_reports').get() }, { ban_key: '', net_key: '', counts: 1 });
    db.close();
  });

  test('migration 5 adds feedback.read_at to a feedback table the public server made, keeping its rows', () => {
    const db = new DatabaseSync(':memory:');
    schema.migrate(db, schema.MIGRATIONS.slice(0, 4));
    db.exec("CREATE TABLE feedback (id TEXT PRIMARY KEY, page TEXT DEFAULT '', message TEXT NOT NULL, ip TEXT DEFAULT '', created TEXT DEFAULT (datetime('now')))");
    db.prepare("INSERT INTO feedback (id, page, message, ip) VALUES ('a1', '/x', 'an old message', '203.0.113.9')").run();
    assert.equal(schema.migrate(db, schema.MIGRATIONS.slice(0, 5)), 5);
    assert.deepEqual(columns(db, 'feedback'), ['id', 'page', 'message', 'ip', 'created', 'read_at']);
    assert.deepEqual({ ...db.prepare('SELECT message, ip, read_at FROM feedback').get() }, { message: 'an old message', ip: '203.0.113.9', read_at: null });
    db.close();
  });

  test('migration 5 also works on a fresh database where the public server has not run yet', () => {
    const db = new DatabaseSync(':memory:');
    schema.migrate(db);
    assert.deepEqual(columns(db, 'feedback'), ['id', 'page', 'message', 'ip', 'created', 'read_at']);
    db.exec("CREATE TABLE IF NOT EXISTS feedback (id TEXT PRIMARY KEY, page TEXT DEFAULT '', message TEXT NOT NULL, ip TEXT DEFAULT '', created TEXT DEFAULT (datetime('now')))");   // the public server's own statement stays a no-op
    assert.ok(columns(db, 'feedback').includes('read_at'));
    db.close();
  });

  test('migration 6 creates tool_views_daily with one row per tool per day', () => {
    const db = new DatabaseSync(':memory:');
    schema.migrate(db);
    assert.deepEqual(columns(db, 'tool_views_daily'), ['tool_id', 'day', 'count']);
    db.prepare("INSERT INTO tool_views_daily (tool_id, day, count) VALUES ('ping', 86400000, 1)").run();
    assert.throws(() => db.prepare("INSERT INTO tool_views_daily (tool_id, day, count) VALUES ('ping', 86400000, 1)").run(), /UNIQUE|PRIMARY/);
    db.close();
  });

  test('migration 7 adds the takedown tombstones and keeps the existing login failures (not cleared)', () => {
    const db = new DatabaseSync(':memory:');
    assert.equal(schema.migrate(db, schema.MIGRATIONS.slice(0, 6)), 6);
    db.prepare("INSERT INTO login_failures (ip, rate_key, ts) VALUES ('203.0.113.1', '203.0.113.1', 5)").run();
    assert.equal(schema.migrate(db, schema.MIGRATIONS.slice(0, 7)), 7);
    assert.deepEqual(columns(db, 'share_takedowns'), ['kind', 'code', 'ts']);
    assert.deepEqual(columns(db, 'login_failures'), ['ip', 'rate_key', 'ts', 'cleared']);
    assert.equal(db.prepare('SELECT cleared FROM login_failures').get().cleared, 0, 'an old row still counts toward a lock');
    db.prepare("INSERT INTO share_takedowns (kind, code, ts) VALUES ('short', 'promo2026', 1)").run();
    db.prepare("INSERT INTO share_takedowns (kind, code, ts) VALUES ('paste', 'promo2026', 1)").run();
    assert.throws(() => db.prepare("INSERT INTO share_takedowns (kind, code, ts) VALUES ('short', 'promo2026', 2)").run(), /UNIQUE|PRIMARY/);
    db.close();
  });

  test('migration 8 adds the YouTube tables with their constraints', () => {
    const db = new DatabaseSync(':memory:');
    assert.equal(schema.migrate(db, schema.MIGRATIONS.slice(0, 7)), 7);
    assert.equal(schema.migrate(db), 8);
    assert.deepEqual(columns(db, 'yt_codes'), ['id', 'code_hash', 'hint', 'label', 'total', 'used', 'enabled', 'expires', 'created', 'last_used']);
    assert.deepEqual(columns(db, 'yt_jobs'), ['id', 'code_id', 'who_key', 'video_id', 'spec_json', 'cache_key', 'state', 'engine', 'lease',
      'attempts', 'claimed_at', 'heartbeat_at', 'phase', 'progress', 'upload_json', 'title', 'ext', 'size', 'error_code', 'error_msg',
      'charged', 'refunded', 'created', 'updated', 'expires']);
    assert.deepEqual(columns(db, 'yt_cache'), ['key', 'video_id', 'spec_json', 'ext', 'size', 'title', 'created', 'last_used', 'hits', 'pinned_until']);
    assert.deepEqual(columns(db, 'yt_worker'), ['id', 'key_hash', 'rotated', 'last_seen', 'info_json', 'last_ip']);
    const code = (hash, total) => db.prepare('INSERT INTO yt_codes (code_hash, hint, total, created) VALUES (?, ?, ?, 1)').run(hash, 'ABCD', total);
    code('h1', 5);
    assert.throws(() => code('h1', 5), /UNIQUE/);
    assert.throws(() => code('h2', 0), /CHECK/);
    assert.throws(() => code('h3', 10001), /CHECK/);
    assert.throws(() => db.prepare('UPDATE yt_codes SET used = -1').run(), /CHECK/);
    db.prepare('INSERT INTO yt_worker (id) VALUES (1)').run();
    assert.throws(() => db.prepare('INSERT INTO yt_worker (id) VALUES (2)').run(), /CHECK/);
    db.close();
  });

  test('a review is unique per (tool, voter), its stars and status are constrained', () => {
    const db = new DatabaseSync(':memory:');
    schema.migrate(db);
    const ins = (tool, voter, stars = 5, status = 'visible') => db.prepare(
      "INSERT INTO reviews (tool_id, voter_key, browser_token_hash, ban_key, stars, status, created, updated) VALUES (?, ?, 't', 'b', ?, ?, 1, 1)").run(tool, voter, stars, status);
    ins('ping', 'v1');
    ins('dns-lookup', 'v1');
    assert.throws(() => ins('ping', 'v1'), /UNIQUE/);
    assert.throws(() => ins('ping', 'v2', 6), /CHECK/);
    assert.throws(() => ins('ping', 'v3', 0), /CHECK/);
    assert.throws(() => ins('ping', 'v4', 3, 'gone'), /CHECK/);
    db.prepare("INSERT INTO review_reports (review_id, reporter_key, ts) VALUES (1, 'r', 1)").run();
    assert.throws(() => db.prepare("INSERT INTO review_reports (review_id, reporter_key, ts) VALUES (1, 'r', 2)").run(), /UNIQUE/);
    db.prepare("INSERT INTO bans (ban_key, created) VALUES ('k', 1)").run();
    assert.throws(() => db.prepare("INSERT INTO bans (ban_key, created) VALUES ('k', 2)").run(), /UNIQUE|PRIMARY/);
    db.close();
  });

  test('running it again is a no-op', () => {
    const db = new DatabaseSync(':memory:');
    schema.migrate(db);
    db.prepare("INSERT INTO admin_settings (key, value_json) VALUES ('k', '1')").run();
    assert.equal(schema.migrate(db), LATEST);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM admin_settings').get().n, 1);
    db.close();
  });

  test('legacy tables and their rows are left alone', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE tool_views (tool_id TEXT PRIMARY KEY, count INTEGER DEFAULT 0, updated TEXT DEFAULT (datetime('now')));
             CREATE TABLE feedback (id TEXT PRIMARY KEY, page TEXT DEFAULT '', message TEXT NOT NULL, ip TEXT DEFAULT '', created TEXT DEFAULT (datetime('now')));
             INSERT INTO tool_views (tool_id, count) VALUES ('pomodoro', 42);
             INSERT INTO feedback (id, message, ip) VALUES ('f1', 'hello', '203.0.113.5');`);
    const before = columns(db, 'tool_views').join() + '|' + columns(db, 'feedback').join();
    schema.migrate(db);
    // Only feedback.read_at (migration 5) is added; no legacy column changes or goes.
    assert.equal(columns(db, 'tool_views').join() + '|' + columns(db, 'feedback').join(), before + ',read_at');
    assert.equal(db.prepare("SELECT count FROM tool_views WHERE tool_id = 'pomodoro'").get().count, 42);
    assert.equal(db.prepare("SELECT ip FROM feedback WHERE id = 'f1'").get().ip, '203.0.113.5');
    db.close();
  });

  test('admin_user holds one row only', () => {
    const db = new DatabaseSync(':memory:');
    schema.migrate(db);
    db.prepare('INSERT INTO admin_user (id, pass_hash, updated) VALUES (1, ?, 1)').run('h');
    assert.throws(() => db.prepare('INSERT INTO admin_user (id, pass_hash, updated) VALUES (2, ?, 1)').run('h2'), /CHECK/);
    assert.throws(() => db.prepare('INSERT INTO admin_user (id, pass_hash, updated) VALUES (1, ?, 1)').run('h3'), /UNIQUE|PRIMARY/);
    db.close();
  });

  test('a failing migration rolls back whole and leaves the version alone', () => {
    const db = new DatabaseSync(':memory:');
    const bad = [{ version: 1, sql: 'CREATE TABLE half (a INTEGER); CREATE TABLE half (b INTEGER);' }];
    assert.throws(() => schema.migrate(db, bad), /already exists/);
    assert.equal(schema.userVersion(db), 0);
    assert.deepEqual(tables(db), []);
    assert.equal(schema.migrate(db), LATEST, 'the real migrations still apply afterwards');
    db.close();
  });

  test('later migrations apply in order on top of an earlier version', () => {
    const db = new DatabaseSync(':memory:');
    schema.migrate(db);
    const more = [...schema.MIGRATIONS, { version: LATEST + 1, sql: 'ALTER TABLE tool_state ADD COLUMN note TEXT' }];
    assert.equal(schema.migrate(db, more), LATEST + 1);
    assert.ok(columns(db, 'tool_state').includes('note'));
    assert.equal(schema.migrate(db, more), LATEST + 1);
    db.close();
  });

  test('a database newer than the code is left alone', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA user_version = 99');
    assert.equal(schema.migrate(db), 99);
    assert.deepEqual(tables(db), []);
    db.close();
  });
});

describe('schema init on a file database', () => {
  test('switches to WAL, sets busy_timeout 5000, migrates', () => tmpDb(file => {
    const db = new DatabaseSync(file);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete', 'node:sqlite default before init');
    const r = schema.init(db);
    assert.deepEqual(r, { journalMode: 'wal', version: LATEST });
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
    db.close();
    const again = new DatabaseSync(file);
    assert.equal(again.prepare('PRAGMA journal_mode').get().journal_mode, 'wal', 'WAL is persistent in the file');
    again.close();
  }));

  test('two connections initialising the same file both end at the latest version', () => tmpDb(file => {
    const a = new DatabaseSync(file), b = new DatabaseSync(file);
    assert.equal(schema.init(a).version, LATEST);
    assert.equal(schema.init(b).version, LATEST);
    a.prepare("INSERT INTO admin_settings (key, value_json) VALUES ('x', '2')").run();
    assert.equal(b.prepare("SELECT value_json AS v FROM admin_settings WHERE key = 'x'").get().v, '2');
    a.close(); b.close();
  }));

  test(':memory: reports the mode SQLite granted instead of failing', () => {
    const db = new DatabaseSync(':memory:');
    assert.equal(schema.init(db).journalMode, 'memory');
    db.close();
  });
});
