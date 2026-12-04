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
    assert.equal(run(['has-gate']).status, 1, 'empty allow lists');
    assert.equal(run(['allow-ip', '203.0.113.0/24']).status, 0);
    assert.equal(run(['has-gate']).status, 0);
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

  test('unlock lifts every lock and keeps the failed attempts as the security log', () => {
    withDb(db => {
      const ins = db.prepare('INSERT INTO login_failures (ip, rate_key, ts) VALUES (?, ?, ?)');
      for (let i = 0; i < 60; i++) ins.run(`192.0.2.${i}`, `192.0.2.${i}`, Date.now());
    });
    assert.match(run(['show-gate']).stdout, /Global soft lock\s+: ON/);
    const r = run(['unlock']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /Marked 60 login failure record\(s\) cleared/);
    assert.match(run(['show-gate']).stdout, /Global soft lock\s+: off/);
    withDb(db => {
      assert.equal(db.prepare('SELECT COUNT(*) n FROM login_failures').get().n, 60, 'the rows are still there');
      assert.equal(db.prepare('SELECT COUNT(*) n FROM login_failures WHERE cleared = 0').get().n, 0);
    });
  });

  test('reset-bot puts the login back on pow at the default difficulty and audits it', () => {
    withDb(db => {
      const set = db.prepare(`INSERT INTO admin_settings (key, value_json) VALUES (?, ?)
                              ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`);
      set.run('bot_providers', JSON.stringify({ login: 'turnstile', reviews: 'captcha' }));
      set.run('pow_bits', '30');
    });
    assert.match(run(['show-gate']).stdout, /Login bot check\s+: turnstile \(PoW difficulty 24 bits\)/,
      'a stored 30 bits reads as the 24-bit cap');
    const r = run(['reset-bot']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /turnstile \(24 bits\) -> pow \(18 bits\)/);
    withDb(db => {
      const get = k => JSON.parse(db.prepare('SELECT value_json FROM admin_settings WHERE key = ?').get(k).value_json);
      assert.deepEqual(get('bot_providers'), { login: 'pow', reviews: 'captcha' });
      assert.equal(get('pow_bits'), 18);
      assert.ok(db.prepare("SELECT 1 FROM admin_audit WHERE action = 'cli.reset_bot'").get());
    });
  });

  test('sync-tool-state hides draft tools and rebuilds the markers and sitemap from the database', () => {
    const web = path.join(dir, 'www');
    const state = path.join(dir, 'toolstate');
    fs.mkdirSync(path.join(web, 'tools'), { recursive: true });
    fs.mkdirSync(path.join(web, 'js'));
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(web, 'js', 'common.js'), `const OT_TOOLS = [
  { name: 'A', path: 'alpha', cat: 'c', icon: 'a', desc: 'x' },
  { name: 'B', path: 'beta', cat: 'c', icon: 'b', desc: 'y' },
  { name: 'N', path: 'next-thing', cat: 'c', icon: 'n', desc: 'z', release: 'draft' },
];
`);
    fs.writeFileSync(path.join(web, 'sitemap.xml'), [
      '<urlset>',
      '  <url><loc>https://t.example/tools/alpha/</loc></url>',
      '  <url><loc>https://t.example/tools/beta/</loc></url>',
      '</urlset>', '',
    ].join('\n'));
    fs.writeFileSync(path.join(state, 'stale-one'), 'paused\n');
    withDb(db => db.prepare("INSERT INTO tool_state (tool_id, state, redirect_to, updated) VALUES ('beta', 'retired', 'alpha', 1)").run());
    const sync = env => spawnSync(process.execPath, [CLI, 'sync-tool-state'], {
      encoding: 'utf8', timeout: 30_000, env: { ...process.env, TOOLS_DB: dbFile, ...env },
    });
    const r = sync({ TOOLS_DIR: path.join(web, 'tools'), OT_TOOLSTATE_DIR: state });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /2 tool\(s\) not live \(1 draft\); markers written 2, removed 1; sitemap written/);
    assert.deepEqual(fs.readdirSync(state).sort(), ['beta', 'next-thing', 'sitemap.xml']);
    assert.equal(fs.readFileSync(path.join(state, 'next-thing'), 'utf8'), 'hidden\n');
    const xml = fs.readFileSync(path.join(state, 'sitemap.xml'), 'utf8');
    assert.ok(xml.includes('/tools/alpha/') && !xml.includes('/tools/beta/'));
    assert.match(sync({ TOOLS_DIR: path.join(web, 'tools'), OT_TOOLSTATE_DIR: state }).stdout, /written 0, removed 0; sitemap unchanged/, 'idempotent');
    const bad = sync({ TOOLS_DIR: path.join(web, 'tools'), OT_TOOLSTATE_DIR: path.join(dir, 'missing') });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /not written/);
  });

  test('set-state puts a tool back to live (audited as the CLI), rebuilds the markers and sitemap, and refuses everything else', () => {
    const web = path.join(dir, 'www-ss');
    const state = path.join(dir, 'toolstate-ss');
    fs.mkdirSync(path.join(web, 'tools'), { recursive: true });
    fs.mkdirSync(path.join(web, 'js'));
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(web, 'js', 'common.js'), `const OT_TOOLS = [
  { name: 'A', path: 'alpha', cat: 'c', icon: 'a', desc: 'x' },
  { name: 'B', path: 'beta', cat: 'c', icon: 'b', desc: 'y' },
  { name: 'N', path: 'next-thing', cat: 'c', icon: 'n', desc: 'z', release: 'draft' },
];
`);
    fs.writeFileSync(path.join(web, 'sitemap.xml'), [
      '<urlset>',
      '  <url><loc>https://t.example/tools/alpha/</loc></url>',
      '  <url><loc>https://t.example/tools/beta/</loc></url>',
      '</urlset>', '',
    ].join('\n'));
    withDb(db => {
      db.exec('DELETE FROM tool_state');
      db.prepare("INSERT INTO tool_state (tool_id, state, message, updated) VALUES ('beta', 'hidden', 'mistake', 1)").run();
    });
    const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8', timeout: 30_000, env: { ...process.env, TOOLS_DB: dbFile, TOOLS_DIR: path.join(web, 'tools'), OT_TOOLSTATE_DIR: state },
    });
    assert.equal(cli('sync-tool-state').status, 0);
    assert.deepEqual(fs.readdirSync(state).sort(), ['beta', 'next-thing', 'sitemap.xml']);
    assert.ok(!fs.readFileSync(path.join(state, 'sitemap.xml'), 'utf8').includes('/tools/beta/'));

    const r = cli('set-state', 'beta', 'live');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /beta: hidden -> live\./);
    assert.match(r.stdout, /Purge Cloudflare by hand for \/tools\/beta\//);
    assert.deepEqual(fs.readdirSync(state).sort(), ['next-thing', 'sitemap.xml'], 'the marker is gone, the draft stays hidden');
    assert.ok(fs.readFileSync(path.join(state, 'sitemap.xml'), 'utf8').includes('/tools/beta/'), 'back in the sitemap');
    withDb(db => {
      assert.equal(db.prepare("SELECT COUNT(*) n FROM tool_state WHERE tool_id = 'beta'").get().n, 0);
      const a = db.prepare("SELECT * FROM admin_audit WHERE action = 'tool.state' AND target = 'beta'").get();
      assert.equal(a.ip, 'cli');
      assert.equal(JSON.parse(a.before_json).state, 'hidden');
    });

    assert.match(cli('set-state', 'beta', 'live').stdout, /beta was already live/);
    withDb(db => assert.equal(db.prepare("SELECT COUNT(*) n FROM admin_audit WHERE action = 'tool.state'").get().n, 1, 'nothing to audit when nothing changed'));
    assert.match(cli('set-state', 'next-thing', 'live').stdout, /draft in the registry/);
    assert.equal(cli('set-state', 'no-such-tool', 'live').status, 1);
    assert.equal(cli('set-state', 'beta').status, 2, 'a state is required');
    assert.equal(cli('set-state', 'beta', 'paused').status, 2, 'only live can be set from here');
    assert.equal(cli('set-state').status, 2);
    assert.equal(cli('set-state', '../etc', 'live').status, 1);
  });

  test('mark-drafts writes only the draft markers from a registry file, with no database and no deletions', () => {
    const state = path.join(dir, 'toolstate-md');
    fs.mkdirSync(state);
    const reg = path.join(dir, 'common-md.js');
    fs.writeFileSync(reg, `const OT_TOOLS = [
  { name: 'A', path: 'alpha', cat: 'c', icon: 'a', desc: 'x' },
  { name: 'N', path: 'next-thing', cat: 'c', icon: 'n', desc: 'z', release: 'draft' },
  { name: 'R', path: 'retired-draft', cat: 'c', icon: 'r', desc: 'w', release: 'draft' },
];
`);
    fs.writeFileSync(path.join(state, 'retired-draft'), 'retired\n');
    fs.writeFileSync(path.join(state, 'other'), 'paused\n');
    const mark = (file, stateDir) => spawnSync(process.execPath, [CLI, 'mark-drafts', file], {
      encoding: 'utf8', timeout: 30_000, env: { ...process.env, TOOLS_DB: path.join(dir, 'never-created.db'), OT_TOOLSTATE_DIR: stateDir },
    });
    const r = mark(reg, state);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Draft tools: 2; markers written 1\./);
    assert.deepEqual(fs.readdirSync(state).sort(), ['next-thing', 'other', 'retired-draft']);
    assert.equal(fs.readFileSync(path.join(state, 'next-thing'), 'utf8'), 'hidden\n');
    assert.equal(fs.readFileSync(path.join(state, 'retired-draft'), 'utf8'), 'retired\n', 'an existing marker is left alone');
    assert.equal(fs.existsSync(path.join(dir, 'never-created.db')), false, 'no database is opened');
    assert.match(mark(reg, state).stdout, /markers written 0\./, 'idempotent');
    assert.equal(mark(path.join(dir, 'nope.js'), state).status, 1);
    assert.equal(mark(reg, path.join(dir, 'missing')).status, 1, 'no marker directory: refused');
    fs.writeFileSync(path.join(dir, 'empty.js'), 'const OT_TOOLS = [\n];\n');
    assert.equal(mark(path.join(dir, 'empty.js'), state).status, 1, 'an empty registry is refused');
    assert.equal(spawnSync(process.execPath, [CLI, 'mark-drafts'], { encoding: 'utf8', timeout: 30_000 }).status, 2);
  });

  test('yt-engine status|home|vps reads and switches the download engine, audited as the CLI', () => {
    const st = run(['yt-engine', 'status']);
    assert.equal(st.status, 0, st.stderr);
    assert.match(st.stdout, /Download engine\s+: home/);
    assert.match(st.stdout, /Download codes\s+: required/);
    assert.match(st.stdout, /Home worker\s+: no key yet/);
    assert.match(st.stdout, /Queue\s+: 0 queued, 0 running/);

    const vps = run(['yt-engine', 'vps']);
    assert.equal(vps.status, 0, vps.stderr);
    assert.match(vps.stdout, /Download engine: home -> vps\./);
    assert.match(run(['yt-engine', 'status']).stdout, /Download engine\s+: vps/);
    assert.match(run(['yt-engine', 'vps']).stdout, /vps \(unchanged\)/);

    const home = run(['yt-engine', 'home']);
    assert.equal(home.status, 0, home.stderr);
    assert.match(home.stdout, /vps -> home/);
    assert.match(home.stdout, /no worker key exists yet/);
    withDb(db => {
      const rows = db.prepare("SELECT * FROM admin_audit WHERE action = 'youtube.settings' ORDER BY id").all();
      assert.equal(rows.length, 3);
      assert.ok(rows.every(r => r.ip === 'cli' && r.target === 'yt-engine'));
      assert.deepEqual([JSON.parse(rows[0].before_json).engine, JSON.parse(rows[0].after_json).engine], ['home', 'vps']);
      db.prepare('INSERT INTO yt_worker (id, key_hash, rotated, last_seen, info_json) VALUES (1, ?, ?, ?, ?)')
        .run('0'.repeat(64), Date.now(), Date.now() - 5000, JSON.stringify({ version: '1.2.3', ytdlp: '2026.11.20' }));
    });
    assert.match(run(['yt-engine', 'status']).stdout, /Home worker\s+: online, last seen \d+ s ago \(worker 1\.2\.3, yt-dlp 2026\.11\.20\)/);

    assert.equal(run(['yt-engine']).status, 2);
    assert.equal(run(['yt-engine', 'cloud']).status, 2);
  });
});
