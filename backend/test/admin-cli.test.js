'use strict';

// admin/cli.js run as a child process on a scratch database, password on a pipe (stdin),
// never in argv.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const auth = require('../admin/lib/auth');

const CLI = path.join(__dirname, '..', 'admin', 'cli.js');
const PW = 'a sixteen+ character passphrase';

describe('admin break-glass CLI', () => {
  let dir, dbFile;
  const run = (args, input = '') => spawnSync(process.execPath, [CLI, ...args], {
    input, encoding: 'utf8', env: { ...process.env, TOOLS_DB: dbFile }, timeout: 30_000,
  });
  const withDb = fn => { const db = new DatabaseSync(dbFile); try { return fn(db); } finally { db.close(); } };

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-admin-cli-'));
    dbFile = path.join(dir, 'tools.db');
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('usage errors exit 2', () => {
    assert.equal(run([]).status, 2);
    assert.equal(run(['drop-tables']).status, 2);
    assert.equal(run(['allow-ip']).status, 2);
  });

  test('set-password refuses a mismatch and a short password, then sets one and ends sessions', async () => {
    assert.equal(run(['has-password']).status, 1);
    const mismatch = run(['set-password'], `${PW}\n${PW}x\n`);
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, /differ/);
    assert.equal(run(['set-password'], 'too short\ntoo short\n').status, 1);
    assert.equal(run(['has-password']).status, 1);

    withDb(db => db.prepare('INSERT INTO admin_session (id_hash, created, last_active) VALUES (?, ?, ?)').run('h', Date.now(), Date.now()));
    const ok = run(['set-password'], `${PW}\r\n${PW}\r\n`);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /1 session\(s\) ended/);
    assert.ok(!ok.stdout.includes(PW) && !ok.stderr.includes(PW));
    assert.equal(run(['has-password']).status, 0);
    const hash = withDb(db => db.prepare('SELECT pass_hash FROM admin_user').get().pass_hash);
    assert.equal(await auth.verifyPassword(PW, hash), true);
    withDb(db => {
      assert.equal(db.prepare('SELECT COUNT(*) n FROM admin_session').get().n, 0);
      const a = db.prepare("SELECT * FROM admin_audit WHERE action = 'cli.set_password'").get();
      assert.ok(a && !String(a.after_json).includes(PW));
    });
  });

  test('allow-ip validates, dedupes and audits; show-gate reports it', () => {
    assert.equal(run(['allow-ip', 'not-an-ip']).status, 1);
    assert.equal(run(['allow-ip', '0.0.0.0/0']).status, 1, 'allow-all is refused');
    assert.equal(run(['allow-ip', '203.0.113.0/24']).status, 0);
    assert.equal(run(['allow-ip', '203.0.113.0/24']).status, 0);
    assert.equal(run(['allow-ip', '2001:db8::/64']).status, 0);
    const gate = withDb(db => JSON.parse(db.prepare("SELECT value_json FROM admin_settings WHERE key = 'gate'").get().value_json));
    assert.deepEqual(gate.allowCidrs, ['203.0.113.0/24', '2001:db8::/64']);
    const show = run(['show-gate']);
    assert.equal(show.status, 0);
    assert.match(show.stdout, /Admin password\s+: set/);
    assert.match(show.stdout, /203\.0\.113\.0\/24, 2001:db8::\/64/);
    assert.match(show.stdout, /Global soft lock\s+: off/);
  });

  test('allow-ip refuses a wide prefix unless --force, in either argument order', () => {
    const before = withDb(db => db.prepare("SELECT value_json FROM admin_settings WHERE key = 'gate'").get().value_json);
    for (const wide of ['10.0.0.0/8', '2001:db8::/31']) {
      const r = run(['allow-ip', wide]);
      assert.equal(r.status, 1, wide);
      assert.match(r.stderr, /is wider than a \/(16|32)/);
      assert.match(r.stderr, /--force/);
    }
    assert.equal(withDb(db => db.prepare("SELECT value_json FROM admin_settings WHERE key = 'gate'").get().value_json), before, 'nothing saved');
    const forced = run(['allow-ip', '10.0.0.0/8', '--force']);
    assert.equal(forced.status, 0, forced.stderr);
    assert.match(forced.stderr, /wide entry kept/i);
    assert.equal(run(['allow-ip', '--force', '2001:db8::/31']).status, 0);
    const gate = withDb(db => JSON.parse(db.prepare("SELECT value_json FROM admin_settings WHERE key = 'gate'").get().value_json));
    assert.ok(gate.allowCidrs.includes('10.0.0.0/8') && gate.allowCidrs.includes('2001:db8::/31'));
    assert.match(run(['show-gate']).stdout, /Wider than \/16 \(IPv4\) or \/32 \(IPv6\): 10\.0\.0\.0\/8, 2001:db8::\/31/);
    assert.equal(run(['allow-ip', '--force']).status, 2, 'a flag alone is a usage error');
  });

  test('unlock clears every login failure', () => {
    withDb(db => {
      const ins = db.prepare('INSERT INTO login_failures (ip, rate_key, ts) VALUES (?, ?, ?)');
      for (let i = 0; i < 60; i++) ins.run(`192.0.2.${i}`, `192.0.2.${i}`, Date.now());
    });
    assert.match(run(['show-gate']).stdout, /Global soft lock\s+: ON/);
    const r = run(['unlock']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /Cleared 60/);
    withDb(db => assert.equal(db.prepare('SELECT COUNT(*) n FROM login_failures').get().n, 0));
  });
});
