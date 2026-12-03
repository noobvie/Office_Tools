'use strict';

// The admin YouTube page routes against the real admin app: download codes (shown once, CRUD),
// engine settings (out-of-range refused), the write-only proxy, worker key rotation, the cache
// purge and the recent jobs. Every write must leave one audit row and no secret anywhere but the
// one response that hands it out.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { setupAdmin } = require('./helpers/admin-harness');
const { makeWorkerAuth } = require('../lib/yt-worker-auth');
const { makeYtCodes } = require('../lib/yt-codes');
const ytSettings = require('../lib/yt-settings');

const SECRET = 'y'.repeat(48);
const PROXY = 'socks5h://alice:s3cr3t-pa55@proxy.example.net:1080';

const audits = (db, action) => db.prepare('SELECT * FROM admin_audit WHERE action = ? ORDER BY id').all(action);
const allAuditText = db => JSON.stringify(db.prepare('SELECT * FROM admin_audit').all());

describe('admin YouTube page', () => {
  let ctx, dir;
  const seen = [];                         // every response body, to prove a secret never comes back
  const call = async (method, p, body) => {
    const r = await ctx.req(method, p, body === undefined ? {} : { body });
    seen.push({ p, method, text: r.text });
    return r;
  };

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-admin-yt-'));
    fs.mkdirSync(path.join(dir, 'files'));
    fs.mkdirSync(path.join(dir, 'staging'));
    ctx = await setupAdmin({ toolsExtra: { yt: { secret: SECRET, dataDir: dir } } });
  });
  after(async () => { await ctx.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  test('every route needs a session; writes need the CSRF header', async () => {
    for (const [m, p] of [['GET', '/youtube'], ['GET', '/youtube/codes'], ['GET', '/youtube/jobs'], ['PUT', '/youtube/settings'],
      ['PUT', '/youtube/proxy'], ['DELETE', '/youtube/proxy'], ['POST', '/youtube/worker/rotate'], ['POST', '/youtube/cache/purge'],
      ['POST', '/youtube/codes'], ['PATCH', '/youtube/codes/1'], ['DELETE', '/youtube/codes/1']]) {
      assert.equal((await ctx.req(m, p, { cookie: null, body: m === 'GET' || m === 'DELETE' ? undefined : {} })).status, 401, `${m} ${p}`);
    }
    const r = await ctx.req('POST', '/youtube/worker/rotate', { headers: { 'x-ot-admin': null } });
    assert.deepEqual([r.status, r.json.error], [403, 'csrf']);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM yt_worker').get().n, 0, 'nothing was written');
  });

  test('GET /youtube shows defaults, ranges, an idle worker, empty queue and cache', async () => {
    const r = await call('GET', '/youtube');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.settings, ytSettings.DEFAULTS);
    assert.deepEqual(r.json.ranges.chunkMiB, [1, 64]);
    assert.equal(r.json.proxy, 'not_set');
    assert.equal(r.json.configured.secret, true);
    assert.deepEqual({ online: r.json.worker.online, keySet: r.json.worker.keySet, currentJob: r.json.worker.currentJob }, { online: false, keySet: false, currentJob: null });
    assert.deepEqual(r.json.cache, { bytes: 0, files: 0, capBytes: 20 * 1024 ** 3 });
    assert.equal(r.json.queue.queued, 0);
  });

  test('settings: partial save is audited; unknown keys, wrong types and out-of-range values are refused with the reason', async () => {
    const ok = await call('PUT', '/youtube/settings', { engine: 'vps', maxHeight: 720, codesRequired: false });
    assert.equal(ok.status, 200);
    assert.deepEqual([ok.json.settings.engine, ok.json.settings.maxHeight, ok.json.settings.codesRequired, ok.json.settings.chunkMiB], ['vps', 720, false, 32]);
    const a = audits(ctx.db, 'youtube.settings');
    assert.equal(a.length, 1);
    assert.deepEqual([JSON.parse(a[0].before_json).engine, JSON.parse(a[0].after_json).engine, a[0].target], ['home', 'vps', 'yt-engine']);

    for (const [body, re] of [
      [{ chunkMiB: 65 }, /chunkMiB must be a whole number from 1 to 64/],
      [{ maxHeight: 100 }, /maxHeight must be a whole number from 144 to 4320/],
      [{ vpsConcurrency: 1.5 }, /vpsConcurrency/],
      [{ maxQueued: '30' }, /maxQueued/],
      [{ engine: 'cloud' }, /engine must be "home" or "vps"/],
      [{ codesRequired: 'yes' }, /codesRequired must be true or false/],
      [{ cookies: 'x' }, /unknown setting "cookies"/],
    ]) {
      const r = await call('PUT', '/youtube/settings', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.json.error, 'invalid');
      assert.match(r.json.detail, re);
      assert.ok(Array.isArray(r.json.errors) && r.json.errors.length >= 1);
    }
    const two = await call('PUT', '/youtube/settings', { chunkMiB: 0, maxFileGB: 51 });
    assert.equal(two.json.errors.length, 2, 'every bad field is named');
    assert.equal((await call('PUT', '/youtube/settings', {})).status, 400);
    assert.equal(audits(ctx.db, 'youtube.settings').length, 1, 'a refused save writes nothing');
    assert.equal(ytSettings.readEngineSettings(ctx.db).maxHeight, 720);
    await call('PUT', '/youtube/settings', { engine: 'home', codesRequired: true, maxHeight: 1080 });
  });

  test('proxy: write-only, encrypted, validated, never in a response or the audit log', async () => {
    for (const [url, code] of [['ftp://h:1', 'proxy_scheme'], ['http://h:1/path', 'proxy_path'], ['', 'proxy_required'], ['http://a b', 'proxy_invalid']]) {
      const r = await call('PUT', '/youtube/proxy', { url });
      assert.deepEqual([r.status, r.json.error], [400, code]);
      assert.ok(r.json.detail.length > 10);
    }
    const set = await call('PUT', '/youtube/proxy', { url: PROXY });
    assert.deepEqual([set.status, set.json], [200, { ok: true, proxy: 'set' }]);
    assert.equal((await call('GET', '/youtube')).json.proxy, 'set');
    const stored = ctx.db.prepare("SELECT value_json FROM admin_settings WHERE key = 'yt_proxy'").get().value_json;
    assert.ok(!stored.includes('s3cr3t') && !stored.includes('proxy.example.net'), 'encrypted at rest');
    assert.equal(ytSettings.readProxy(ctx.db, SECRET), PROXY, 'the public process can still decrypt it');

    const clr = await call('DELETE', '/youtube/proxy');
    assert.deepEqual(clr.json, { ok: true, proxy: 'not_set' });
    assert.equal(ytSettings.proxyState(ctx.db), 'not_set');
    const a = audits(ctx.db, 'youtube.proxy');
    assert.deepEqual(a.map(r => JSON.parse(r.after_json)), [{ proxy: 'set' }, { proxy: 'not_set' }]);
    assert.deepEqual(JSON.parse(a[0].before_json), { proxy: 'not_set' });
  });

  test('worker key: rotate returns the key once, stores only its hash, kills the old key, audits no key', async () => {
    const auth = makeWorkerAuth({ db: ctx.db, now: ctx.now });
    const reqWith = k => ({ headers: { authorization: `Bearer ${k}` }, socket: { remoteAddress: '127.0.0.1' } });
    const r1 = await call('POST', '/youtube/worker/rotate');
    assert.equal(r1.status, 200);
    assert.match(r1.json.key, /^otw_[A-Za-z0-9_-]{43}$/);
    assert.equal(r1.json.worker.keySet, true);
    assert.equal(auth.verify(reqWith(r1.json.key)).ok, true);
    const r2 = await call('POST', '/youtube/worker/rotate');
    assert.notEqual(r2.json.key, r1.json.key);
    assert.equal(auth.verify(reqWith(r1.json.key)).ok, false, 'the old key is dead at once');
    assert.equal(auth.verify(reqWith(r2.json.key)).ok, true);

    const g = await call('GET', '/youtube');
    assert.ok(!g.text.includes(r2.json.key) && !g.text.includes('key_hash'));
    assert.equal(g.json.worker.keySet, true);
    const stored = ctx.db.prepare('SELECT key_hash FROM yt_worker').get().key_hash;
    assert.equal(stored, crypto.createHash('sha256').update(r2.json.key).digest('hex'));
    const a = audits(ctx.db, 'youtube.worker_rotate');
    assert.equal(a.length, 2);
    const text = allAuditText(ctx.db);
    assert.ok(!text.includes(r1.json.key) && !text.includes(r2.json.key) && !text.includes(stored));
    for (const s of seen) if (s.p !== '/youtube/worker/rotate') assert.ok(!s.text.includes(r2.json.key), `${s.method} ${s.p}`);
  });

  test('worker status: online within 90 s of its last call-in, versions, the current job', async () => {
    const auth = makeWorkerAuth({ db: ctx.db, now: ctx.now });
    auth.touch({ version: '1.0.0', ytdlp: '2026.11.20', ffmpeg: '7.1', deno: '2.5.0' });
    ctx.db.prepare(`INSERT INTO yt_jobs (id, who_key, video_id, spec_json, cache_key, state, engine, claimed_at, phase, progress, created, updated)
      VALUES (?, 'w', 'dQw4w9WgXcQ', '{}', 'k', 'running', 'home', ?, 'download', 42, ?, ?)`).run('a'.repeat(32), ctx.now(), ctx.now(), ctx.now());
    let w = (await call('GET', '/youtube')).json.worker;
    assert.deepEqual([w.online, w.version, w.ytdlp, w.ffmpeg, w.deno], [true, '1.0.0', '2026.11.20', '7.1', '2.5.0']);
    assert.deepEqual(w.currentJob, { id8: 'aaaaaaaa', state: 'running', phase: 'download', progress: 42, videoId: 'dQw4w9WgXcQ', started: ctx.now() });
    await ctx.jump(91_000);
    w = (await call('GET', '/youtube')).json.worker;
    assert.equal(w.online, false);
    assert.equal((await call('GET', '/youtube')).json.queue.running, 1);
  });

  let made;
  test('codes: create shows the code once; the list, audit and other responses never contain it', async () => {
    const exp = ctx.now() + 7 * 86_400_000;
    const r = await call('POST', '/youtube/codes', { downloads: 5, label: 'Aunt May', expiresAt: exp });
    assert.equal(r.status, 201);
    assert.match(r.json.code, /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    assert.deepEqual([r.json.row.total, r.json.row.used, r.json.row.remaining, r.json.row.label, r.json.row.expiresAt, r.json.row.state],
      [5, 0, 5, 'Aunt May', exp, 'active']);
    assert.equal(r.json.row.hint, r.json.code.replace(/-/g, '').slice(-4));
    made = r.json;

    const list = await call('GET', '/youtube/codes');
    assert.equal(list.json.codes.length, 1);
    assert.equal(list.json.codes[0].hint, made.row.hint);
    const bare = made.code.replace(/-/g, '');
    for (const s of seen) {
      if (s.p === '/youtube/codes' && s.method === 'POST') continue;
      assert.ok(!s.text.includes(made.code) && !s.text.includes(bare), `${s.method} ${s.p} leaks the code`);
    }
    const text = allAuditText(ctx.db);
    assert.ok(!text.includes(made.code) && !text.includes(bare), 'no code in the audit log');
    const a = audits(ctx.db, 'youtube.code_create');
    assert.equal(a.length, 1);
    assert.equal(a[0].target, `yt-code:${made.row.id}`);
    assert.equal(JSON.parse(a[0].after_json).hint, made.row.hint);
    const stored = JSON.stringify(ctx.db.prepare('SELECT * FROM yt_codes').all());
    assert.ok(!stored.includes(bare), 'only the keyed hash is stored');

    // The public side accepts the code it was shown.
    const codes = makeYtCodes({ db: ctx.db, secret: SECRET, now: ctx.now });
    assert.equal(codes.check(made.code.toLowerCase(), '198.51.100.9').ok, true);
  });

  test('codes: create refuses bad input', async () => {
    for (const body of [{ downloads: 0 }, { downloads: 10001 }, { downloads: 2.5 }, { downloads: '5' }, { downloads: 1, expiresAt: ctx.now() - 1 }, { downloads: 1, expiresAt: 'soon' }]) {
      const r = await call('POST', '/youtube/codes', body);
      assert.deepEqual([r.status, r.json.error], [400, 'invalid'], JSON.stringify(body));
      assert.ok(r.json.detail);
    }
    const noExp = await call('POST', '/youtube/codes', { downloads: 1 });
    assert.equal(noExp.status, 201);
    assert.equal(noExp.json.row.expiresAt, null);
    assert.equal(noExp.json.row.label, '');
  });

  test('codes: disable/enable, add downloads, edit label and expiry, delete — each audited', async () => {
    const id = made.row.id;
    let r = await call('PATCH', `/youtube/codes/${id}`, { enabled: false });
    assert.deepEqual([r.status, r.json.row.state, r.json.row.enabled], [200, 'disabled', false]);
    r = await call('PATCH', `/youtube/codes/${id}`, { enabled: true });
    assert.equal(r.json.row.state, 'active');
    r = await call('PATCH', `/youtube/codes/${id}`, { addDownloads: 3 });
    assert.deepEqual([r.json.row.total, r.json.row.remaining], [8, 8]);
    r = await call('PATCH', `/youtube/codes/${id}`, { label: 'Uncle Ben', expiresAt: null });
    assert.deepEqual([r.json.row.label, r.json.row.expiresAt], ['Uncle Ben', null]);
    for (const body of [{ addDownloads: 0 }, { addDownloads: 10_000 }, { enabled: 'no' }, { expiresAt: ctx.now() - 5 }, { hint: 'ABCD' }, {}]) {
      const bad = await call('PATCH', `/youtube/codes/${id}`, body);
      assert.equal(bad.status, 400, JSON.stringify(body));
    }
    assert.equal((await call('PATCH', '/youtube/codes/999', { enabled: false })).status, 404);
    assert.equal((await call('PATCH', '/youtube/codes/abc', { enabled: false })).status, 404);
    const up = audits(ctx.db, 'youtube.code_update');
    assert.equal(up.length, 4);
    assert.deepEqual([JSON.parse(up[2].before_json).total, JSON.parse(up[2].after_json).total], [5, 8]);

    // A job that used this code keeps its code_id after the delete; the recent jobs show the hint until then.
    ctx.db.prepare(`INSERT INTO yt_jobs (id, code_id, who_key, video_id, spec_json, cache_key, state, engine, size, error_code, created, updated)
      VALUES (?, ?, 'w', 'jNQXAC9IVRw', '{}', 'k2', 'failed', 'home', NULL, 'youtube_blocked', ?, ?)`).run('b'.repeat(32), id, ctx.now() + 1, ctx.now() + 1);
    const jobs = (await call('GET', '/youtube/jobs?limit=50')).json.jobs;
    assert.deepEqual(jobs[0], { id8: 'bbbbbbbb', state: 'failed', engine: 'home', videoId: 'jNQXAC9IVRw', created: ctx.now() + 1, size: null, errorCode: 'youtube_blocked', codeHint: made.row.hint });
    assert.ok(!JSON.stringify(jobs).includes('who_key') && !JSON.stringify(jobs).includes('"w"'), 'no visitor key in the list');

    const del = await call('DELETE', `/youtube/codes/${id}`);
    assert.deepEqual([del.status, del.json], [200, { ok: true }]);
    assert.equal((await call('DELETE', `/youtube/codes/${id}`)).status, 404);
    assert.equal(audits(ctx.db, 'youtube.code_delete').length, 1);
    assert.equal(JSON.parse(audits(ctx.db, 'youtube.code_delete')[0].before_json).label, 'Uncle Ben');
    assert.equal(ctx.db.prepare('SELECT code_id FROM yt_jobs WHERE id = ?').get('b'.repeat(32)).code_id, id);
    assert.equal((await call('GET', '/youtube/jobs')).json.jobs[0].codeHint, null);
    assert.ok(!allAuditText(ctx.db).includes(made.code.replace(/-/g, '')));
  });

  test('cache: totals, purge removes unpinned files only, audited', async () => {
    const k1 = '1'.repeat(64), k2 = '2'.repeat(64);
    fs.writeFileSync(path.join(dir, 'files', `${k1}.mp4`), Buffer.alloc(1000));
    fs.writeFileSync(path.join(dir, 'files', `${k2}.mp3`), Buffer.alloc(500));
    const ins = ctx.db.prepare('INSERT INTO yt_cache (key, video_id, spec_json, ext, size, title, created, last_used, pinned_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    ins.run(k1, 'dQw4w9WgXcQ', '{}', 'mp4', 1000, 't', ctx.now(), ctx.now(), 0);
    ins.run(k2, 'jNQXAC9IVRw', '{}', 'mp3', 500, 't', ctx.now(), ctx.now(), ctx.now() + 3_600_000);
    fs.writeFileSync(path.join(dir, 'staging', `${'c'.repeat(32)}.part`), 'upload in progress');
    assert.deepEqual((await call('GET', '/youtube')).json.cache, { bytes: 1500, files: 2, capBytes: 20 * 1024 ** 3 });

    const r = await call('POST', '/youtube/cache/purge');
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.removed, r.json.bytes, r.json.cache.files, r.json.cache.bytes], [1, 1000, 1, 500]);
    assert.ok(!fs.existsSync(path.join(dir, 'files', `${k1}.mp4`)));
    assert.ok(fs.existsSync(path.join(dir, 'files', `${k2}.mp3`)), 'a pinned file (a live download link) stays');
    assert.ok(fs.existsSync(path.join(dir, 'staging', `${'c'.repeat(32)}.part`)), 'staging is never touched from the admin');
    const a = audits(ctx.db, 'youtube.cache_purge');
    assert.deepEqual(JSON.parse(a[0].after_json), { removed: 1, bytes: 1000 });
  });

  test('no response anywhere carried the proxy URL or its password', () => {
    for (const s of seen) assert.ok(!s.text.includes('s3cr3t') && !s.text.includes('alice') && !s.text.includes('proxy.example.net'), `${s.method} ${s.p}`);
    const text = allAuditText(ctx.db);
    assert.ok(!text.includes('s3cr3t') && !text.includes('proxy.example.net'));
  });
});

describe('admin YouTube page without YT_SECRET', () => {
  let ctx, dir;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-admin-yt-nosecret-'));
    ctx = await setupAdmin({ toolsExtra: { yt: { secret: 'short', dataDir: path.join(dir, 'missing') } } });
  });
  after(async () => { await ctx.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  test('codes and proxy writes answer 503 not_configured; settings and the key still work; purge refuses a missing cache', async () => {
    const g = await ctx.req('GET', '/youtube');
    assert.equal(g.json.configured.secret, false);
    for (const [m, p, body] of [['GET', '/youtube/codes'], ['POST', '/youtube/codes', { downloads: 1 }], ['PUT', '/youtube/proxy', { url: PROXY }], ['PATCH', '/youtube/codes/1', { enabled: true }]]) {
      const r = await ctx.req(m, p, { body });
      assert.deepEqual([r.status, r.json.error], [503, 'not_configured'], `${m} ${p}`);
      assert.match(r.json.detail, /YT_SECRET/);
    }
    assert.equal((await ctx.req('PUT', '/youtube/settings', { body: { engine: 'vps' } })).status, 200);
    assert.equal((await ctx.req('POST', '/youtube/worker/rotate')).status, 200);
    assert.equal((await ctx.req('DELETE', '/youtube/proxy')).status, 200, 'clearing needs no key');
    const p = await ctx.req('POST', '/youtube/cache/purge');
    assert.deepEqual([p.status, p.json.error], [409, 'cache_unusable']);
    assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM admin_audit WHERE action = 'youtube.cache_purge'").get().n, 0);
  });
});
