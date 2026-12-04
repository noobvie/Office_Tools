'use strict';

// tools/yt-downloader/yt-download.js (window.YtDownload): the Download tab's client for the
// backend's /api/yt/ requester routes. These tests load the file into a vm sandbox with only
// `window` and `URL` (it must neither fetch nor touch the DOM at load time) and drive its pure
// parts with stubbed fetch, clock and sleep: error texts for every code the server can send,
// the poll schedule, the request body, job-state wording, the HTTP client, polling through a
// queued → running → ready job, retries, cache hits, and where the code is stored. The page
// checks at the end read index.html and privacy.html as text.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const FILE = path.join(ROOT, 'tools', 'yt-downloader', 'yt-download.js');
const PAGE = fs.readFileSync(path.join(ROOT, 'tools', 'yt-downloader', 'index.html'), 'utf8');
const PRIVACY = fs.readFileSync(path.join(ROOT, 'pages', 'privacy.html'), 'utf8');

function load(extra) {
  const sandbox = Object.assign({ window: {}, URL }, extra);
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(FILE, 'utf8'), sandbox);
  return sandbox.window.YtDownload;
}
const D = load();
const plain = v => JSON.parse(JSON.stringify(v));
const ID = 'a'.repeat(32);

// Every error code of the requester API and the job failure codes, as the backend sends them.
const API_CODES = ['missing_code', 'invalid_code', 'code_disabled', 'code_expired', 'code_exhausted', 'code_locked',
  'missing_url', 'invalid_url', 'unsupported_host', 'unsupported_url', 'invalid_option', 'code_required',
  'rate_limit', 'too_many_active', 'worker_offline', 'engine_down', 'queue_full', 'not_configured', 'server_off',
  'not_found', 'not_cancellable', 'expired', 'gone', 'not_ready'];
const JOB_CODES = ['video_refused', 'youtube_blocked', 'video_unavailable', 'too_large', 'timeout', 'tool_missing',
  'ytdlp_error', 'worker_timeout', 'incomplete', 'size_mismatch', 'hash_mismatch', 'bad_type', 'disk_full',
  'engine_down', 'cancelled'];

/** A fetch stub answering from a queue of [status, body] pairs (or an Error to throw); records calls. */
function fakeFetch(answers) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init: init || {} });
    const a = answers.shift();
    if (!a) throw new Error('no more answers');
    if (a instanceof Error) throw a;
    const [status, body] = a;
    return { ok: status >= 200 && status < 300, status, json: async () => (body === undefined ? JSON.parse('x') : body) };
  };
  fn.calls = calls;
  return fn;
}

/** A clock that only moves when sleep() is called. */
function fakeTime() {
  let t = 1_000_000;
  const slept = [];
  return { now: () => t, sleep: async ms => { slept.push(ms); t += ms; }, slept };
}

describe('module shape', () => {
  test('window.YtDownload is frozen and exposes the helpers', () => {
    assert.ok(Object.isFrozen(D));
    assert.deepEqual(Object.keys(D).sort(), ['ERR_TEXT', 'FALLBACK_CODES', 'TERMINAL', 'buildBody', 'codeStore', 'createPage',
      'describeJob', 'errorText', 'formatBytes', 'formatWhen', 'makeApi', 'pollDelay', 'pollJob', 'remainingText', 'runJob']);
    assert.ok(Object.isFrozen(D.ERR_TEXT));
  });
  test('loading the file does no fetch and needs no DOM', () => {
    const fetch = () => { throw new Error('fetched at load'); };
    assert.doesNotThrow(() => load({ fetch }));
  });
});

describe('error texts', () => {
  test('every code the server or the engine sends has its own sentence', () => {
    for (const c of [...API_CODES, ...JOB_CODES, 'network', 'bad_response']) {
      assert.ok(Object.prototype.hasOwnProperty.call(D.ERR_TEXT, c), c);
      assert.equal(D.errorText(c), D.ERR_TEXT[c]);
      assert.ok(D.ERR_TEXT[c].length > 15 && /[.!]$/.test(D.ERR_TEXT[c]), c);
    }
  });
  test('an HTTP status without a code and an unknown code get a generic sentence', () => {
    assert.match(D.errorText('http_502'), /HTTP 502/);
    for (const c of ['nope', '', null, undefined, 'constructor', '__proto__', 'toString']) {
      assert.equal(D.errorText(c), 'Something went wrong with this download. Try again later.', String(c));
    }
  });
  test('no text mentions cookies', () => {
    for (const t of Object.values(D.ERR_TEXT)) assert.doesNotMatch(t, /cookie/i);
  });
  test('worker offline, YouTube blocks and a full queue offer the app / library card', () => {
    for (const c of ['worker_offline', 'engine_down', 'youtube_blocked', 'queue_full', 'server_off', 'rate_limit']) {
      assert.ok(D.FALLBACK_CODES.has(c), c);
    }
    assert.ok(!D.FALLBACK_CODES.has('invalid_code'));
  });
});

describe('pollDelay', () => {
  test('2 s for 30 s, 5 s up to 2 minutes, then 10 s; 30 s while hidden', () => {
    assert.equal(D.pollDelay(0, false), 2000);
    assert.equal(D.pollDelay(29_999, false), 2000);
    assert.equal(D.pollDelay(30_000, false), 5000);
    assert.equal(D.pollDelay(119_999, false), 5000);
    assert.equal(D.pollDelay(120_000, false), 10000);
    assert.equal(D.pollDelay(3_600_000, false), 10000);
    assert.equal(D.pollDelay(0, true), 30000);
  });
});

describe('buildBody', () => {
  test('video, audio, and the code only when given', () => {
    assert.deepEqual(plain(D.buildBody(' https://youtu.be/x ', { mode: 'video', quality: '720' })),
      { url: 'https://youtu.be/x', downloadMode: 'auto', videoQuality: '720' });
    assert.deepEqual(plain(D.buildBody('u', { mode: 'audio', bitrate: '320', code: ' ABCD ' })),
      { url: 'u', downloadMode: 'audio', audioFormat: 'mp3', audioBitrate: '320', code: 'ABCD' });
    assert.ok(!('code' in D.buildBody('u', { code: '' })));
  });
});

describe('describeJob', () => {
  test('queued shows the position and can be cancelled', () => {
    const v = D.describeJob({ id: ID, state: 'queued', position: 3 }, 'home');
    assert.equal(v.title, 'Queued');
    assert.match(v.detail, /Number 3 in the queue/);
    assert.ok(v.cancellable && !v.terminal);
    assert.match(D.describeJob({ id: ID, state: 'queued', position: 1 }).detail, /Next in line/);
  });
  test('running names the place, the phase and the percentage', () => {
    const v = D.describeJob({ id: ID, state: 'running', phase: 'download', progress: 41.6 }, 'home');
    assert.match(v.title, /home computer/);
    assert.match(v.detail, /Downloading from YouTube — 42%/);
    assert.equal(v.percent, 42);
    assert.ok(!v.cancellable && !v.terminal);
    assert.match(D.describeJob({ id: ID, state: 'running', phase: 'convert' }, 'vps').title, /this site's server/);
  });
  test('uploading, ready, failed, cancelled, expired', () => {
    assert.match(D.describeJob({ id: ID, state: 'uploading', progress: 10 }).detail, /10%/);
    const r = D.describeJob({ id: ID, state: 'ready', expiresAt: Date.UTC(2026, 11, 3) });
    assert.ok(r.terminal);
    assert.match(r.detail, /^Link valid until /);
    const f = D.describeJob({ id: ID, state: 'failed', error: { code: 'youtube_blocked', message: 'x' } });
    assert.equal(f.tone, 'error');
    assert.equal(f.detail, D.ERR_TEXT.youtube_blocked);
    assert.ok(D.describeJob({ id: ID, state: 'cancelled' }).terminal);
    assert.equal(D.describeJob({ id: ID, state: 'expired' }).detail, D.ERR_TEXT.expired);
    assert.equal(D.describeJob({ state: 'weird' }).detail, D.ERR_TEXT.bad_response);
  });
});

describe('remainingText / formatBytes', () => {
  test('plural, singular, expiry', () => {
    assert.equal(D.remainingText(1, null), '1 download left · code does not expire');
    assert.match(D.remainingText(5, Date.UTC(2027, 0, 1)), /^5 downloads left · code expires /);
    assert.equal(D.remainingText(null, null), '');
    assert.equal(D.formatBytes(512), '512 B');
    assert.equal(D.formatBytes(5 * 1024 * 1024), '5.0 MB');
    assert.equal(D.formatBytes(-1), '');
  });
});

describe('makeApi', () => {
  test('routes, methods and bodies', async () => {
    const f = fakeFetch([[200, { status: 'ok' }], [200, { status: 'ok' }], [202, { status: 'queued' }], [200, { status: 'ok' }], [200, { status: 'ok' }]]);
    const api = D.makeApi('/yt-api', f);
    await api.status();
    await api.checkCode(' C0DE ');
    await api.submit({ url: 'u' });
    await api.job(ID);
    await api.cancel(ID);
    assert.deepEqual(f.calls.map(c => [c.init.method || 'GET', c.url]), [
      ['GET', '/yt-api/status'], ['POST', '/yt-api/code'], ['POST', '/yt-api/jobs'], ['GET', '/yt-api/job?id=' + ID], ['POST', '/yt-api/job/cancel']]);
    assert.equal(f.calls[1].init.body, JSON.stringify({ code: 'C0DE' }));
    assert.equal(f.calls[4].init.body, JSON.stringify({ id: ID }));
    assert.ok(f.calls.every(c => c.init.cache === 'no-store'));
    // The code never travels in a URL.
    assert.ok(f.calls.every(c => !/C0DE/.test(c.url)));
  });
  test('error codes, HTTP status without a body, network failure, an ok answer that is not JSON', async () => {
    const api = D.makeApi('/yt-api/', fakeFetch([
      [503, { status: 'error', error: { code: 'server_off' } }], [502, undefined], new TypeError('offline'), [200, undefined]]));
    assert.deepEqual(plain(await api.status()), { ok: false, http: 503, code: 'server_off', data: { status: 'error', error: { code: 'server_off' } } });
    assert.equal((await api.status()).code, 'http_502');
    assert.deepEqual(plain(await api.status()), { ok: false, http: 0, code: 'network' });
    assert.equal((await api.status()).code, 'bad_response');
  });
  test('fileHref follows only the server\'s own relative file link', () => {
    const api = D.makeApi('/yt-api/', fakeFetch([]));
    assert.equal(api.fileHref('file?id=' + ID), '/yt-api/file?id=' + ID);
    for (const bad of ['https://evil.example/x', '//evil.example/file?id=' + ID, 'javascript:alert(1)', 'file?id=' + ID + '&x=1',
      '../file?id=' + ID, 'file?id=ABC', null, 5]) {
      assert.equal(api.fileHref(bad), null, String(bad));
    }
  });
});

describe('pollJob / runJob', () => {
  const job = (state, extra) => Object.assign({ id: ID, state }, extra);
  test('queued → running → uploading → ready, with the backoff schedule', async () => {
    const t = fakeTime();
    const f = fakeFetch([
      [200, { status: 'ok', job: job('queued', { position: 2 }), remaining: 4 }],
      [200, { status: 'ok', job: job('running', { phase: 'download', progress: 50 }), remaining: 4 }],
      [200, { status: 'ok', job: job('uploading', { progress: 90 }), remaining: 4 }],
      [200, { status: 'ok', job: job('ready', { fileUrl: 'file?id=' + ID, filename: 'a.mp4', size: 9, expiresAt: 2e12 }), remaining: 4 }],
    ]);
    const seen = [];
    const r = await D.pollJob({ api: D.makeApi('/yt-api/', f), id: ID, sleep: t.sleep, now: t.now, onUpdate: j => seen.push(j.state) });
    assert.deepEqual(seen, ['queued', 'running', 'uploading', 'ready']);
    assert.equal(r.job.state, 'ready');
    assert.equal(r.remaining, 4);
    assert.deepEqual(t.slept, [2000, 2000, 2000]);
  });
  test('slows down after 30 s and 2 minutes, and to 30 s while hidden', async () => {
    const t = fakeTime();
    const answers = [];
    for (let i = 0; i < 40; i++) answers.push([200, { status: 'ok', job: job('queued', { position: 1 }) }]);
    answers.push([200, { status: 'ok', job: job('failed', { error: { code: 'timeout' }, refunded: true }) }]);
    let hidden = false;
    const r = await D.pollJob({ api: D.makeApi('/b/', fakeFetch(answers)), id: ID, sleep: t.sleep, now: t.now,
      isHidden: () => hidden, onUpdate: () => { if (t.slept.length === 35) hidden = true; } });
    assert.equal(r.job.state, 'failed');
    assert.equal(r.job.refunded, true);
    assert.ok(t.slept.slice(0, 15).every(ms => ms === 2000));
    assert.ok(t.slept.includes(5000) && t.slept.includes(10000));
    assert.equal(t.slept[t.slept.length - 1], 30000);
  });
  test('network trouble and 5xx are retried with a growing pause; 404 ends at once', async () => {
    const t = fakeTime();
    const f = fakeFetch([new TypeError('x'), [502, undefined], [200, { status: 'ok', job: job('ready', { fileUrl: 'file?id=' + ID }) }]]);
    const retries = [];
    const r = await D.pollJob({ api: D.makeApi('/b/', f), id: ID, sleep: t.sleep, now: t.now, onUpdate: (j, rem, retrying) => retries.push(retrying) });
    assert.equal(r.job.state, 'ready');
    assert.deepEqual(retries, [true, true, false]);
    assert.deepEqual(t.slept, [4000, 8000]);
    const nf = await D.pollJob({ api: D.makeApi('/b/', fakeFetch([[404, { status: 'error', error: { code: 'not_found' } }]])),
      id: ID, sleep: t.sleep, now: t.now });
    assert.deepEqual(plain(nf), { error: 'not_found' });
  });
  test('gives up after maxRetryMs of failures, and stops when asked', async () => {
    const t = fakeTime();
    const answers = Array.from({ length: 50 }, () => new TypeError('down'));
    const r = await D.pollJob({ api: D.makeApi('/b/', fakeFetch(answers)), id: ID, sleep: t.sleep, now: t.now, maxRetryMs: 60_000 });
    assert.deepEqual(plain(r), { error: 'network' });
    let stop = false;
    const s = await D.pollJob({ api: D.makeApi('/b/', fakeFetch([[200, { status: 'ok', job: job('queued') }]])), id: ID,
      sleep: async () => { stop = true; }, now: t.now, shouldStop: () => stop });
    assert.deepEqual(plain(s), { stopped: true });
  });
  test('a malformed job is refused', async () => {
    const t = fakeTime();
    const r = await D.pollJob({ api: D.makeApi('/b/', fakeFetch([[200, { status: 'ok', job: { id: '../x', state: 'ready' } }]])),
      id: ID, sleep: t.sleep, now: t.now });
    assert.deepEqual(plain(r), { error: 'bad_response' });
  });
  test('a cache hit (200 ready) needs no polling; a refused submit returns its code', async () => {
    const t = fakeTime();
    const f = fakeFetch([[200, { status: 'ready', job: job('ready', { fileUrl: 'file?id=' + ID }), remaining: 2 }]]);
    let submitted = null;
    const r = await D.runJob({ api: D.makeApi('/b/', f), body: { url: 'u' }, sleep: t.sleep, now: t.now, onSubmitted: j => { submitted = j.id; } });
    assert.equal(r.job.state, 'ready');
    assert.equal(r.remaining, 2);
    assert.equal(submitted, ID);
    assert.equal(f.calls.length, 1);
    const refused = await D.runJob({ api: D.makeApi('/b/', fakeFetch([[403, { status: 'error', error: { code: 'code_exhausted' } }]])),
      body: { url: 'u' }, sleep: t.sleep, now: t.now });
    assert.deepEqual(plain(refused), { error: 'code_exhausted', http: 403 });
  });
  test('202 queued is followed until it fails, refunded', async () => {
    const t = fakeTime();
    const f = fakeFetch([[202, { status: 'queued', job: job('queued', { position: 1 }), remaining: 3 }],
      [200, { status: 'ok', job: job('failed', { error: { code: 'video_unavailable' }, refunded: true }), remaining: 4 }]]);
    const r = await D.runJob({ api: D.makeApi('/b/', f), body: { url: 'u' }, sleep: t.sleep, now: t.now });
    assert.equal(r.job.error.code, 'video_unavailable');
    assert.equal(r.job.refunded, true);
    assert.equal(r.remaining, 4);
    assert.equal(f.calls[1].url, '/b/job?id=' + ID);
  });
});

describe('codeStore', () => {
  function mem() {
    const m = new Map();
    return { m, getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) };
  }
  test('the tab only by default; localStorage only when remembered', () => {
    const local = mem(), session = mem();
    const s = D.codeStore(local, session);
    s.set(' ABC ', false);
    assert.equal(session.m.get('yt-code'), 'ABC');
    assert.ok(!local.m.has('yt-code'));
    assert.equal(s.get(), 'ABC');
    assert.equal(s.remembered(), false);
    s.set('ABC', true);
    assert.equal(local.m.get('yt-code'), 'ABC');
    assert.ok(!session.m.has('yt-code'));
    assert.equal(s.remembered(), true);
    s.set('', true);
    assert.ok(!local.m.has('yt-code') && !session.m.has('yt-code'));
  });
  test('blocked storage never throws', () => {
    const boom = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
    const s = D.codeStore(boom, null);
    assert.doesNotThrow(() => s.set('X', true));
    assert.equal(s.get(), '');
    assert.equal(s.remembered(), false);
  });
});

describe('index.html', () => {
  test('the four yt-*.js share one ?v= and load after common.js', () => {
    const tags = [...PAGE.matchAll(/<script src="(yt-[a-z]+\.js)\?v=(\d{8})"><\/script>/g)];
    assert.deepEqual(tags.map(m => m[1]).sort(), ['yt-command.js', 'yt-download.js', 'yt-library.js', 'yt-tabs.js']);
    assert.equal(new Set(tags.map(m => m[2])).size, 1);
    assert.ok(PAGE.indexOf('<script src="../../js/common.js">') < PAGE.indexOf('<script src="yt-download.js'));
  });
  test('no YouTube-cookie hint is left on the page', () => {
    assert.doesNotMatch(PAGE, /cookie/i);
  });
  test('the code box, the no-code notice with both tab links, and no old stream client', () => {
    for (const id of ['dlCodeBox', 'dlCode', 'dlCodeCheck', 'dlCodeRemember', 'dlCodeInfo', 'dlCodeNotice']) assert.match(PAGE, new RegExp(`id="${id}"`));
    const notice = PAGE.slice(PAGE.indexOf('id="dlCodeNotice"'), PAGE.indexOf('</div>\n    </div>', PAGE.indexOf('id="dlCodeNotice"')));
    assert.match(notice, /href="#app"/);
    assert.match(notice, /href="#library"/);
    assert.match(notice, /Ask the site owner for a download code/);
    assert.doesNotMatch(PAGE, /localFetch|status === 'tunnel'|\/stream\//);
  });
  test('the FAQ in ld+json matches the visible FAQ word for word', () => {
    const ld = JSON.parse(PAGE.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
    const faq = ld.find(x => x['@type'] === 'FAQPage').mainEntity;
    const visible = PAGE.slice(PAGE.indexOf('<details class="yt-faq">'), PAGE.indexOf('</details>', PAGE.indexOf('<details class="yt-faq">')));
    const pairs = [...visible.matchAll(/<h3>([^<]+)<\/h3>\s*<p>([^<]+)<\/p>/g)].map(m => [m[1], m[2]]);
    assert.deepEqual(pairs, faq.map(q => [q.name, q.acceptedAnswer.text]));
    assert.ok(pairs.some(([q]) => /download code/.test(q)));
  });
});

describe('privacy.html', () => {
  test('the YouTube row names the code, the operator\'s computer, the temporary file and no cookies', () => {
    const row = PRIVACY.match(/<tr><td>YouTube Downloader<\/td>[\s\S]*?<\/tr>/)[0];
    assert.match(row, /download code/);
    assert.match(row, /home computer/);
    assert.match(row, /limited time/);
    assert.match(row, /No YouTube account or cookies/);
    assert.match(row, /keyed hash/);
  });
  test('the retention wording matches the code: 7 days after the job ends, a pseudonym, the cache up to a year', () => {
    const row = PRIVACY.match(/<tr><td>YouTube Downloader<\/td>[\s\S]*?<\/tr>/)[0];
    assert.match(row, /7 days after the job ends/);
    assert.match(row, /pseudonym/);
    assert.match(row, /never more than a year/);
    assert.match(row, /per IP address and per network/);
    assert.ok(!/no IP address/.test(row), 'a keyed hash of an address is not "no IP address"');
    const { RANGES } = require('../lib/yt-settings');
    assert.equal(RANGES.cacheMaxAgeDays[1], 365, 'the "never more than a year" wording follows this range');
    assert.equal(RANGES.jobTtlHours[1], 168, 'the "up to a week" wording follows this range');
  });
});

describe('saved API base', () => {
  test('the page ignores and removes the old yt-local-url value (it pointed at the old API)', () => {
    assert.match(PAGE, /const LS_LOCAL\s+= 'yt-api-base';/);
    assert.match(PAGE, /localStorage\.removeItem\('yt-local-url'\)/);
  });
});
