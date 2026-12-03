'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeRunner } = require('../lib/runner');
const { makeJob } = require('../fixtures/fake-vps');

const FAKE = path.join(__dirname, '..', 'fixtures', 'fake-ytdlp-big.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-hw-run-'));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const quiet = { info() {}, warn() {}, error() {} };
const logFile = path.join(root, 'calls.log');
process.env.FAKE_YTDLP_LOG = logFile;
const calls = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
const runner = makeRunner({ tools: { ytdlp: { cmd: process.execPath, args: [FAKE] }, ffmpeg: null, deno: null }, log: quiet });
let n = 0;
const dirFor = () => { const d = path.join(root, `job${++n}`); fs.mkdirSync(d); return d; };

test('success: info, download, progress phases, file written', async () => {
  const phases = [];
  const r = await runner.run(makeJob('okokokokok1'), { dir: dirFor(), onProgress: p => phases.push(p.phase) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.ext, 'mp4');
  assert.equal(r.size, fs.statSync(r.file).size);
  assert.equal(r.durationS, 180);
  assert.equal(r.title, 'Fake video okokokokok1');
  assert.ok(phases.includes('info') && phases.includes('download') && phases.includes('convert'));
  const last = calls().slice(-1)[0].argv;
  assert.equal(last[0], '--ignore-config');
  assert.deepEqual(last.slice(-2), ['--', 'https://www.youtube.com/watch?v=okokokokok1']);
  assert.ok(last.includes('--js-runtimes'), 'a JS runtime is always named');
});

test('audio specs produce the right extension', async () => {
  const mp3 = await runner.run(makeJob('okokokokok1', { mode: 'audio', format: 'mp3', bitrate: 128 }), { dir: dirFor() });
  assert.equal(mp3.ext, 'mp3');
  const m4a = await runner.run(makeJob('okokokokok1', { mode: 'audio', format: 'm4a' }), { dir: dirFor() });
  assert.equal(m4a.ext, 'm4a');
});

test('the URL is re-checked: a non-YouTube URL never reaches yt-dlp', async () => {
  const before = calls().length;
  for (const url of ['http://192.168.1.1/admin', 'https://evilyoutube.com/watch?v=okokokokok1', 'https://www.youtube.com/playlist?list=PL1', 'file:///C:/x']) {
    const r = await runner.run({ ...makeJob('okokokokok1'), url }, { dir: dirFor() });
    assert.equal(r.code, 'video_refused', url);
  }
  // A playlist/extra parameter is dropped: yt-dlp gets the rebuilt watch URL only.
  const r = await runner.run({ ...makeJob('okokokokok1'), url: 'https://youtu.be/okokokokok1?list=PL1&t=9' }, { dir: dirFor() });
  assert.equal(r.ok, true);
  const used = calls().slice(before);
  assert.equal(used.length, 2);
  for (const c of used) assert.equal(c.argv.slice(-1)[0], 'https://www.youtube.com/watch?v=okokokokok1');
});

test('bad spec and malformed job are refused', async () => {
  assert.equal((await runner.run(makeJob('okokokokok1', { mode: 'video', height: 99999 }), { dir: dirFor() })).code, 'ytdlp_error');
  assert.equal((await runner.run({ ...makeJob('okokokokok1'), id: '../../x' }, { dir: dirFor() })).code, 'ytdlp_error');
});

test('refusals and yt-dlp failures map to worker codes', async () => {
  assert.equal((await runner.run(makeJob('liveliveli1'), { dir: dirFor() })).code, 'video_refused');
  const long = await runner.run(makeJob('longlonglo1'), { dir: dirFor() });
  assert.equal(long.code, 'video_refused');
  assert.match(long.message, /longer than/);
  const bot = await runner.run(makeJob('botbotbotb1'), { dir: dirFor() });
  assert.equal(bot.code, 'youtube_blocked');
  assert.ok(!/cookies/i.test(bot.message));
  assert.equal((await runner.run(makeJob('unavailabl1'), { dir: dirFor() })).code, 'video_unavailable');
  assert.equal((await runner.run(makeJob('bigbigbigb1'), { dir: dirFor() })).code, 'too_large');
  const small = makeJob('okokokokok1');
  small.limits.maxFilesize = 100;
  assert.equal((await runner.run(small, { dir: dirFor() })).code, 'too_large');
});

test('runtime limit kills the tree and reports timeout', async () => {
  const job = makeJob('slowslowsl1');
  job.limits.maxRuntimeMs = 1500;
  const t = Date.now();
  const r = await runner.run(job, { dir: dirFor() });
  assert.equal(r.code, 'timeout');
  assert.ok(Date.now() - t < 10_000);
});

test('the signal stops a running download', async () => {
  const ac = new AbortController();
  const p = runner.run(makeJob('slowslowsl1'), { dir: dirFor(), signal: ac.signal, onProgress: x => { if (x.phase === 'download') setTimeout(() => ac.abort(), 300); } });
  const r = await p;
  assert.deepEqual(r, { ok: false, aborted: true });
});

test('a missing yt-dlp is tool_missing; versions are read', async () => {
  const broken = makeRunner({ tools: { ytdlp: { cmd: path.join(root, 'nope.exe'), args: [] } }, log: quiet });
  assert.equal((await broken.run(makeJob('okokokokok1'), { dir: dirFor() })).code, 'tool_missing');
  const v = await runner.versions();
  assert.equal(v.ytdlp, '2099.01.01-fake');
  assert.equal(v.ffmpeg, '');
});

test('VPS limits are clamped to the local ceilings; 0 or missing means the ceiling, never "no limit"', async () => {
  const { clampLimit } = require('../lib/runner');
  assert.equal(clampLimit(0, 100), 100);
  assert.equal(clampLimit(undefined, 100), 100);
  assert.equal(clampLimit(-5, 100), 100);
  assert.equal(clampLimit(50, 100), 50);
  assert.equal(clampLimit(500, 100), 100);
  const tight = makeRunner({ tools: { ytdlp: { cmd: process.execPath, args: [FAKE] }, ffmpeg: null, deno: null, ceilings: { maxRuntimeMs: 1500 } }, log: quiet });
  const job = makeJob('slowslowsl1');
  job.limits = { maxRuntimeMs: 0, maxFilesize: 0, maxDurationS: 0 };
  const t = Date.now();
  const r = await tight.run(job, { dir: dirFor() });
  assert.equal(r.code, 'timeout', 'a VPS "no limit" still stops at the local ceiling');
  assert.ok(Date.now() - t < 10_000);
  const dl = calls().filter(c => Array.isArray(c.argv) && c.argv.includes('--max-filesize')).pop();
  if (dl) assert.notEqual(dl.argv[dl.argv.indexOf('--max-filesize') + 1], '0');
});
