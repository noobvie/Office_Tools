'use strict';

// db/schema.js — WAL + busy_timeout at open, versioned migrations on PRAGMA user_version.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../db/schema');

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
    assert.equal(schema.migrate(db), 1);
    assert.deepEqual(tables(db), [...NEW_TABLES].sort());
    assert.deepEqual(columns(db, 'tool_state'), ['tool_id', 'state', 'message', 'until', 'redirect_to', 'updated', 'updated_by']);
    assert.deepEqual(columns(db, 'admin_user'), ['id', 'pass_hash', 'updated']);
    assert.deepEqual(columns(db, 'admin_session'), ['id_hash', 'created', 'last_active', 'ip', 'ua']);
    assert.deepEqual(columns(db, 'admin_audit'), ['id', 'ts', 'action', 'target', 'before_json', 'after_json', 'ip']);
    assert.deepEqual(columns(db, 'admin_settings'), ['key', 'value_json']);
    assert.deepEqual(columns(db, 'login_failures'), ['ip', 'rate_key', 'ts']);
    db.close();
  });

  test('running it again is a no-op', () => {
    const db = new DatabaseSync(':memory:');
    schema.migrate(db);
    db.prepare("INSERT INTO admin_settings (key, value_json) VALUES ('k', '1')").run();
    assert.equal(schema.migrate(db), 1);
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
    assert.equal(columns(db, 'tool_views').join() + '|' + columns(db, 'feedback').join(), before);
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
    assert.equal(schema.migrate(db), 1, 'the real migration still applies afterwards');
    db.close();
  });

  test('later migrations apply in order on top of an earlier version', () => {
    const db = new DatabaseSync(':memory:');
    schema.migrate(db);
    const more = [...schema.MIGRATIONS, { version: 2, sql: 'ALTER TABLE tool_state ADD COLUMN note TEXT' }];
    assert.equal(schema.migrate(db, more), 2);
    assert.ok(columns(db, 'tool_state').includes('note'));
    assert.equal(schema.migrate(db, more), 2);
    db.close();
  });

  test('a database newer than the code is left alone', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA user_version = 9');
    assert.equal(schema.migrate(db), 9);
    assert.deepEqual(tables(db), []);
    db.close();
  });
});

describe('schema init on a file database', () => {
  test('switches to WAL, sets busy_timeout 5000, migrates', () => tmpDb(file => {
    const db = new DatabaseSync(file);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete', 'node:sqlite default before init');
    const r = schema.init(db);
    assert.deepEqual(r, { journalMode: 'wal', version: 1 });
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
    db.close();
    const again = new DatabaseSync(file);
    assert.equal(again.prepare('PRAGMA journal_mode').get().journal_mode, 'wal', 'WAL is persistent in the file');
    again.close();
  }));

  test('two connections initialising the same file both end at version 1', () => tmpDb(file => {
    const a = new DatabaseSync(file), b = new DatabaseSync(file);
    assert.equal(schema.init(a).version, 1);
    assert.equal(schema.init(b).version, 1);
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
