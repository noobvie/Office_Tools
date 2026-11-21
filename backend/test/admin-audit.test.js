'use strict';

// admin/lib/audit.js — one row per admin write, secrets redacted, bounded sizes.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../db/schema');
const audit = require('../admin/lib/audit');

function freshDb() {
  const db = new DatabaseSync(':memory:');
  schema.migrate(db);
  return db;
}

describe('admin audit', () => {
  test('record writes ts (unix ms), action, target, before/after JSON and the full IP', () => {
    const db = freshDb();
    const id = audit.record(db, {
      action: 'tool.state', target: 'word-counter',
      before: { state: 'live' }, after: { state: 'paused', message: 'back soon' },
      ip: '2001:db8:1:2::77',
    }, 1_800_000_000_000);
    assert.equal(id, 1);
    const r = db.prepare('SELECT * FROM admin_audit').get();
    assert.deepEqual({ ...r }, {
      id: 1, ts: 1_800_000_000_000, action: 'tool.state', target: 'word-counter',
      before_json: '{"state":"live"}', after_json: '{"state":"paused","message":"back soon"}',
      ip: '2001:db8:1:2::77',
    });
  });

  test('ts defaults to Date.now(); absent before/after store NULL', () => {
    const db = freshDb();
    const t0 = Date.now();
    audit.record(db, { action: 'auth.logout' });
    const r = db.prepare('SELECT * FROM admin_audit').get();
    assert.ok(r.ts >= t0 && r.ts <= Date.now());
    assert.equal(r.before_json, null);
    assert.equal(r.after_json, null);
    assert.equal(r.target, '');
  });

  test('credential-looking keys are redacted at any depth', () => {
    const db = freshDb();
    audit.record(db, {
      action: 'auth.password',
      before: { pass_hash: 'scrypt$…' },
      after: { password: 'hunter2hunter2hunter2', nested: { apiKey: 'k', list: [{ secret: 's', ok: 1 }] }, CF_API_TOKEN: 't', Cookie: 'c' },
    });
    const [row] = audit.list(db);
    assert.deepEqual(row.before, { pass_hash: '[redacted]' });
    assert.deepEqual(row.after, {
      password: '[redacted]', nested: { apiKey: '[redacted]', list: [{ secret: '[redacted]', ok: 1 }] },
      CF_API_TOKEN: '[redacted]', Cookie: '[redacted]',
    });
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM admin_audit').all()).includes('hunter2'));
  });

  test('a bad action or target throws instead of writing a partial row', () => {
    const db = freshDb();
    for (const action of [undefined, '', 'Tool.State', 'x y', 'a'.repeat(65), 5]) {
      assert.throws(() => audit.record(db, { action }), /bad action/);
    }
    assert.throws(() => audit.record(db, { action: 'x', target: 5 }), /target/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM admin_audit').get().n, 0);
  });

  test('oversized values are stored as a truncation marker; long target/ip are cut', () => {
    const db = freshDb();
    audit.record(db, { action: 'big', target: 't'.repeat(500), after: { text: 'x'.repeat(50_000) }, ip: '9'.repeat(100) });
    const r = db.prepare('SELECT * FROM admin_audit').get();
    assert.ok(r.after_json.length <= 16 * 1024);
    const parsed = JSON.parse(r.after_json);
    assert.equal(parsed.truncated, true);
    assert.ok(parsed.length > 50_000);
    assert.equal(r.target.length, 200);
    assert.equal(r.ip.length, 64);
  });

  test('list is newest first and pages backwards with beforeId', () => {
    const db = freshDb();
    for (let i = 1; i <= 5; i++) audit.record(db, { action: 'a', target: String(i) }, i);
    const page1 = audit.list(db, { limit: 2 });
    assert.deepEqual(page1.map(r => r.target), ['5', '4']);
    const page2 = audit.list(db, { limit: 2, beforeId: page1.at(-1).id });
    assert.deepEqual(page2.map(r => r.target), ['3', '2']);
    assert.equal(audit.list(db, { limit: 'x' }).length, 5);
  });
});
