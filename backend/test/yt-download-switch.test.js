'use strict';

// The YouTube Downloader's server-download switch: lib/yt-download-switch.js (validation, reader,
// marker file), the admin GET /settings + PUT /settings/yt-download, the dashboard's yt item,
// and the CLI's yt-download / sync-tool-state.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../db/schema');
const { setupAdmin, OK_IP } = require('./helpers/admin-harness');
const sw = require('../lib/yt-download-switch');
const toolFiles = require('../lib/tool-state-files');
const { makeHealth } = require('../admin/lib/health-probes');

const CLI = path.join(__dirname, '..', 'admin', 'cli.js');

let tmp;
before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-yt-switch-')); });
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const freshDir = name => { const d = path.join(tmp, name); fs.mkdirSync(d); return d; };
const marker = dir => path.join(dir, sw.MARKER);

describe('validateYtDownload', () => {
  test('accepts a boolean and keeps only `enabled`', () => {
    assert.deepEqual(sw.validateYtDownload({ enabled: false, extra: 1 }), { ok: true, value: { enabled: false } });
    assert.deepEqual(sw.validateYtDownload({ enabled: true }), { ok: true, value: { enabled: true } });
  });
  test('refuses anything that is not exactly a boolean', () => {
    for (const bad of [null, undefined, [], 'off', {}, { enabled: 'false' }, { enabled: 0 }, { enabled: 1 }, { enabled: null }, [{ enabled: true }]]) {
      assert.equal(sw.validateYtDownload(bad).ok, false, JSON.stringify(bad));
    }
  });
});

describe('makeYtDownloadReader', () => {
  test('a missing, unparsable or malformed row reads as enabled', () => {
    const db = new DatabaseSync(':memory:');
    schema.init(db);
    const r = sw.makeYtDownloadReader(db);
    assert.deepEqual(r.get(), { enabled: true });
    const put = v => db.prepare('INSERT INTO admin_settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json').run(sw.KEY, v);
    put('{not json');
    assert.deepEqual(r.get(), { enabled: true });
    put(JSON.stringify({ enabled: 'false' }));
    assert.deepEqual(r.get(), { enabled: true }, 'a quoted "false" is not off');
    put(JSON.stringify({ enabled: false }));
    assert.deepEqual(r.get(), { enabled: false });
    db.close();
  });
});

describe('syncMarker', () => {
  test('writes the marker while off, removes it while on, and is idempotent', () => {
    const d = freshDir('sync');
    assert.equal(sw.syncMarker(d, false), 'written');
    assert.equal(fs.readFileSync(marker(d), 'utf8'), 'off\n');
    assert.equal(sw.markerPresent(d), true);
    assert.equal(sw.syncMarker(d, false), 'unchanged');
    assert.equal(sw.syncMarker(d, true), 'removed');
    assert.equal(sw.markerPresent(d), false);
    assert.equal(sw.syncMarker(d, true), 'unchanged');
    assert.deepEqual(fs.readdirSync(d), [], 'no temporary file left behind');
  });
  test('refuses a relative or missing directory, and throws on a directory that does not exist', () => {
    assert.throws(() => sw.syncMarker('relative/dir', false), /not set/);
    assert.throws(() => sw.syncMarker(null, false), /not set/);
    assert.throws(() => sw.syncMarker(path.join(tmp, 'nope'), false), e => e.code === 'ENOENT');
  });
  test('the tool-state sync never lists or removes the marker (its name has a dot)', () => {
    const d = freshDir('coexist');
    sw.syncMarker(d, false);
    fs.writeFileSync(path.join(d, 'stale-tool'), 'paused\n');
    assert.deepEqual(toolFiles.listMarkers(d), ['stale-tool']);
    const r = toolFiles.syncMarkers(d, new Map([['alpha', 'paused']]));
    assert.deepEqual(r.removed, ['stale-tool']);
    assert.ok(fs.existsSync(marker(d)), 'yt-download.off survives a tool-state sync');
    toolFiles.syncMarkers(d, new Map());
    assert.deepEqual(fs.readdirSync(d), [sw.MARKER]);
  });
});

describe('admin routes', () => {
  let ctx, state;
  before(async () => {
    state = freshDir('admin-state');
    ctx = await setupAdmin({ toolsExtra: { stateDir: state } });
  });
  after(async () => { await ctx.close(); });

  test('nothing saved: on, and the (absent) marker agrees', async () => {
    const g = await ctx.req('GET', '/settings');
    assert.equal(g.status, 200);
    assert.deepEqual(g.json.ytDownload, { enabled: true, markerOk: true });
  });

  test('off writes the row, the audit row and the marker; on removes the marker', async () => {
    const off = await ctx.req('PUT', '/settings/yt-download', { body: { enabled: false } });
    assert.equal(off.status, 200, off.text);
    assert.deepEqual(off.json, { ok: true, ytDownload: { enabled: false, markerOk: true }, warnings: [] });
    assert.ok(fs.existsSync(marker(state)));
    assert.deepEqual((await ctx.req('GET', '/settings')).json.ytDownload, { enabled: false, markerOk: true });

    const on = await ctx.req('PUT', '/settings/yt-download', { body: { enabled: true } });
    assert.equal(on.status, 200);
    assert.deepEqual(on.json.ytDownload, { enabled: true, markerOk: true });
    assert.ok(!fs.existsSync(marker(state)));

    const a = ctx.db.prepare("SELECT * FROM admin_audit WHERE action = 'settings.yt_download' ORDER BY id").all();
    assert.equal(a.length, 2);
    assert.deepEqual(JSON.parse(a[0].before_json), { enabled: true });
    assert.deepEqual(JSON.parse(a[0].after_json), { enabled: false });
    assert.deepEqual(JSON.parse(a[1].after_json), { enabled: true });
    assert.equal(a[1].ip, OK_IP);
  });

  test('a marker removed by hand shows as not matching', async () => {
    await ctx.req('PUT', '/settings/yt-download', { body: { enabled: false } });
    fs.unlinkSync(marker(state));
    assert.deepEqual((await ctx.req('GET', '/settings')).json.ytDownload, { enabled: false, markerOk: false });
    await ctx.req('PUT', '/settings/yt-download', { body: { enabled: true } });
  });

  test('anything but {enabled: boolean} is refused and changes nothing', async () => {
    const n = () => ctx.db.prepare("SELECT COUNT(*) n FROM admin_audit WHERE action = 'settings.yt_download'").get().n;
    const before = n();
    for (const body of [{}, { enabled: 'false' }, { enabled: 0 }, [], { enabled: null }]) {
      const r = await ctx.req('PUT', '/settings/yt-download', { body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.json.error, 'invalid');
    }
    assert.equal(n(), before);
    assert.equal((await ctx.req('GET', '/settings')).json.ytDownload.enabled, true);
  });

  test('needs a session and the CSRF header', async () => {
    assert.notEqual((await ctx.req('PUT', '/settings/yt-download', { cookie: null, body: { enabled: false } })).status, 200);
    assert.notEqual((await ctx.req('PUT', '/settings/yt-download', { headers: { 'x-ot-admin': null }, body: { enabled: false } })).status, 200);
    assert.ok(!fs.existsSync(marker(state)));
  });
});

describe('admin route with an unusable tool-state directory', () => {
  let ctx;
  before(async () => { ctx = await setupAdmin({ toolsExtra: { stateDir: path.join(tmp, 'does-not-exist') } }); });
  after(async () => { await ctx.close(); });

  test('the value is stored, the answer is 200 with a warning, and the page sees markerOk false', async () => {
    const r = await ctx.req('PUT', '/settings/yt-download', { body: { enabled: false } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.ytDownload.enabled, false);
    assert.equal(r.json.ytDownload.markerOk, false);
    assert.equal(r.json.warnings.length, 1);
    assert.match(r.json.warnings[0], /Stored but not applied.*Option 6 → n/);
    assert.ok(ctx.db.prepare("SELECT 1 FROM admin_audit WHERE action = 'settings.yt_download'").get());
  });
});

describe('dashboard yt item', () => {
  // Port 9 (discard) on 127.0.0.1 refuses at once on a box that does not run it.
  const opts = { apiPort: 9, ytPort: 9, turnPort: null, dataDir: os.tmpdir(), timeoutMs: 500 };

  test('reads off (not down) while the switch is off, without probing yt-server', async () => {
    const h = makeHealth({ ...opts, ytOff: () => true });
    const yt = (await h.check()).items.find(i => i.key === 'yt');
    assert.equal(yt.state, 'off');
    assert.match(yt.detail, /switched off in Settings/);
  });
  test('probes as before while on, and when the switch cannot be read', async () => {
    for (const ytOff of [() => false, () => { throw new Error('db gone'); }, null]) {
      const yt = (await makeHealth({ ...opts, ytOff }).check()).items.find(i => i.key === 'yt');
      assert.equal(yt.state, 'down');
    }
  });
});

describe('CLI', () => {
  let dbFile, state;
  before(() => {
    dbFile = path.join(tmp, 'cli.db');
    state = freshDir('cli-state');
  });
  const run = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8', timeout: 30_000, env: { ...process.env, TOOLS_DB: dbFile, OT_TOOLSTATE_DIR: state, ...env },
  });
  const withDb = fn => { const db = new DatabaseSync(dbFile); try { return fn(db); } finally { db.close(); } };

  test('usage errors exit 2', () => {
    assert.equal(run(['yt-download']).status, 2);
    assert.equal(run(['yt-download', 'maybe']).status, 2);
  });

  test('off / status / on: row audited as the CLI, marker written and removed', () => {
    let r = run(['yt-download', 'status']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /on; marker absent\./);

    r = run(['yt-download', 'off']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /off \(marker written\)/);
    assert.ok(fs.existsSync(marker(state)));
    assert.match(run(['yt-download', 'status']).stdout, /off; marker present\./);

    r = run(['yt-download', 'on']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /on \(marker removed\)/);
    assert.ok(!fs.existsSync(marker(state)));

    withDb(db => {
      const a = db.prepare("SELECT * FROM admin_audit WHERE action = 'settings.yt_download' ORDER BY id").all();
      assert.equal(a.length, 2);
      assert.ok(a.every(x => x.ip === 'cli'));
      assert.deepEqual(JSON.parse(a[0].after_json), { enabled: false });
    });
  });

  test('status reports a marker that does not match', () => {
    assert.equal(run(['yt-download', 'off']).status, 0);
    fs.unlinkSync(marker(state));
    assert.match(run(['yt-download', 'status']).stdout, /does not match/);
  });

  test('a marker that cannot be written: stored, exit 1, the reason on stderr', () => {
    const r = run(['yt-download', 'off'], { OT_TOOLSTATE_DIR: path.join(tmp, 'cli-missing') });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /is stored, but the marker .* could not be written/);
  });

  test('sync-tool-state re-creates a wiped marker from the row', () => {
    // The row is off (previous tests); the marker was deleted by hand above.
    assert.ok(!fs.existsSync(marker(state)));
    const web = path.join(tmp, 'www');
    fs.mkdirSync(path.join(web, 'tools'), { recursive: true });
    fs.mkdirSync(path.join(web, 'js'));
    fs.writeFileSync(path.join(web, 'js', 'common.js'), "const OT_TOOLS = [\n  { name: 'A', path: 'alpha', cat: 'c', icon: 'a', desc: 'x' },\n];\n");
    fs.writeFileSync(path.join(web, 'sitemap.xml'), '<urlset>\n  <url><loc>https://t.example/tools/alpha/</loc></url>\n</urlset>\n');
    const r = run(['sync-tool-state'], { TOOLS_DIR: path.join(web, 'tools') });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /YouTube server downloads: off \(marker written\)/);
    assert.ok(fs.existsSync(marker(state)));
    assert.match(run(['sync-tool-state'], { TOOLS_DIR: path.join(web, 'tools') }).stdout, /marker unchanged/);
    assert.ok(fs.existsSync(marker(state)), 'the tool-state part of the sync leaves it alone');
  });
});
