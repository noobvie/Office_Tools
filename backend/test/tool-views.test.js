'use strict';

// lib/tool-views.js: the all-time counter and the per-UTC-day row move together.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../db/schema');
const toolViews = require('../lib/tool-views');

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE tool_views (tool_id TEXT PRIMARY KEY, count INTEGER DEFAULT 0, updated TEXT DEFAULT (datetime(\'now\')))');
  schema.init(db);
  return db;
}

test('bump counts the total and today\'s row, one row per tool per UTC day', () => {
  const db = makeDb();
  toolViews.bump(db, 'ping');
  toolViews.bump(db, 'ping');
  toolViews.bump(db, 'dns-lookup');
  assert.equal(db.prepare("SELECT count FROM tool_views WHERE tool_id = 'ping'").get().count, 2);
  const rows = db.prepare('SELECT tool_id, day, count FROM tool_views_daily ORDER BY tool_id').all();
  assert.deepEqual(rows.map(r => [r.tool_id, r.count]), [['dns-lookup', 1], ['ping', 2]]);
  const today = Math.floor(Date.now() / 86_400_000) * 86_400_000;
  assert.ok(rows.every(r => r.day === today || r.day === today - 86_400_000 || r.day === today + 86_400_000), 'day is a UTC midnight in ms');
  assert.ok(rows.every(r => r.day % 86_400_000 === 0));
  db.close();
});

test('a failure of the daily write rolls the total back too', () => {
  const db = makeDb();
  db.exec('DROP TABLE tool_views_daily');
  assert.throws(() => toolViews.bump(db, 'ping'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tool_views').get().n, 0);
  db.prepare("INSERT INTO tool_views (tool_id, count) VALUES ('x', 1)").run();   // the connection is usable (no stuck transaction)
  db.close();
});
