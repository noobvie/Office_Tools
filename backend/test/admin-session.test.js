'use strict';

// admin/lib/session.js — hashed ids, rotation on login, idle counted from user actions
// only, 12 h absolute cap, cookie flags.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../db/schema');
const S = require('../admin/lib/session');

const MIN = 60_000;

function setup(opts = {}) {
  const db = new DatabaseSync(':memory:');
  schema.migrate(db);
  const c = { t: 1_800_000_000_000 };
  const store = S.makeSessionStore(db, { now: () => c.t, ...opts });
  return { db, c, store };
}
const rows = db => db.prepare('SELECT * FROM admin_session').all();

describe('admin sessions', () => {
  test('login mints a 256-bit id and stores only its sha256', () => {
    const { db, c, store } = setup();
    const { id, idHash } = store.login(null, { ip: '203.0.113.7', ua: 'UA' });
    assert.match(id, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(id, 'base64url').length, 32);
    assert.equal(idHash, crypto.createHash('sha256').update(id).digest('hex'));
    const r = rows(db);
    assert.equal(r.length, 1);
    assert.deepEqual({ ...r[0] }, { id_hash: idHash, created: c.t, last_active: c.t, ip: '203.0.113.7', ua: 'UA' });
    assert.ok(!JSON.stringify(r).includes(id));
  });

  test('login never adopts the presented id and ends that session (fixation)', () => {
    const { db, store } = setup();
    const first = store.login(null);
    const second = store.login(first.id);
    assert.notEqual(second.id, first.id);
    assert.equal(store.load(first.id, { userAction: false }), null);
    assert.ok(store.load(second.id, { userAction: false }));
    assert.equal(rows(db).length, 1);
    // A planted id that was never a session is simply ignored.
    const planted = crypto.randomBytes(32).toString('base64url');
    assert.notEqual(store.login(planted).id, planted);
  });

  test('load requires an explicit userAction flag', () => {
    const { store } = setup();
    const { id } = store.login(null);
    assert.throws(() => store.load(id), /userAction/);
    assert.throws(() => store.load(id, { userAction: 'yes' }), /userAction/);
  });

  test('polling (userAction: false) does not extend the 30 min idle window', () => {
    const { c, store } = setup();
    const { id } = store.login(null);
    for (let m = 5; m < 30; m += 5) {
      c.t += 5 * MIN;
      assert.ok(store.load(id, { userAction: false }), `poll at ${m} min`);
    }
    c.t += 5 * MIN;   // 30 min after the last user action
    assert.equal(store.load(id, { userAction: false }), null);
  });

  test('a user action refreshes the idle window', () => {
    const { db, c, store } = setup();
    const { id } = store.login(null);
    c.t += 29 * MIN;
    assert.equal(store.load(id, { userAction: true }).last_active, c.t);
    c.t += 29 * MIN;
    assert.ok(store.load(id, { userAction: false }));
    c.t += 1 * MIN;
    assert.equal(store.load(id, { userAction: false }), null);
    assert.equal(rows(db).length, 0);                                       // expired row deleted
  });

  test('the 12 h absolute cap holds however active the session is', () => {
    const { c, store } = setup();
    const { id } = store.login(null);
    const start = c.t;
    while (c.t - start < 12 * 60 * MIN - 20 * MIN) {
      c.t += 20 * MIN;
      assert.ok(store.load(id, { userAction: true }));
    }
    c.t = start + 12 * 60 * MIN;
    assert.equal(store.load(id, { userAction: true }), null);
  });

  test('remainingMs is the sooner of idle and absolute', () => {
    const { c, store } = setup();
    const { id } = store.login(null);
    assert.equal(store.remainingMs(store.load(id, { userAction: false })), 30 * MIN);
    c.t += 11 * 60 * MIN + 50 * MIN;
    // last_active is old here, so build the shape directly
    assert.equal(store.remainingMs({ created: c.t - (11 * 60 + 50) * MIN, last_active: c.t }), 10 * MIN);
  });

  test('malformed ids never reach the DB and load as null', () => {
    const { store } = setup();
    store.login(null);
    for (const bad of [undefined, null, '', 'x', 'a'.repeat(44), "' OR 1=1 --".padEnd(43, 'a'), 42]) {
      assert.equal(store.load(bad, { userAction: false }), null);
      assert.equal(store.logout(bad), 0);
    }
  });

  test('logout deletes the row; endOthers keeps one; endAll clears', () => {
    const { db, store } = setup();
    const a = store.login(null);
    const b = store.login(null);
    const d = store.login(null);
    assert.equal(store.logout(a.id), 1);
    assert.equal(store.load(a.id, { userAction: false }), null);
    assert.equal(store.endOthers(b.id), 1);
    assert.deepEqual(rows(db).map(r => r.id_hash), [b.idHash]);
    assert.equal(store.load(d.id, { userAction: false }), null);
    assert.equal(store.endAll(), 1);
  });

  test('sessions beyond the cap end oldest first', () => {
    const { db, c, store } = setup({ maxSessions: 3 });
    const ids = [];
    for (let i = 0; i < 5; i++) { c.t += 1000; ids.push(store.login(null).id); }
    assert.equal(rows(db).length, 3);
    assert.equal(store.load(ids[0], { userAction: false }), null);
    assert.equal(store.load(ids[1], { userAction: false }), null);
    assert.ok(store.load(ids[4], { userAction: false }));
  });

  test('prune drops idle and over-age rows', () => {
    const { db, c, store } = setup();
    store.login(null);
    c.t += 31 * MIN;
    store.login(null);                                   // login prunes first
    assert.equal(rows(db).length, 1);
    c.t += 31 * MIN;
    assert.equal(store.prune(), 1);
  });

  test('ip and user-agent are bounded', () => {
    const { db, store } = setup();
    store.login(null, { ip: '1'.repeat(100), ua: 'u'.repeat(1000) });
    const r = rows(db)[0];
    assert.equal(r.ip.length, 64);
    assert.equal(r.ua.length, 256);
  });
});

describe('admin session cookie', () => {
  const id = crypto.randomBytes(32).toString('base64url');

  test('setCookie: __Host- prefix, HttpOnly, Secure, SameSite=Strict, Path=/, a browser-session cookie (no Max-Age)', () => {
    const c = S.setCookie(id);
    assert.equal(c, `__Host-ot_admin=${id}; Path=/; HttpOnly; Secure; SameSite=Strict`);
    assert.ok(!/Max-Age|Expires/i.test(c), "it must not outlive the browser; the server's 12 h cap still applies");
    assert.ok(!/Domain=/i.test(c));
    assert.throws(() => S.setCookie('bad id'), /bad id/);
  });

  test('clearCookie expires it with the same attributes', () => {
    assert.equal(S.clearCookie(), '__Host-ot_admin=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict');
  });

  test('readCookie finds our cookie among others and rejects malformed values', () => {
    assert.equal(S.readCookie(`a=1; __Host-ot_admin=${id}; b=2`), id);
    assert.equal(S.readCookie(`__Host-ot_admin=${id}`), id);
    assert.equal(S.readCookie(`ot_admin=${id}`), null);                  // the prefix is part of the name
    assert.equal(S.readCookie('__Host-ot_admin=short'), null);
    assert.equal(S.readCookie(undefined), null);
    assert.equal(S.readCookie('x'.repeat(9000)), null);
  });
});

describe('admin sessions keyed by a secret', () => {
  test('the stored hash is HMAC(secret, id), so a row cannot be forged without the key', () => {
    const secret = 's'.repeat(32);
    const { db, c, store } = setup({ secret });
    const { id, idHash } = store.login(null);
    assert.equal(idHash, crypto.createHmac('sha256', secret).update(id).digest('hex'));
    assert.notEqual(idHash, S.hashId(id));
    // A row written as sha256(id) — what a writer without the key could compute — is not a session.
    const forged = crypto.randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO admin_session (id_hash, created, last_active) VALUES (?, ?, ?)').run(S.hashId(forged), c.t, c.t);
    assert.equal(store.load(forged, { userAction: false }), null);
    assert.equal(S.makeIdHasher(undefined)(forged), S.hashId(forged), 'without a secret it is plain sha256');
    assert.ok(store.load(id, { userAction: false }));
  });

  test('a short secret is refused; count() sees only live sessions', () => {
    assert.throws(() => setup({ secret: 'short' }), /at least 32 bytes/);
    const { c, store } = setup({ secret: Buffer.alloc(32, 7) });
    store.login(null);
    store.login(null);
    assert.equal(store.count(), 2);
    c.t += 31 * MIN;
    assert.equal(store.count(), 0);
  });
});
