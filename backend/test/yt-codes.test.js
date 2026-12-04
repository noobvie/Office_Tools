'use strict';

// lib/yt-codes.js — code format, keyed hash at rest, check states, atomic charge, refund once,
// brute-force lockout, admin CRUD.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { makeYtCodes, generateCode, normalizeCode, refundJobInTx, immediate } = require('../lib/yt-codes');
const { makeDb, SECRET, T0 } = require('./helpers/yt-harness');

const HOUR = 3_600_000;

function setup(opts = {}) {
  const clock = { t: T0 };
  const db = makeDb();
  const codes = makeYtCodes({ db, secret: SECRET, now: () => clock.t, ...opts });
  return { clock, db, codes };
}

function insertJob(db, id, codeId, charged = 1) {
  db.prepare(`INSERT INTO yt_jobs (id, code_id, who_key, video_id, spec_json, cache_key, state, charged, created, updated)
    VALUES (?, ?, 'w', 'dQw4w9WgXcQ', '{}', 'k', 'queued', ?, 1, 1)`).run(id, codeId, charged);
}

test('generated codes are 80-bit Crockford base32 in four groups; typing is forgiving', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const c = generateCode();
    assert.match(c, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    seen.add(c);
  }
  assert.equal(seen.size, 200);
  assert.equal(normalizeCode('abcd-efgh-jkmn-pqrs'), 'ABCDEFGHJKMNPQRS');
  assert.equal(normalizeCode(' o0il 1111 2222 3333 '), '0011111122223333');
  assert.equal(normalizeCode('ABCD-EFGH-JKMN-PQR'), null);
  assert.equal(normalizeCode('ABCD-EFGH-JKMN-PQRU'), null, 'U is not in the alphabet');
  assert.equal(normalizeCode(42), null);
});

test('only a keyed hash is stored; check answers remaining and expiry', () => {
  const { db, codes } = setup();
  const r = codes.create({ downloads: 3, label: 'Aunt\u0007 May', expiresAt: T0 + 10 * HOUR });
  assert.equal(r.ok, true);
  const row = db.prepare('SELECT * FROM yt_codes').get();
  const norm = normalizeCode(r.code);
  assert.ok(!JSON.stringify(row).includes(norm), 'no plaintext code in the row');
  assert.notEqual(row.code_hash, crypto.createHash('sha256').update(norm).digest('hex'), 'not a plain sha256');
  assert.equal(row.hint, norm.slice(-4));
  assert.equal(r.row.label, 'Aunt May');
  const c = codes.check(r.code.toLowerCase(), '203.0.113.9');
  assert.equal(c.ok, true);
  assert.equal(c.remaining, 3);
  assert.equal(c.expiresAt, T0 + 10 * HOUR);
  assert.equal(codes.list()[0].state, 'active');
  db.close();
});

test('check: missing, unknown, disabled, expired, exhausted', () => {
  const { clock, db, codes } = setup();
  assert.deepEqual(codes.check('', '203.0.113.9'), { ok: false, status: 400, code: 'missing_code' });
  assert.equal(codes.check('ZZZZ-ZZZZ-ZZZZ-ZZZZ', '203.0.113.9').code, 'invalid_code');
  assert.equal(codes.check('nonsense', '203.0.113.9').code, 'invalid_code');
  const a = codes.create({ downloads: 1 });
  codes.update(a.row.id, { enabled: false });
  assert.deepEqual(codes.check(a.code, '198.51.100.1'), { ok: false, status: 403, code: 'code_disabled' });
  const b = codes.create({ downloads: 1, expiresAt: T0 + HOUR });
  clock.t = T0 + HOUR;
  assert.equal(codes.check(b.code, '198.51.100.2').code, 'code_expired');
  const c = codes.create({ downloads: 1 });
  immediate(db, () => assert.equal(codes.chargeInTx(c.row.id), null));
  assert.equal(codes.check(c.code, '198.51.100.3').code, 'code_exhausted');
  db.close();
});

test('charge is conditional: two charges against one remaining download succeed exactly once', () => {
  const { db, codes } = setup();
  const c = codes.create({ downloads: 1 });
  const results = [immediate(db, () => codes.chargeInTx(c.row.id)), immediate(db, () => codes.chargeInTx(c.row.id))];
  assert.deepEqual(results, [null, 'code_exhausted']);
  assert.equal(codes.get(c.row.id).used, 1);
  assert.equal(immediate(db, () => codes.chargeInTx(999)), 'invalid_code');
  db.close();
});

test('refund happens exactly once per charged job, never for an uncharged one, and survives a deleted code', () => {
  const { db, codes } = setup();
  const c = codes.create({ downloads: 2 });
  immediate(db, () => codes.chargeInTx(c.row.id));
  insertJob(db, 'a'.repeat(32), c.row.id, 1);
  insertJob(db, 'b'.repeat(32), c.row.id, 0);
  assert.equal(immediate(db, () => refundJobInTx(db, 'a'.repeat(32))), true);
  assert.equal(immediate(db, () => refundJobInTx(db, 'a'.repeat(32))), false);
  assert.equal(immediate(db, () => refundJobInTx(db, 'b'.repeat(32))), false);
  assert.equal(codes.get(c.row.id).used, 0);
  immediate(db, () => codes.chargeInTx(c.row.id));
  insertJob(db, 'c'.repeat(32), c.row.id, 1);
  codes.remove(c.row.id);
  assert.equal(immediate(db, () => refundJobInTx(db, 'c'.repeat(32))), true, 'the job is marked refunded');
  db.close();
});

test('brute force: 10 wrong guesses per address lock further guesses for an hour; a real code always passes', () => {
  const { clock, db, codes } = setup();
  const good = codes.create({ downloads: 5 });
  for (let i = 0; i < 10; i++) assert.equal(codes.check('ZZZZ-ZZZZ-ZZZZ-ZZZZ', '203.0.113.7').code, 'invalid_code');
  assert.deepEqual(codes.check('YYYY-YYYY-YYYY-YYYY', '203.0.113.7'), { ok: false, status: 429, code: 'code_locked' });
  assert.equal(codes.check(good.code, '203.0.113.7').ok, true, 'the right code passes while the address is locked');
  assert.equal(codes.check('YYYY-YYYY-YYYY-YYYY', '203.0.113.200').code, 'invalid_code', 'another address in the same /24 is not locked (50 per network)');
  clock.t += HOUR + 1;
  assert.equal(codes.check('YYYY-YYYY-YYYY-YYYY', '203.0.113.7').code, 'invalid_code', 'the lock ends with the window');
  db.close();
});

test('brute force: 50 failures from one /24 lock the whole network', () => {
  const { db, codes } = setup();
  const good = codes.create({ downloads: 5 });
  for (let i = 0; i < 50; i++) codes.check('ZZZZ-ZZZZ-ZZZZ-ZZZZ', `198.51.100.${i}`);
  assert.equal(codes.check('YYYY-YYYY-YYYY-YYYY', '198.51.100.250').code, 'code_locked');
  assert.equal(codes.check(good.code, '198.51.100.250').ok, true, 'a valid code from the locked network still passes');
  assert.equal(codes.check('YYYY-YYYY-YYYY-YYYY', '198.51.101.1').code, 'invalid_code');
  db.close();
});

test('a real code that is disabled, expired or exhausted never counts toward the lock', () => {
  const { db, codes } = setup();
  const c = codes.create({ downloads: 1 });
  immediate(db, () => assert.equal(codes.chargeInTx(c.row.id), null));
  for (let i = 0; i < 30; i++) assert.equal(codes.check(c.code, '203.0.113.50').code, 'code_exhausted');
  assert.equal(codes.check('ZZZZ-ZZZZ-ZZZZ-ZZZZ', '203.0.113.50').code, 'invalid_code', 'the address is not locked');
  db.close();
});

test('admin CRUD validates input and reports before/after', () => {
  const { db, codes } = setup();
  assert.equal(codes.create({ downloads: 0 }).ok, false);
  assert.equal(codes.create({ downloads: 10001 }).ok, false);
  assert.equal(codes.create({ downloads: 1, expiresAt: T0 - 1 }).ok, false);
  const c = codes.create({ downloads: 2, label: 'x' });
  const u = codes.update(c.row.id, { addDownloads: 3, label: 'y', enabled: false });
  assert.equal(u.ok, true);
  assert.equal(u.before.total, 2);
  assert.deepEqual({ total: u.row.total, label: u.row.label, enabled: u.row.enabled, state: u.row.state }, { total: 5, label: 'y', enabled: false, state: 'disabled' });
  assert.equal(codes.update(c.row.id, { addDownloads: 9999 }).ok, false);
  assert.equal(codes.update(c.row.id, { bogus: 1 }).ok, false);
  assert.equal(codes.update(12345, { enabled: true }).error, 'not_found');
  assert.equal(codes.remove(c.row.id).ok, true);
  assert.deepEqual(codes.list(), []);
  db.close();
});
