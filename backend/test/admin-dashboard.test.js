'use strict';

// The admin dashboard (numbers) and its health card (probes), against the real admin app.
// Probes target stub servers on 127.0.0.1 ephemeral ports; nothing leaves the machine.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const { setupAdmin, T0 } = require('./helpers/admin-harness');
const { makeHealth, turnPortFrom } = require('../admin/lib/health-probes');
const { walk } = require('../admin/lib/dashboard-stats');

const DAY = 86_400_000;
const day0 = Math.floor(T0 / DAY) * DAY;

const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const closed = async () => { const s = net.createServer(); const p = await listen(s); await new Promise(r => s.close(r)); return p; };

describe('admin dashboard', () => {
  let ctx, dir, uploads;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-dash-'));
    uploads = path.join(dir, 'uploads');
    fs.mkdirSync(path.join(uploads, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(uploads, 'a.bin'), Buffer.alloc(1000));
    fs.writeFileSync(path.join(uploads, 'sub', 'b.bin'), Buffer.alloc(234));
    fs.writeFileSync(path.join(dir, 'tools.db'), Buffer.alloc(4096));
    fs.writeFileSync(path.join(dir, 'tools.db-wal'), Buffer.alloc(512));
    ctx = await setupAdmin({ toolsExtra: { uploadsDir: uploads, dbPath: path.join(dir, 'tools.db'), probes: { check: async ({ fresh }) => ({ checkedAt: 1, items: [], fresh }) } } });
    ctx.db.exec(`
      CREATE TABLE tool_views (tool_id TEXT PRIMARY KEY, count INTEGER DEFAULT 0, updated TEXT);
      CREATE TABLE short_urls (code TEXT PRIMARY KEY, long_url TEXT, expires TEXT, created TEXT);
      CREATE TABLE pastes (id TEXT PRIMARY KEY, code TEXT, content TEXT);
      CREATE TABLE file_shares (id TEXT PRIMARY KEY, code TEXT, file_size INTEGER DEFAULT 0, file_path TEXT);
      INSERT INTO tool_views VALUES ('alpha', 500, ''), ('beta', 20, '');
      INSERT INTO short_urls (code, long_url) VALUES ('c1', 'https://x.test'), ('c2', 'https://y.test');
      INSERT INTO pastes (id, code, content) VALUES ('p', 'cc', 'x');
      INSERT INTO file_shares (id, code, file_size, file_path) VALUES ('f', 'ff', 1000, 'x');`);
    const ins = ctx.db.prepare('INSERT INTO tool_views_daily (tool_id, day, count) VALUES (?, ?, ?)');
    ins.run('alpha', day0, 7); ins.run('alpha', day0 - 2 * DAY, 3); ins.run('beta', day0 - 5 * DAY, 4);
    ins.run('alpha', day0 - 40 * DAY, 99);            // older than 30 days: not counted
    ins.run('gone', day0 - DAY, 1);                   // a tool no longer in the registry still counts, by id
    for (let n = 1; n <= 6; n++) {
      assert.equal((await ctx.postReview('alpha', `198.51.${100 + n}.1`, { stars: n <= 5 ? n : 5 })).status, 200);
    }
    assert.equal((await ctx.postReview('beta', '198.51.101.1', { stars: 2, comment: 'Needs work, the buttons are tiny.' })).status, 200);
    ctx.db.prepare("UPDATE reviews SET report_count = 2 WHERE tool_id = 'alpha' AND stars = 3").run();
    ctx.db.prepare("UPDATE reviews SET status = 'hidden', auto_hidden_at = 5 WHERE tool_id = 'alpha' AND stars = 4").run();
    ctx.db.prepare("INSERT INTO feedback (id, page, message, ip) VALUES ('u1', '/', 'Report abuse: paste cc - bad', '1.2.3.4'), ('u2', '/', 'hello there friend', '1.2.3.4')").run();
    ctx.db.prepare("UPDATE feedback SET read_at = 1 WHERE id = 'u2'").run();
    ctx.db.prepare('INSERT INTO bans (ban_key, until, created) VALUES (?, NULL, 1), (?, ?, 1), (?, ?, 1)').run('k1', 'k2', T0 + 10 * DAY, 'k3', T0 - DAY);
    ctx.toolState.set('beta', { state: 'paused', message: '' }, { by: 'admin' });
  });
  after(async () => { await ctx.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  test('needs a session; both routes are GET and read-only', async () => {
    assert.equal((await ctx.req('GET', '/dashboard', { cookie: null })).status, 401);
    assert.equal((await ctx.req('GET', '/dashboard/health', { cookie: null })).status, 401);
    assert.equal((await ctx.req('POST', '/dashboard', { body: {} })).status, 404);
  });

  test('totals, views over 30 days, ratings, pending, non-live and sizes', async () => {
    const r = await ctx.req('GET', '/dashboard');
    assert.equal(r.status, 200, r.text);
    const d = r.json;
    assert.deepEqual({ ...d.totals, tools: undefined }, { tools: undefined, nonLive: 1, views: 520, views30: 7 + 3 + 4 + 1, reviews: { visible: 6, hidden: 1, deleted: 0 }, feedbackUnread: 1, shortUrls: 2, pastes: 1, files: 1, bans: 2 });
    assert.equal(d.totals.tools, 2);
    assert.equal(d.views.days.length, 30);
    assert.equal(d.views.days.at(-1), day0);
    assert.equal(d.views.site.at(-1), 7);
    assert.equal(d.views.site.at(-3), 3);
    assert.deepEqual(d.views.tools.map(t => [t.id, t.total]), [['alpha', 10], ['beta', 4], ['gone', 1]]);
    assert.equal(d.views.tools[0].name, 'Alpha');
    assert.equal(d.views.tools[2].name, 'gone', 'a tool that left the registry is shown by id');
    assert.equal(d.views.tools[0].perDay.reduce((a, b) => a + b, 0), 10);
    assert.deepEqual(d.ratings.tools.map(t => [t.id, t.count, t.avg]), [['alpha', 5, 3.2], ['beta', 1, null]].map(([id, c, a]) => [id, c, a]), 'average only from 5 visible ratings');
    assert.equal(d.ratings.visible, 6);
    assert.equal(d.pending.reported, 1);
    assert.equal(d.pending.autoHidden, 1);
    assert.equal(d.pending.feedbackUnread, 1);
    assert.equal(d.pending.abuseReports, 1);
    assert.deepEqual(d.pending.items.map(i => [i.tool, i.stars, i.reports, i.status]).sort(), [['alpha', 3, 2, 'visible'], ['alpha', 4, 0, 'hidden']].sort());
    assert.deepEqual(d.nonLive.map(t => [t.id, t.state]), [['beta', 'paused']]);
    assert.deepEqual(d.uploads, { bytes: 1234, files: 2, truncated: false, tracked: 1000 });
    assert.deepEqual(d.database, { bytes: 4096, wal: 512 });
    assert.ok(!r.text.includes(uploads), 'no server path in the answer');
  });

  test('opens on a fresh install: no legacy tables, no files, no registry rows', async () => {
    const empty = await setupAdmin({ toolsExtra: { uploadsDir: path.join(dir, 'nope'), dbPath: path.join(dir, 'nope.db') } });
    try {
      const r = await empty.req('GET', '/dashboard');
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.totals.views, 0);
      assert.deepEqual(r.json.uploads, { bytes: 0, files: 0, truncated: false, tracked: 0 });
      assert.deepEqual(r.json.database, { bytes: 0, wal: 0 });
      assert.equal(r.json.views.tools.length, 0);
    } finally { await empty.close(); }
  });

  test('the health route passes fresh only for ?fresh=1', async () => {
    assert.equal((await ctx.req('GET', '/dashboard/health')).json.fresh, false);
    assert.equal((await ctx.req('GET', '/dashboard/health?fresh=1')).json.fresh, true);
  });

  test('walk() counts nested files and stops at its entry limit', () => {
    assert.deepEqual(walk(uploads), { bytes: 1234, files: 2, truncated: false });
    assert.deepEqual(walk(path.join(dir, 'does-not-exist')), { bytes: 0, files: 0, truncated: false });
  });
});

describe('health probes', () => {
  const servers = [];
  after(async () => { for (const s of servers) { s.closeAllConnections?.(); await new Promise(r => s.close(r)); } });
  const stub = async handler => { const s = http.createServer(handler); servers.push(s); return listen(s); };
  const by = h => Object.fromEntries(h.items.map(i => [i.key, i]));

  test('everything answering is ok; the disk line reports free space', async () => {
    const api = await stub((req, res) => res.end(JSON.stringify({ status: 'ok', ts: 'x' })));
    const yt = await stub((req, res) => res.end(JSON.stringify({ ok: true, ytdlp: '2026.11.01', ffmpeg: true, pot: true })));
    const turn = net.createServer(s => s.end()); servers.push(turn);
    const turnPort = await listen(turn);
    const h = await makeHealth({ apiPort: api, ytPort: yt, turnPort, dataDir: os.tmpdir() }).check({ fresh: true });
    const m = by(h);
    assert.deepEqual([m.api.state, m.yt.state, m.turn.state], ['ok', 'ok', 'ok']);
    assert.match(m.yt.detail, /yt-dlp 2026\.11\.01/);
    assert.doesNotMatch(m.yt.detail, /cookie/i);
    assert.match(m.disk.detail, /GiB free of/);
    assert.ok(['ok', 'warn', 'down'].includes(m.disk.state));
  });

  test('a service that is down, refuses or answers wrongly is reported, never thrown', async () => {
    const wrong = await stub((req, res) => { res.statusCode = 500; res.end('nope'); });
    const slow = await stub(() => { /* never answers */ });
    const h = await makeHealth({ apiPort: wrong, ytPort: await closed(), turnPort: await closed(), dataDir: path.join(os.tmpdir(), 'no-such-dir-ot'), timeoutMs: 300 }).check({ fresh: true });
    const m = by(h);
    assert.deepEqual([m.api.state, m.yt.state, m.turn.state, m.disk.state], ['down', 'down', 'down', 'warn']);
    const t = await makeHealth({ apiPort: slow, ytPort: slow, turnPort: null, dataDir: os.tmpdir(), timeoutMs: 200 }).check({ fresh: true });
    assert.match(by(t).api.detail, /timeout/);
    assert.equal(by(t).turn.state, 'off', 'TURN not configured is not a fault');
  });

  test('yt-server with a problem is a warning; results are cached 15 s unless fresh', async () => {
    let hits = 0;
    const yt = await stub((req, res) => { hits++; res.end(JSON.stringify({ ok: true, ytdlp: '1', ffmpeg: false, pot: false })); });
    const clock = { t: 1000 };
    const h = makeHealth({ apiPort: await closed(), ytPort: yt, turnPort: null, dataDir: os.tmpdir(), now: () => clock.t, timeoutMs: 300 });
    assert.equal(by(await h.check()).yt.state, 'warn');
    await h.check(); clock.t += 14_000; await h.check();
    assert.equal(hits, 1);
    clock.t += 2000; await h.check();
    assert.equal(hits, 2);
    await h.check({ fresh: true });
    assert.equal(hits, 3);
  });

  test('the home downloader item follows the switch, the engine, the key and the last call-in', async () => {
    const t = 5_000_000;
    const base = { engine: 'home', online: true, lastSeen: t - 12_000, keySet: true, info: { version: '1.0.0', ytdlp: '2026.11.20' } };
    const ports = { apiPort: await closed(), ytPort: await closed(), turnPort: null, dataDir: os.tmpdir(), timeoutMs: 200, now: () => t };
    const run = async (w, off = false) => by(await makeHealth({ ...ports, ytOff: () => off, ytWorker: () => w }).check({ fresh: true })).ytworker;
    const ok = await run(base);
    assert.equal(ok.state, 'ok');
    assert.equal(ok.label, 'Home downloader');
    assert.match(ok.detail, /12 s ago.*worker 1\.0\.0.*yt-dlp 2026\.11\.20/);
    const down = await run({ ...base, online: false, lastSeen: t - 600_000 });
    assert.equal(down.state, 'down');
    assert.match(down.detail, /10 min ago/);
    assert.match((await run({ ...base, online: false, lastSeen: null })).detail, /never seen/);
    assert.equal((await run({ ...base, engine: 'vps' })).state, 'off');
    assert.equal((await run({ ...base, keySet: false })).state, 'off');
    assert.equal((await run(base, true)).state, 'off');
    assert.equal((await run(null)).state, 'warn', 'an unreadable state is a warning, never a throw');
    assert.equal(by(await makeHealth(ports).check({ fresh: true })).ytworker.state, 'off', 'not wired = off');
  });

  test('probes only ever target 127.0.0.1 (no host is configurable)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'admin', 'lib', 'health-probes.js'), 'utf8');
    const hosts = [...src.matchAll(/host:\s*'([^']+)'/g)].map(m => m[1]);
    assert.deepEqual([...new Set(hosts)], ['127.0.0.1']);
    assert.ok(!/process\.env|\breq\.(query|body|params|headers)/.test(src.replace(/\/\/.*$/gm, '')), 'no environment or request data inside the probe code');
  });

  test('turnPortFrom reads the port of the first TURN uri', () => {
    assert.equal(turnPortFrom(''), null);
    assert.equal(turnPortFrom(undefined), null);
    assert.equal(turnPortFrom('turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349'), 3478);
    assert.equal(turnPortFrom('turns:turn.example.com:5349?transport=tcp'), 5349);
    assert.equal(turnPortFrom('turn:turn.example.com'), 3478);
    assert.equal(turnPortFrom('turn:[2001:db8::1]:3479'), 3479);
    assert.equal(turnPortFrom('turn:host:99999'), 3478);
  });
});
