'use strict';

// The internal API over real HTTP on 127.0.0.1, with a fake yt-dlp (fixtures/fake-ytdlp.js)
// run by this same Node. Every server and child process is stopped in after().

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp, isJobTempFile, qualityCap } = require('../server');

const SECRET = 'e'.repeat(64);
const FAKE = path.join(__dirname, 'fixtures', 'fake-ytdlp.js');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ytsrv-test-'));
const LOG = path.join(tmpRoot, 'fake-calls.jsonl');
process.env.FAKE_YTDLP_LOG = LOG;

const servers = [];
async function start(over = {}) {
  const tempDir = fs.mkdtempSync(path.join(tmpRoot, 'w-'));
  const app = createApp({
    engineSecret: SECRET, ytdlp: process.execPath, ytdlpPrefixArgs: [FAKE],
    ffmpeg: path.join(tmpRoot, 'no-ffmpeg-here'), tempDir, potUrl: 'http://127.0.0.1:9',
    maxConcurrent: 2, runtimeArgs: [], ...over,
  });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const h = { app, server, base, tempDir };
  servers.push(h);
  return h;
}

function req(base, method, p, { body, headers = {}, secret = SECRET } = {}) {
  const hd = { ...headers };
  if (secret) hd['X-OT-Engine'] = secret;
  if (body !== undefined) hd['Content-Type'] = 'application/json';
  return fetch(base + p, { method, headers: hd, body: body === undefined ? undefined : JSON.stringify(body) });
}

const jid = n => n.toString(16).padStart(32, '0');
const vurl = id => `https://www.youtube.com/watch?v=${id}`;

async function waitState(base, id, want, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const r = await req(base, 'GET', `/internal/jobs/${id}`);
    const j = await r.json();
    if (want.includes(j.state)) return j;
    if (Date.now() > end) throw new Error(`job ${id} stuck in ${JSON.stringify(j)}`);
    await new Promise(res => setTimeout(res, 25));
  }
}

function calls() {
  try { return fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

let H;
before(async () => { H = await start(); });
after(async () => {
  for (const h of servers) {
    h.app.ytEngine.shutdown();
    await new Promise(r => h.server.close(r));
  }
  for (const c of calls()) if (c.pid && alive(c.pid)) { try { process.kill(c.pid, 'SIGKILL'); } catch { /* gone */ } }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('without the engine header every internal route looks absent (404)', async () => {
  const id = jid(1);
  for (const [m, p, body] of [
    ['POST', '/internal/jobs', { id, url: vurl('okokokokok1'), spec: { mode: 'video', height: 720 } }],
    ['GET', `/internal/jobs/${id}`], ['GET', `/internal/jobs/${id}/file`], ['DELETE', `/internal/jobs/${id}`],
  ]) {
    for (const secret of [null, 'wrong', SECRET.slice(1), SECRET + 'x']) {
      const r = await req(H.base, m, p, { body, secret });
      assert.equal(r.status, 404, `${m} ${p} secret=${secret}`);
      assert.equal(await r.text(), 'Not Found');
    }
  }
  assert.equal(H.app.ytEngine.jobs.size, 0, 'nothing was started');
  for (const p of ['/', '/stream/abc', '/nope']) {
    assert.equal((await req(H.base, 'GET', p)).status, 404, p);
    assert.equal((await req(H.base, 'POST', p, { body: { url: vurl('okokokokok1') } })).status, 404, p);
  }
});

test('an unset or short engine secret turns the internal API off', async () => {
  for (const engineSecret of ['', 'short-secret']) {
    const h = await start({ engineSecret });
    const r = await req(h.base, 'POST', '/internal/jobs', {
      body: { id: jid(2), url: vurl('okokokokok1'), spec: { mode: 'video', height: 720 } }, secret: engineSecret || 'x',
    });
    assert.equal(r.status, 404);
    assert.equal(h.app.ytEngine.enabled, false);
  }
});

test('/health from loopback: versions and tools, nothing about logins', async () => {
  const r = await req(H.base, 'GET', '/health', { secret: null });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.deepEqual(Object.keys(j).sort(), ['ffmpeg', 'ok', 'pot', 'ytdlp']);
  assert.equal(j.ok, true);
  assert.equal(j.ytdlp, '2099.01.01-fake');
  assert.equal(j.ffmpeg, false);
  assert.equal(j.pot, false);
});

test('video lifecycle: accepted, ready with size/title, file served, DELETE forgets it', async () => {
  const id = jid(10);
  const r = await req(H.base, 'POST', '/internal/jobs', {
    body: { id, url: 'https://youtu.be/okokokokok1?list=PL1', spec: { mode: 'video', height: 4320 }, limits: { maxFilesize: 123456 } },
  });
  assert.equal(r.status, 202);
  const acc = await r.json();
  assert.equal(acc.state, 'running');
  assert.equal(acc.id, id);
  const again = await req(H.base, 'POST', '/internal/jobs', { body: { id, url: vurl('okokokokok1'), spec: { mode: 'video', height: 720 } } });
  assert.equal(again.status, 202, 'the same id is the same job');

  const j = await waitState(H.base, id, ['ready', 'failed']);
  assert.equal(j.state, 'ready', JSON.stringify(j));
  assert.equal(j.ext, 'mp4');
  assert.equal(j.progress, 100);
  assert.equal(j.size, 1012);
  assert.equal(j.title, 'Fake video okokokokok1');
  assert.equal(j.durationS, 180);
  assert.equal(j.error, undefined);

  const dl = calls().filter(c => c.argv.includes('-o') && c.argv.includes(vurl('okokokokok1'))).pop();
  assert.ok(dl, 'download call recorded');
  assert.deepEqual(dl.argv.slice(-2), ['--', vurl('okokokokok1')], 'canonical URL, list= dropped');
  assert.equal(dl.argv[0], '--ignore-config');
  assert.match(dl.argv[dl.argv.indexOf('-f') + 1], /height<=4320/, 'no cap of its own by default: the backend caps the spec');
  assert.equal(dl.argv[dl.argv.indexOf('--max-filesize') + 1], '123456');

  const head = await req(H.base, 'HEAD', `/internal/jobs/${id}/file`);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '1012');
  const f = await req(H.base, 'GET', `/internal/jobs/${id}/file`);
  assert.equal(f.status, 200);
  const buf = Buffer.from(await f.arrayBuffer());
  assert.equal(buf.length, 1012);
  assert.equal(buf.subarray(4, 8).toString(), 'ftyp');

  const del = await req(H.base, 'DELETE', `/internal/jobs/${id}`);
  assert.deepEqual(await del.json(), { ok: true, existed: true });
  assert.equal((await req(H.base, 'GET', `/internal/jobs/${id}`)).status, 404);
  await new Promise(res => setTimeout(res, 100));
  assert.ok(!fs.readdirSync(H.tempDir).some(n => isJobTempFile(n, id)), 'files removed');
  assert.deepEqual(await (await req(H.base, 'DELETE', `/internal/jobs/${id}`)).json(), { ok: true, existed: false });
});

test('mp3 and m4a jobs produce their own extension', async () => {
  for (const [n, spec, ext] of [[11, { mode: 'audio', format: 'mp3', bitrate: 320 }, 'mp3'], [12, { mode: 'audio', format: 'm4a' }, 'm4a']]) {
    const id = jid(n);
    assert.equal((await req(H.base, 'POST', '/internal/jobs', { body: { id, url: vurl('okokokokok1'), spec } })).status, 202);
    const j = await waitState(H.base, id, ['ready', 'failed']);
    assert.equal(j.state, 'ready');
    assert.equal(j.ext, ext);
    await req(H.base, 'DELETE', `/internal/jobs/${id}`);
  }
});

test('a file is not served before the job is ready', async () => {
  const id = jid(13);
  await req(H.base, 'POST', '/internal/jobs', { body: { id, url: vurl('slowslowsl1'), spec: { mode: 'video', height: 720 } } });
  assert.equal((await req(H.base, 'GET', `/internal/jobs/${id}/file`)).status, 409);
  await req(H.base, 'DELETE', `/internal/jobs/${id}`);
});

test('refusals and failures carry a code and a scrubbed message', async () => {
  const cases = [
    ['liveliveli1', 'video_refused', /Live streams/],
    ['longlonglo1', 'video_refused', /longer than/],
    ['botbotbotb1', 'youtube_blocked', /bot check/],
    ['unavailabl1', 'video_unavailable', /Video unavailable/],
    ['bigbigbigb1', 'too_large', /larger than/],
  ];
  let n = 20;
  for (const [vid, code, re] of cases) {
    const id = jid(n++);
    const r = await req(H.base, 'POST', '/internal/jobs', {
      body: { id, url: vurl(vid), spec: { mode: 'video', height: 720 }, limits: { maxDurationS: 3600 } },
    });
    assert.equal(r.status, 202);
    const j = await waitState(H.base, id, ['ready', 'failed']);
    assert.equal(j.state, 'failed', vid);
    assert.equal(j.error.code, code, vid);
    assert.match(j.error.message, re, vid);
    assert.ok(!/cookie/i.test(j.error.message), vid);
    await req(H.base, 'DELETE', `/internal/jobs/${id}`);
  }
});

test('DELETE kills a running download and frees its slot', async () => {
  const h = await start({ maxConcurrent: 1 });
  const id = jid(30);
  const n0 = calls().length;
  await req(h.base, 'POST', '/internal/jobs', { body: { id, url: vurl('slowslowsl1'), spec: { mode: 'video', height: 720 } } });
  await waitPhase(h.base, id, 'download');
  const downloadCall = () => calls().slice(n0).find(c => c.argv.includes('-o'));
  const end0 = Date.now() + 5000;
  while (!downloadCall() && Date.now() < end0) await new Promise(r => setTimeout(r, 25));
  const busy = await req(h.base, 'POST', '/internal/jobs', { body: { id: jid(31), url: vurl('okokokokok1'), spec: { mode: 'video', height: 720 } } });
  assert.equal(busy.status, 503);
  assert.deepEqual(await busy.json(), { status: 'error', error: { code: 'server_busy' } });

  const proc = downloadCall();
  assert.ok(proc && alive(proc.pid), 'fake download running');
  assert.deepEqual(await (await req(h.base, 'DELETE', `/internal/jobs/${id}`)).json(), { ok: true, existed: true });
  const end = Date.now() + 5000;
  while (alive(proc.pid) && Date.now() < end) await new Promise(r => setTimeout(r, 25));
  assert.ok(!alive(proc.pid), 'process killed');

  const end2 = Date.now() + 5000;
  let st = 503;
  while (st === 503 && Date.now() < end2) {
    const r = await req(h.base, 'POST', '/internal/jobs', { body: { id: jid(32), url: vurl('okokokokok1'), spec: { mode: 'video', height: 720 } } });
    st = r.status;
    if (st === 503) await new Promise(res => setTimeout(res, 25));
  }
  assert.equal(st, 202, 'slot released');
  await waitState(h.base, jid(32), ['ready', 'failed']);
});

async function waitPhase(base, id, phase, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const j = await (await req(base, 'GET', `/internal/jobs/${id}`)).json();
    if (j.phase === phase) return j;
    if (Date.now() > end) throw new Error(`phase ${phase} not reached: ${JSON.stringify(j)}`);
    await new Promise(res => setTimeout(res, 25));
  }
}

test('the runtime limit stops a job with code timeout', async () => {
  const id = jid(40);
  await req(H.base, 'POST', '/internal/jobs', { body: { id, url: vurl('slowslowsl1'), spec: { mode: 'video', height: 720 }, limits: { maxRuntimeMs: 400 } } });
  const j = await waitState(H.base, id, ['failed', 'ready']);
  assert.equal(j.error.code, 'timeout');
  await req(H.base, 'DELETE', `/internal/jobs/${id}`);
});

test('proxy: a 0600 config file for both calls, never argv, deleted afterwards, never echoed', async () => {
  const proxy = 'http://alice:s3cr3tpass@proxy.example:3128';
  const id = jid(50);
  const before = calls().length;
  const r = await req(H.base, 'POST', '/internal/jobs', { body: { id, url: vurl('okokokokok1'), spec: { mode: 'video', height: 720 }, proxy } });
  assert.equal(r.status, 202);
  assert.ok(!(await r.text()).includes('s3cr3t'));
  const j = await waitState(H.base, id, ['ready', 'failed']);
  assert.equal(j.state, 'ready');
  const mine = calls().slice(before).filter(c => c.argv.includes(vurl('okokokokok1')));
  assert.equal(mine.length, 2, 'info + download');
  for (const c of mine) {
    assert.equal(c.config, `--proxy ${proxy}\n`);
    if (process.platform !== 'win32') assert.equal(c.configMode, 0o600);
    assert.ok(!c.argv.some(a => a.includes('s3cr3tpass') || a === '--proxy'));
  }
  const confPath = mine[0].argv[mine[0].argv.indexOf('--config-locations') + 1];
  assert.equal(path.dirname(confPath), H.tempDir);
  await new Promise(res => setTimeout(res, 100));
  assert.ok(!fs.existsSync(confPath), 'config file deleted');
  assert.ok(!JSON.stringify(await (await req(H.base, 'GET', `/internal/jobs/${id}`)).json()).includes('s3cr3t'));
  await req(H.base, 'DELETE', `/internal/jobs/${id}`);
});

test('bad requests are refused before anything runs', async () => {
  const good = { id: jid(60), url: vurl('okokokokok1'), spec: { mode: 'video', height: 720 } };
  const cases = [
    [{ ...good, id: 'ABC' }, 'invalid_id'], [{ ...good, id: undefined }, 'invalid_id'],
    [{ ...good, url: 'https://evil.example/watch?v=okokokokok1' }, 'unsupported_host'],
    [{ ...good, url: 'https://www.youtube.com/playlist?list=PL1' }, 'unsupported_url'],
    [{ ...good, url: 42 }, 'invalid_url'],
    [{ ...good, spec: { mode: 'video', height: '720; rm' } }, 'invalid_spec'],
    [{ ...good, proxy: 'http://p.example:1 --exec x' }, 'invalid_proxy'],
    [{ ...good, proxy: 'ftp://p.example' }, 'invalid_proxy'],
  ];
  const n = calls().length;
  for (const [body, code] of cases) {
    const r = await req(H.base, 'POST', '/internal/jobs', { body });
    assert.equal(r.status, 400, code);
    assert.equal((await r.json()).error.code, code);
  }
  const bad = await fetch(H.base + '/internal/jobs', { method: 'POST', headers: { 'X-OT-Engine': SECRET, 'Content-Type': 'application/json' }, body: '{nope' });
  assert.equal(bad.status, 400);
  assert.equal(calls().length, n, 'yt-dlp never ran');
  assert.equal((await req(H.base, 'GET', '/internal/jobs/not-an-id')).status, 404);
});

test('temp-file matcher takes only ytdl-<32 hex> names, and only the given job', () => {
  const id = '0123456789abcdef0123456789abcdef';
  const other = 'ffffffffffffffffffffffffffffffff';
  for (const n of [`ytdl-${id}.mp4`, `ytdl-${id}.mp4.part`, `ytdl-${id}.f137.mp4`, `ytdl-${id}.mp4.ytdl`,
    `ytdl-${id}.temp.mp4`, `ytdl-${id}.mp3`, `ytdl-${id}.proxy.conf`, `ytdl-${id}`]) {
    assert.ok(isJobTempFile(n, id), n);
    assert.ok(isJobTempFile(n), n);
    assert.ok(!isJobTempFile(n, other), n);
  }
  for (const n of ['ytdl-abc.mp4', `ytdl-${id}0.mp4`, `ytdl-${id.toUpperCase()}.mp4`, `x-ytdl-${id}.mp4`,
    `ytdl_${id}.mp4`, '.', '..', `ytdl-${id.slice(1)}.mp4`]) {
    assert.ok(!isJobTempFile(n), n);
  }
  assert.ok(!isJobTempFile(`ytdl-${id}.mp4`, ''));
  assert.ok(!isJobTempFile(`ytdl-${id}.mp4`, '../x'));
});

test('MAX_QUALITY: number, lifted, or a safe fallback', () => {
  assert.equal(qualityCap(undefined), 0, 'unset = no second cap');
  assert.equal(qualityCap(''), 0);
  assert.equal(qualityCap('720'), 720);
  assert.equal(qualityCap('max'), 0);
  assert.equal(qualityCap('0'), 0);
  assert.equal(qualityCap('1o80'), 1080);
});

test('no login-cookie code path is left in yt-server', () => {
  const dir = path.join(__dirname, '..');
  const files = fs.readdirSync(dir).filter(f => /\.(js|sh|json)$/.test(f) && f !== 'package-lock.json');
  assert.ok(files.includes('server.js') && files.includes('ytdlp-core.js'));
  for (const f of files) {
    assert.ok(!/cookie/i.test(fs.readFileSync(path.join(dir, f), 'utf8')), f);
  }
});
