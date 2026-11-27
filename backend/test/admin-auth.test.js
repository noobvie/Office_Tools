'use strict';

// admin/lib/auth.js — scrypt hash strings, the 16-char minimum, and the login lockout
// (5 / 15 min per rateKey, global soft lock at 50 / h with the CIDR exemption).

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../db/schema');
const auth = require('../admin/lib/auth');

const FAST = { N: 1024, r: 8, p: 1 };   // keeps the suite quick; production uses SCRYPT_DEFAULTS
const PW = 'correct horse battery staple';
const T0 = 1_800_000_000_000;

async function freshDb(withPassword = true) {
  const db = new DatabaseSync(':memory:');
  schema.migrate(db);
  if (withPassword) await auth.setPassword(db, PW, { now: T0, params: FAST });
  return db;
}
const failures = db => db.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE cleared = 0').get().n;   // rows that still count
const logRows = db => db.prepare('SELECT COUNT(*) AS n FROM login_failures').get().n;                      // the whole security log

describe('admin password', () => {
  test('minimum 16 characters, counted in code points; no control characters', () => {
    assert.match(auth.validateNewPassword('x'.repeat(15)), /at least 16/);
    assert.equal(auth.validateNewPassword('a1b2c3d4e5f6g7h8'), null);
    const keys = ['🔑', '🗝', '🔒', '🔓', '🔐', '🛡', '🧱', '🪙'];
    assert.equal(auth.validateNewPassword(keys.join('') + keys.join('')), null);   // 16 code points, 32 UTF-16 units
    assert.match(auth.validateNewPassword(keys.join('') + keys.slice(1).join('')), /at least 16/);
    assert.match(auth.validateNewPassword('x'.repeat(16) + '\n'), /control/);
    assert.match(auth.validateNewPassword('x'.repeat(1025)), /at most/);
    assert.match(auth.validateNewPassword(12345678901234567), /text/);
  });

  test('refuses the first things a word list tries: one repeated character, a common word or sequence', () => {
    for (const weak of ['x'.repeat(16), 'abababababababab', 'passwordpassword', 'My-Password-2026-ok', '1234567890123456', 'qwertyuiopasdfgh', '9876543210zyxwvu']) {
      assert.ok(auth.validateNewPassword(weak), weak);
    }
    assert.match(auth.validateNewPassword('x'.repeat(16)), /different characters/);
    assert.match(auth.validateNewPassword('My-Password-2026-ok'), /common word/);
    assert.equal(auth.validateNewPassword('correct horse battery staple'), null);
    assert.equal(auth.validateNewPassword('a sixteen+ character passphrase'), null);
  });

  test('hash string carries its scrypt parameters and verifies', async () => {
    const h = await auth.hashPassword(PW, FAST);
    assert.match(h, /^scrypt\$1024\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    assert.equal(await auth.verifyPassword(PW, h), true);
    assert.equal(await auth.verifyPassword(PW + ' ', h), false);
    assert.equal(await auth.verifyPassword(undefined, h), false);
    assert.notEqual(await auth.hashPassword(PW, FAST), h);                   // random salt
  });

  test('the default parameters are the production ones', async () => {
    assert.deepEqual({ ...auth.SCRYPT_DEFAULTS }, { N: 32768, r: 8, p: 1, keylen: 32 });
    assert.match(await auth.hashPassword(PW), /^scrypt\$32768\$8\$1\$/);
  });

  test('composed and decomposed accents are the same password (NFC)', async () => {
    const h = await auth.hashPassword('mật khẩu rất dài ạ', FAST);
    assert.equal(await auth.verifyPassword('mật khẩu rất dài ạ'.normalize('NFD'), h), true);
  });

  test('a malformed or out-of-range stored hash throws instead of reading as a wrong password', async () => {
    await assert.rejects(auth.verifyPassword(PW, 'bcrypt$whatever'), /malformed/);
    const h = await auth.hashPassword(PW, FAST);
    await assert.rejects(auth.verifyPassword(PW, h.replace('$1024$', '$1000$')), /out-of-range/);
    await assert.rejects(auth.verifyPassword(PW, h.replace('$1024$', '$4194304$')), /out-of-range/);
  });

  test('setPassword refuses a short password and upserts the single row', async () => {
    const db = await freshDb(false);
    assert.equal(auth.hasPassword(db), false);
    await assert.rejects(auth.setPassword(db, 'short', { params: FAST }), /at least 16/);
    await auth.setPassword(db, PW, { now: T0, params: FAST });
    await auth.setPassword(db, PW + '2', { now: T0 + 1, params: FAST });
    const rows = db.prepare('SELECT * FROM admin_user').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].updated, T0 + 1);
    assert.equal(await auth.verifyPassword(PW + '2', rows[0].pass_hash), true);
  });
});

describe('admin login lockout', () => {
  test('right password logs in and leaves no failure row', async () => {
    const db = await freshDb();
    assert.deepEqual(await auth.attemptLogin(db, { password: PW, ip: '203.0.113.7', now: T0 }), { ok: true });
    assert.equal(failures(db), 0);
    assert.equal(logRows(db), 1, 'the attempt stays in the log, marked cleared');
  });

  test('wrong password is recorded with the full IP, the folded key and unix ms', async () => {
    const db = await freshDb();
    assert.deepEqual(await auth.attemptLogin(db, { password: 'nope', ip: '2001:db8:1:2::77', now: T0 }), { ok: false, reason: 'bad' });
    assert.deepEqual({ ...db.prepare('SELECT ip, rate_key, ts FROM login_failures').get() },
      { ip: '2001:db8:1:2::77', rate_key: '2001:db8:1:2::/64', ts: T0 });
  });

  test('5 failures in 15 min lock the source; the right password is not even checked', async () => {
    const db = await freshDb();
    const ip = '203.0.113.7';
    for (let i = 0; i < 5; i++) {
      assert.equal((await auth.attemptLogin(db, { password: 'x', ip, now: T0 + i * 1000 })).reason, 'bad');
    }
    const r = await auth.attemptLogin(db, { password: PW, ip, now: T0 + 5000 });
    assert.equal(r.reason, 'locked');
    assert.equal(r.scope, 'ip');
    // Lifts when the 5th most recent failure (the first, at T0) leaves the window.
    assert.equal(r.retryAfterMs, 15 * 60_000 - 5000);
    assert.equal(failures(db), 5);                                           // no row added while locked
    assert.equal((await auth.attemptLogin(db, { password: PW, ip, now: T0 + 15 * 60_000 - 1 })).reason, 'locked');
    assert.deepEqual(await auth.attemptLogin(db, { password: PW, ip, now: T0 + 15 * 60_000 }), { ok: true });
  });

  test('a success clears that source\'s failures, not anyone else\'s', async () => {
    const db = await freshDb();
    await auth.attemptLogin(db, { password: 'x', ip: '203.0.113.7', now: T0 });
    await auth.attemptLogin(db, { password: 'x', ip: '198.51.100.1', now: T0 });
    await auth.attemptLogin(db, { password: PW, ip: '203.0.113.7', now: T0 + 1 });
    assert.deepEqual(db.prepare('SELECT ip FROM login_failures WHERE cleared = 0').all().map(r => r.ip), ['198.51.100.1']);
    assert.equal(logRows(db), 3, "the other source and this source's earlier failure are still in the log");
  });

  test('rotating addresses inside one IPv6 /64 shares one lock; another /64 is separate', async () => {
    const db = await freshDb();
    for (let i = 1; i <= 5; i++) await auth.attemptLogin(db, { password: 'x', ip: `2001:db8:1:2::${i}`, now: T0 });
    assert.equal((await auth.attemptLogin(db, { password: PW, ip: '2001:db8:1:2:dead:beef::9', now: T0 })).reason, 'locked');
    assert.deepEqual(await auth.attemptLogin(db, { password: PW, ip: '2001:db8:1:3::1', now: T0 }), { ok: true });
  });

  test('a parallel burst cannot outrun the lock (the row is written before scrypt)', async () => {
    const db = await freshDb();
    const results = await Promise.all(Array.from({ length: 12 }, () =>
      auth.attemptLogin(db, { password: 'x', ip: '203.0.113.7', now: T0 })));
    assert.equal(results.filter(r => r.reason === 'bad').length, 5);
    assert.equal(results.filter(r => r.reason === 'locked').length, 7);
  });

  test('global soft lock at 50 failures / h; a CIDR-trusted source is exempt', async () => {
    const db = await freshDb();
    for (let n = 0; n < 10; n++) {
      for (let i = 0; i < 5; i++) await auth.attemptLogin(db, { password: 'x', ip: `198.51.100.${n + 1}`, now: T0 + n * 60_000 });
    }
    assert.equal(failures(db), 50);
    const r = await auth.attemptLogin(db, { password: PW, ip: '203.0.113.7', now: T0 + 10 * 60_000 });
    assert.equal(r.reason, 'locked');
    assert.equal(r.scope, 'global');
    assert.equal(r.retryAfterMs, 50 * 60_000);                               // T0 + 1 h − now
    assert.deepEqual(await auth.attemptLogin(db, { password: PW, ip: '203.0.113.7', trusted: true, now: T0 + 10 * 60_000 }), { ok: true });
    // The per-source lock still binds a trusted source.
    assert.equal((await auth.attemptLogin(db, { password: PW, ip: '198.51.100.1', trusted: true, now: T0 + 10 * 60_000 })).scope, 'ip');
    // And the global lock lifts by itself after the hour.
    assert.deepEqual(await auth.attemptLogin(db, { password: PW, ip: '203.0.113.8', now: T0 + 60 * 60_000 + 9 * 60_000 + 1 }), { ok: true });
  });

  test('a trusted source has its own, higher cap; an untrusted flood alone cannot reach it', async () => {
    const db = await freshDb();
    const ins = db.prepare('INSERT INTO login_failures (ip, rate_key, ts) VALUES (?, ?, ?)');
    const T = T0 + 30 * 60_000;
    // The untrusted global lock stops rows at 50, far below the trusted cap of 100.
    for (let i = 0; i < 50; i++) ins.run(`198.51.100.${i + 1}`, `198.51.100.${i + 1}`, T0 + i);
    assert.equal(auth.lockoutState(db, '203.0.113.7', { trusted: false, now: T }).scope, 'global');
    assert.equal(auth.lockoutState(db, '203.0.113.7', { trusted: true, now: T }).locked, false);
    // Failures from trusted sources keep counting toward the cap: 99 rows in the hour is still open...
    for (let i = 50; i < 99; i++) ins.run(`203.0.113.${i}`, `203.0.113.${i}`, T0 + i);
    assert.equal(auth.lockoutState(db, '203.0.113.200', { trusted: true, now: T }).locked, false);
    // ...and the 100th locks every trusted source too, with a retry time that ends with the hour.
    ins.run('203.0.113.250', '203.0.113.250', T0 + 99);
    const r = auth.lockoutState(db, '203.0.113.200', { trusted: true, now: T });
    assert.deepEqual([r.locked, r.scope], [true, 'global']);
    assert.equal(r.retryAfterMs, T0 + 0 + 60 * 60_000 - T);
    assert.equal((await auth.attemptLogin(db, { password: PW, ip: '203.0.113.200', trusted: true, now: T })).reason, 'locked');
    assert.equal(failures(db), 100, 'no row added while locked');
    // It lifts with the hour, and unlock clears it.
    assert.equal(auth.lockoutState(db, '203.0.113.200', { trusted: true, now: T0 + 60 * 60_000 + 100 }).locked, false);
    auth.clearFailures(db);
    assert.deepEqual(await auth.attemptLogin(db, { password: PW, ip: '203.0.113.200', trusted: true, now: T }), { ok: true });
  });

  test('no password set: refused, still recorded, still costs a scrypt', async () => {
    const db = await freshDb(false);
    assert.deepEqual(await auth.attemptLogin(db, { password: PW, ip: '203.0.113.7', now: T0 }), { ok: false, reason: 'no_password' });
    assert.equal(failures(db), 1);
  });

  test('a non-string or absurdly long password is a recorded failure without scrypt', async () => {
    const db = await freshDb();
    assert.equal((await auth.attemptLogin(db, { password: { $ne: 1 }, ip: '203.0.113.7', now: T0 })).reason, 'bad');
    assert.equal((await auth.attemptLogin(db, { password: 'x'.repeat(5000), ip: '203.0.113.7', now: T0 })).reason, 'bad');
    assert.equal(failures(db), 2);
  });

  test('clearFailures (break-glass unlock) and pruneFailures', async () => {
    const db = await freshDb();
    for (let i = 0; i < 5; i++) await auth.attemptLogin(db, { password: 'x', ip: '203.0.113.7', now: T0 });
    await auth.attemptLogin(db, { password: 'x', ip: '198.51.100.1', now: T0 - 40 * 24 * 3600_000 });
    assert.equal(auth.pruneFailures(db, { now: T0 }), 1);
    assert.equal(auth.clearFailures(db, '203.0.113.7'), 5);
    assert.equal(auth.lockoutState(db, '203.0.113.7', { now: T0 }).locked, false);
    assert.equal(logRows(db), 5, 'clearing keeps the rows: they are the security log');
    await auth.attemptLogin(db, { password: 'x', ip: '198.51.100.1', now: T0 });
    assert.equal(auth.clearFailures(db), 1, 'only rows that still counted');
    assert.equal(auth.clearFailures(db), 0);
    assert.equal(logRows(db), 6);
    // five failures again after an unlock lock the source again: the cleared ones do not count
    for (let i = 0; i < 5; i++) await auth.attemptLogin(db, { password: 'x', ip: '203.0.113.7', now: T0 + 1 });
    assert.equal(auth.lockoutState(db, '203.0.113.7', { now: T0 + 1 }).locked, true);
  });
});
