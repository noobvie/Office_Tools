'use strict';

// routes/yt-public.js + routes/yt-worker.js over HTTP (routes/yt-mount.js on 127.0.0.1:0):
// the server_off and not_configured contracts, requester flow, worker auth and protocol, chunk
// upload validation, file delivery (streamed and X-Accel-Redirect), and the proxy never leaving.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { makeYtHarness, mediaBytes, sha256, SECRET, MiB } = require('./helpers/yt-harness');
const { rotateWorkerKey } = require('../lib/yt-worker-auth');
const { writeProxy } = require('../lib/yt-settings');

const URL1 = 'https://youtu.be/dQw4w9WgXcQ';
const SERVER_OFF = '{"status":"error","error":{"code":"server_off"}}';

async function withHarness(opts, fn) {
  const h = await makeYtHarness(opts);
  try { await fn(h); } finally { await h.close(); }
}

function worker(h, key) {
  const auth = { authorization: `Bearer ${key}` };
  return {
    post: (p, body) => h.call('POST', `/api/yt/worker/${p}`, { body: { protocol: 1, ...body }, headers: auth }),
    chunk: (q, raw, sha) => h.call('PUT', `/api/yt/worker/chunk?${q}`, { raw, headers: { ...auth, 'x-chunk-sha256': sha } }),
    ping: () => h.call('GET', '/api/yt/worker/ping', { headers: auth }),
  };
}

const online = h => h.db.prepare('INSERT INTO yt_worker (id, last_seen) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen').run(h.clock.t);

test('without YT_SECRET every route answers 503 not_configured', () => withHarness({ env: { YT_SECRET: '' } }, async h => {
  for (const [m, p] of [['GET', '/api/yt/status'], ['POST', '/api/yt/jobs'], ['GET', '/api/yt/job?id=x'], ['GET', '/api/yt/worker/ping']]) {
    const r = await h.call(m, p, { body: m === 'POST' ? {} : undefined });
    assert.equal(r.status, 503, p);
    assert.deepEqual(r.json, { status: 'error', error: { code: 'not_configured' } });
  }
}));

test('switch off: the requester routes answer the exact server_off body and the worker gets no job', () => withHarness({}, async h => {
  h.db.prepare("INSERT INTO admin_settings (key, value_json) VALUES ('yt_download', '{\"enabled\":false}')").run();
  for (const [m, p] of [['GET', '/api/yt/'], ['GET', '/api/yt/status'], ['POST', '/api/yt/jobs'], ['POST', '/api/yt/code']]) {
    const r = await h.call(m, p, { body: m === 'POST' ? { url: URL1 } : undefined });
    assert.equal(r.status, 503, p);
    assert.equal(r.text, SERVER_OFF, p);
  }
  const key = rotateWorkerKey(h.db, h.clock.t);
  const r = await worker(h, key).post('claim', {});
  assert.equal(r.status, 204);
}));

test('status reports the engine, availability and limits; a job while the worker is offline is refused before any charge', () => withHarness({}, async h => {
  let r = await h.call('GET', '/api/yt/status');
  assert.deepEqual(r.json, { status: 'ok', engine: 'home', available: false, reason: 'worker_offline', codesRequired: true, queue: { length: 0 }, limits: { maxHeight: 1080, maxDurationMin: 240 } });
  const code = h.yt.codes.create({ downloads: 1 });
  r = await h.call('POST', '/api/yt/jobs', { body: { url: URL1, code: code.code } });
  assert.deepEqual([r.status, r.json.error.code], [503, 'worker_offline']);
  assert.equal(h.yt.codes.get(code.row.id).used, 0);
  online(h);
  r = await h.call('GET', '/api/yt/');
  assert.equal(r.json.available, true);
  assert.equal(r.json.reason, undefined);
}));

test('codes: required, checked, locked after repeated failures', () => withHarness({}, async h => {
  online(h);
  let r = await h.call('POST', '/api/yt/jobs', { body: { url: URL1 } });
  assert.deepEqual([r.status, r.json.error.code], [403, 'code_required']);
  r = await h.call('POST', '/api/yt/code', { body: {} });
  assert.deepEqual([r.status, r.json.error.code], [400, 'missing_code']);
  const code = h.yt.codes.create({ downloads: 4, expiresAt: h.clock.t + 3_600_000 });
  r = await h.call('POST', '/api/yt/code', { body: { code: code.code } });
  assert.deepEqual(r.json, { status: 'ok', remaining: 4, expiresAt: h.clock.t + 3_600_000 });
  for (let i = 0; i < 10; i++) await h.call('POST', '/api/yt/code', { ip: '192.0.2.5', body: { code: 'ZZZZ-ZZZZ-ZZZZ-ZZZZ' } });
  r = await h.call('POST', '/api/yt/code', { ip: '192.0.2.5', body: { code: 'YYYY-YYYY-YYYY-YYYY' } });
  assert.deepEqual([r.status, r.json.error.code], [429, 'code_locked'], 'further wrong guesses are locked');
  r = await h.call('POST', '/api/yt/jobs', { ip: '192.0.2.5', body: { url: URL1, code: 'YYYY-YYYY-YYYY-YYYY' } });
  assert.deepEqual([r.status, r.json.error.code], [429, 'code_locked']);
  assert.equal(h.yt.codes.get(code.row.id).used, 0);
  r = await h.call('POST', '/api/yt/code', { ip: '192.0.2.5', body: { code: code.code } });
  assert.deepEqual([r.status, r.json.remaining], [200, 4], 'the right code passes the lock');
  r = await h.call('POST', '/api/yt/jobs', { ip: '192.0.2.5', body: { url: URL1, code: code.code } });
  assert.equal(r.status, 202);
  assert.equal(h.yt.codes.get(code.row.id).used, 1);
}));

test('input errors and the per-visitor submit limit', () => withHarness({ settings: { codesRequired: false }, publicOpts: { perVisitor: 3 } }, async h => {
  online(h);
  let r = await h.call('POST', '/api/yt/jobs', { body: {} });
  assert.equal(r.json.error.code, 'missing_url');
  r = await h.call('POST', '/api/yt/jobs', { body: { url: 'https://evil.example/' } });
  assert.equal(r.json.error.code, 'unsupported_host');
  r = await h.call('POST', '/api/yt/jobs', { body: { url: URL1, audioBitrate: '1' } });
  assert.deepEqual([r.status, r.json.error.code], [400, 'invalid_option']);
  r = await h.call('POST', '/api/yt/jobs', { body: { url: URL1 } });
  assert.deepEqual([r.status, r.json.error.code], [429, 'rate_limit']);
  r = await h.call('POST', '/api/yt/jobs', { ip: '198.51.100.9', body: { url: URL1 } });
  assert.equal(r.status, 202, 'another visitor is not limited');
  assert.equal(r.json.remaining, null, 'no code, no remaining count');
}));

test('full flow: long-poll claim wakes, chunked upload, ready, file streamed; a cache hit costs one download', () => withHarness({ settings: { chunkMiB: 1 }, claimWaitMs: 5000 }, async h => {
  const key = rotateWorkerKey(h.db, h.clock.t);
  const w = worker(h, key);
  const claimP = w.post('claim', { version: '1.0.0', ytdlp: '2026.11.01', ffmpeg: '7.1', deno: '2.5' });
  await new Promise(r => setTimeout(r, 100));
  const code = h.yt.codes.create({ downloads: 3 });
  let r = await h.call('POST', '/api/yt/jobs', { body: { url: URL1, code: code.code, videoQuality: 'max' } });
  assert.equal(r.status, 202);
  assert.deepEqual(r.json, { status: 'queued', job: { id: r.json.job.id, state: 'queued', position: 1 }, remaining: 2 });
  const jobId = r.json.job.id;
  assert.match(jobId, /^[0-9a-f]{32}$/);
  const claim = await claimP;
  assert.equal(claim.status, 200);
  const job = claim.json.job;
  assert.deepEqual(Object.keys(job).sort(), ['chunkSize', 'id', 'lease', 'limits', 'spec', 'url']);
  assert.deepEqual([job.id, job.url, job.spec, job.chunkSize], [jobId, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', { mode: 'video', height: 1080 }, MiB]);
  assert.equal(h.yt.auth.status().info.ytdlp, '2026.11.01');
  r = await w.post('heartbeat', { id: jobId, lease: job.lease, phase: 'download', progress: 50 });
  assert.deepEqual(r.json, { ok: true, cancel: false });
  r = await h.call('GET', `/api/yt/job?id=${jobId}`);
  assert.deepEqual(r.json, { status: 'ok', job: { id: jobId, state: 'running', phase: 'download', progress: 50 }, remaining: 2 });

  const buf = mediaBytes('mp4', 2 * MiB + 123);
  r = await w.post('upload/init', { id: jobId, lease: job.lease, size: buf.length, sha256: sha256(buf), ext: 'mp4', title: 'Rick "Roll"', durationS: 212 });
  assert.deepEqual(r.json, { chunkSize: MiB, chunks: 3, received: [] });
  const q = i => `id=${jobId}&lease=${job.lease}&i=${i}`;
  const part = i => buf.subarray(i * MiB, (i + 1) * MiB);
  for (const i of [2, 0, 1]) {
    r = await w.chunk(q(i), part(i), sha256(part(i)));
    assert.equal(r.status, 200, r.text);
  }
  assert.deepEqual(r.json, { received: [0, 1, 2] });
  r = await w.post('complete', { id: jobId, lease: job.lease });
  assert.deepEqual(r.json, { ok: true });

  r = await h.call('GET', `/api/yt/job?id=${jobId}`);
  assert.equal(r.json.job.state, 'ready');
  assert.equal(r.json.job.fileUrl, `file?id=${jobId}`);
  assert.equal(r.json.job.filename, 'Rick Roll.mp4');
  r = await h.call('GET', `/api/yt/${r.json.job.fileUrl}`);
  assert.equal(r.status, 200);
  assert.equal(sha256(r.buf), sha256(buf));
  assert.equal(r.headers['content-type'], 'video/mp4');
  assert.equal(r.headers['cache-control'], 'private, no-store');
  assert.match(r.headers['content-disposition'], /^attachment; filename="Rick Roll\.mp4"; filename\*=UTF-8''Rick%20Roll\.mp4$/);
  r = await h.call('HEAD', `/api/yt/file?id=${jobId}`);
  assert.deepEqual([r.status, r.buf.length, r.headers['content-length']], [200, 0, String(buf.length)]);
  r = await h.call('GET', `/api/yt/file?id=${jobId}`, { headers: { range: 'bytes=0-9' } });
  assert.deepEqual([r.status, r.buf], [206, buf.subarray(0, 10)]);

  // Same video and options from someone else: served from the cache, no worker needed.
  h.clock.t += 10 * 60_000;
  r = await h.call('POST', '/api/yt/jobs', { ip: '198.51.100.20', body: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1', code: code.code, videoQuality: '1080' } });
  assert.deepEqual([r.status, r.json.status, r.json.job.state, r.json.remaining], [200, 'ready', 'ready', 1]);
}));

test('X-Accel-Redirect delivery when YT_ACCEL_PREFIX is set; expired and unknown links', () => withHarness({ env: { YT_ACCEL_PREFIX: '/_ot_yt_files/' }, settings: { codesRequired: false, jobTtlHours: 1 } }, async h => {
  online(h);
  let r = await h.call('POST', '/api/yt/jobs', { body: { url: URL1, downloadMode: 'audio' } });
  const jobId = r.json.job.id;
  const c = h.yt.jobs.claim('home');
  const buf = mediaBytes('mp3', 1000);
  h.yt.jobs.uploadInit(c.id, c.lease, { size: 1000, sha256: sha256(buf), ext: 'mp3', title: 'Song' });
  h.yt.jobs.uploadChunk(c.id, c.lease, 0, buf, sha256(buf));
  await h.yt.jobs.uploadComplete(c.id, c.lease);
  r = await h.call('GET', `/api/yt/file?id=${jobId}`);
  const row = h.yt.jobs.get(jobId);
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-accel-redirect'], `/_ot_yt_files/${row.cache_key}.mp3`);
  assert.equal(r.headers['content-type'], 'audio/mpeg');
  assert.equal(r.buf.length, 0);
  r = await h.call('GET', '/api/yt/file?id=0123456789abcdef0123456789abcdef');
  assert.equal(r.status, 404);
  assert.match(r.headers['content-type'], /text\/html/);
  r = await h.call('GET', '/api/yt/file?id=nope', { headers: { accept: 'application/json' } });
  assert.deepEqual([r.status, r.json.error.code], [404, 'not_found']);
  h.clock.t += 3_600_000;
  r = await h.call('GET', `/api/yt/file?id=${jobId}`, { headers: { accept: 'application/json' } });
  assert.deepEqual([r.status, r.json.error.code], [410, 'expired']);
}));

test('worker auth: missing, wrong and rotated keys get 401; 20 bad keys an hour get 429; protocol mismatch 426', () => withHarness({}, async h => {
  let r = await h.call('GET', '/api/yt/worker/ping');
  assert.deepEqual([r.status, r.json], [401, { status: 'error', error: { code: 'bad_key' } }]);
  const old = rotateWorkerKey(h.db, h.clock.t);
  r = await worker(h, old).ping();
  assert.deepEqual(r.json, { ok: true, engine: 'home' });
  assert.ok(h.yt.auth.status().lastSeen, 'every call refreshes last_seen');
  const key = rotateWorkerKey(h.db, h.clock.t);
  r = await worker(h, old).ping();
  assert.equal(r.status, 401, 'the old key is dead at once');
  assert.equal((await worker(h, key).ping()).status, 200);
  r = await h.call('POST', '/api/yt/worker/claim', { body: { protocol: 2 }, headers: { authorization: `Bearer ${key}` } });
  assert.deepEqual([r.status, r.json.error.code], [426, 'upgrade_required']);
  r = await h.call('POST', '/api/yt/worker/heartbeat', { body: {}, headers: { authorization: `Bearer ${key}` } });
  assert.equal(r.status, 426, 'a missing protocol is a mismatch too');
  for (let i = 0; i < 20; i++) await h.call('GET', '/api/yt/worker/ping', { ip: '192.0.2.77', headers: { authorization: 'Bearer otw_wrong' } });
  r = await h.call('GET', '/api/yt/worker/ping', { ip: '192.0.2.77', headers: { authorization: 'Bearer otw_wrong' } });
  assert.equal(r.status, 429, 'further wrong keys are locked out');
  r = await h.call('GET', '/api/yt/worker/ping', { ip: '192.0.2.77', headers: { authorization: `Bearer ${key}` } });
  assert.equal(r.status, 200, 'the right key always passes');
  assert.equal(h.yt.auth.status().lastIp, '192.0.2.77', 'the last address is recorded');
  r = await h.call('GET', '/api/yt/worker/ping', { ip: '192.0.2.78', headers: { authorization: 'Bearer otw_wrong' } });
  assert.equal(r.status, 401, 'other addresses are not locked');
}));

test('chunk upload over HTTP: bad index, bad hash, oversize body, wrong job, replay, no upload', () => withHarness({ settings: { codesRequired: false, chunkMiB: 1 } }, async h => {
  online(h);
  const key = rotateWorkerKey(h.db, h.clock.t);
  const w = worker(h, key);
  await h.call('POST', '/api/yt/jobs', { body: { url: URL1 } });
  await h.call('POST', '/api/yt/jobs', { ip: '198.51.100.3', body: { url: 'https://youtu.be/aaaaaaaaaaa' } });
  const a = (await w.post('claim', {})).json.job;
  const b = (await w.post('claim', {})).json.job;
  const buf = mediaBytes('mp4', MiB + 10);
  const p0 = buf.subarray(0, MiB);
  let r = await w.chunk(`id=${a.id}&lease=${a.lease}&i=0`, p0, sha256(p0));
  assert.deepEqual([r.status, r.json.error.code], [409, 'lease_lost'], 'no upload/init yet');
  await w.post('upload/init', { id: a.id, lease: a.lease, size: buf.length, sha256: sha256(buf), ext: 'mp4', title: 't' });
  r = await w.chunk(`id=${a.id}&lease=${a.lease}&i=2`, p0, sha256(p0));
  assert.deepEqual([r.status, r.json.error.code], [400, 'bad_index']);
  r = await w.chunk(`id=${a.id}&lease=${a.lease}&i=x`, p0, sha256(p0));
  assert.deepEqual([r.status, r.json.error.code], [400, 'bad_index']);
  r = await w.chunk(`id=${a.id}&lease=${a.lease}&i=0`, p0, sha256(Buffer.from('x')));
  assert.deepEqual([r.status, r.json.error.code], [400, 'hash_mismatch']);
  r = await w.chunk(`id=${a.id}&lease=${a.lease}&i=1`, p0, sha256(p0));
  assert.deepEqual([r.status, r.json.error.code], [400, 'bad_length'], 'a full-size body where the 10-byte remainder belongs');
  r = await w.chunk(`id=${a.id}&lease=${b.lease}&i=0`, p0, sha256(p0));
  assert.deepEqual([r.status, r.json.error.code], [409, 'lease_lost'], 'another job\'s lease');
  r = await w.chunk(`id=${a.id}&lease=${a.lease}&i=0`, p0, sha256(p0));
  assert.deepEqual(r.json, { received: [0] });
  r = await w.chunk(`id=${a.id}&lease=${a.lease}&i=0`, p0, sha256(p0));
  assert.deepEqual(r.json, { received: [0] }, 'a resent chunk is accepted');
  r = await w.post('upload/init', { id: a.id, lease: a.lease, size: buf.length, sha256: sha256(buf), ext: 'mp4', title: 't' });
  assert.deepEqual(r.json.received, [0], 'init resumes');
  const p1 = buf.subarray(MiB);
  await w.chunk(`id=${a.id}&lease=${a.lease}&i=1`, p1, sha256(p1));
  assert.deepEqual((await w.post('complete', { id: a.id, lease: a.lease })).json, { ok: true });
  r = await w.chunk(`id=${a.id}&lease=${a.lease}&i=0`, p0, sha256(p0));
  assert.deepEqual([r.status, r.json.error.code], [409, 'lease_lost'], 'replay after completion');
  r = await w.post('fail', { id: b.id, lease: b.lease, code: 'youtube_blocked', message: 'ERROR: Sign in to confirm' });
  assert.deepEqual(r.json, { ok: true });
  r = await h.call('GET', `/api/yt/job?id=${b.id}`);
  assert.deepEqual(r.json.job.error, { code: 'youtube_blocked', message: 'ERROR: Sign in to confirm' });
}));

test('cancel over HTTP, and the long-poll claim answers 204 when nothing comes', () => withHarness({ settings: { codesRequired: false }, claimWaitMs: 150 }, async h => {
  online(h);
  const key = rotateWorkerKey(h.db, h.clock.t);
  let r = await worker(h, key).post('claim', {});
  assert.equal(r.status, 204);
  r = await h.call('POST', '/api/yt/jobs', { body: { url: URL1 } });
  const id = r.json.job.id;
  r = await h.call('POST', '/api/yt/job/cancel', { body: { id } });
  assert.deepEqual(r.json, { status: 'ok', job: { id, state: 'cancelled', error: { code: 'cancelled', message: '' }, refunded: false }, refunded: false });
  r = await h.call('POST', '/api/yt/job/cancel', { body: { id } });
  assert.deepEqual([r.status, r.json.error.code], [409, 'not_cancellable']);
  h.db.prepare("INSERT INTO admin_settings (key, value_json) VALUES ('yt_engine', ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json")
    .run(JSON.stringify({ ...h.yt.getSettings(), engine: 'vps' }));
  r = await worker(h, key).post('claim', {});
  assert.equal(r.status, 204, 'engine vps: the home worker gets nothing');
}));

test('the proxy URL never leaves: not in any answer, not in the claim, scrubbed from failure text', () => withHarness({ settings: { codesRequired: false } }, async h => {
  const proxy = 'socks5h://alice:pa55word@proxy.example:1080';
  writeProxy(h.db, SECRET, proxy);
  online(h);
  const key = rotateWorkerKey(h.db, h.clock.t);
  const w = worker(h, key);
  const answers = [];
  answers.push(await h.call('GET', '/api/yt/status'));
  const sub = await h.call('POST', '/api/yt/jobs', { body: { url: URL1 } });
  answers.push(sub);
  const claim = await w.post('claim', {});
  answers.push(claim, await w.ping());
  answers.push(await w.post('fail', { id: claim.json.job.id, lease: claim.json.job.lease, code: 'ytdlp_error', message: `proxy ${proxy} refused (alice / pa55word)` }));
  answers.push(await h.call('GET', `/api/yt/job?id=${sub.json.job.id}`));
  for (const a of answers) for (const leak of ['alice', 'pa55word', 'proxy.example', 'socks5h']) assert.ok(!a.text.includes(leak), `${leak} in ${a.text}`);
  assert.match(answers.at(-1).json.job.error.message, /\[redacted\]/);
  const stored = h.db.prepare('SELECT error_msg FROM yt_jobs').get().error_msg;
  assert.ok(!stored.includes('pa55word'), 'not stored either');
}));

test('chunk refusals read the body before answering: 60 refused 1 MiB PUTs all get their answer, none a reset', () => withHarness({ settings: { codesRequired: false, chunkMiB: 1 } }, async h => {
  online(h);
  const key = rotateWorkerKey(h.db, h.clock.t);
  const w = worker(h, key);
  await h.call('POST', '/api/yt/jobs', { body: { url: URL1 } });
  const a = (await w.post('claim', {})).json.job;
  const buf = mediaBytes('mp4', MiB + 10);
  const p0 = buf.subarray(0, MiB);
  await w.post('upload/init', { id: a.id, lease: a.lease, size: buf.length, sha256: sha256(buf), ext: 'mp4', title: 't' });
  const cases = [
    [`id=${a.id}&lease=${'0'.repeat(32)}&i=0`, 409, 'lease_lost'],
    [`id=${a.id}&lease=${a.lease}&i=7`, 400, 'bad_index'],
    [`id=${a.id}&lease=${a.lease}&i=1`, 400, 'bad_length'],
  ];
  for (let n = 0; n < 20; n++) {
    for (const [q, status, code] of cases) {
      const r = await w.chunk(q, p0, sha256(p0));
      assert.deepEqual([r.status, r.json?.error?.code], [status, code], q);
    }
  }
  const r = await h.call('PUT', `/api/yt/worker/chunk?id=${a.id}&lease=${a.lease}&i=0`, { raw: p0, headers: { 'x-chunk-sha256': sha256(p0), authorization: 'Bearer otw_wrong' } });
  assert.equal(r.status, 401, 'an auth refusal drains too');
}));

test('readBody: an over-long body is drained (or cut at the hard cap), never buffered', async () => {
  const { PassThrough } = require('stream');
  const { readBody } = require('../routes/yt-worker');
  const fake = () => { const s = new PassThrough(); s.complete = false; s.on('end', () => { s.complete = true; }); return s; };
  let req = fake();
  let p = readBody(req, 10, 100);
  req.end(Buffer.alloc(50));
  assert.deepEqual(await p, { over: true, drained: true });
  req = fake();
  p = readBody(req, 10, 100);
  req.write(Buffer.alloc(80)); req.write(Buffer.alloc(80));
  assert.deepEqual(await p, { over: true, drained: false });
  req = fake();
  p = readBody(req, 10, 100);
  req.end(Buffer.from('0123456789'));
  assert.equal((await p).buf.length, 10);
});

test('one chunk per job in flight: a second PUT while the first body is still arriving answers 409 busy', () => withHarness({ settings: { codesRequired: false, chunkMiB: 1 } }, async h => {
  const http = require('http');
  online(h);
  const key = rotateWorkerKey(h.db, h.clock.t);
  const w = worker(h, key);
  await h.call('POST', '/api/yt/jobs', { body: { url: URL1 } });
  const a = (await w.post('claim', {})).json.job;
  const buf = mediaBytes('mp4', MiB + 10);
  const p0 = buf.subarray(0, MiB);
  await w.post('upload/init', { id: a.id, lease: a.lease, size: buf.length, sha256: sha256(buf), ext: 'mp4', title: 't' });
  const slow = http.request({
    host: '127.0.0.1', port: h.port, method: 'PUT', path: `/api/yt/worker/chunk?id=${a.id}&lease=${a.lease}&i=0`, agent: false,
    headers: { authorization: `Bearer ${key}`, 'x-chunk-sha256': sha256(p0), 'content-length': p0.length, 'content-type': 'application/octet-stream', 'x-real-ip': '203.0.113.1' },
  });
  const slowDone = new Promise((resolve, reject) => {
    slow.on('response', res => { const parts = []; res.on('data', d => parts.push(d)); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(parts)) })); });
    slow.on('error', reject);
  });
  slow.write(p0.subarray(0, 1000));
  await new Promise(r => setTimeout(r, 100));
  const r = await w.chunk(`id=${a.id}&lease=${a.lease}&i=0`, p0, sha256(p0));
  assert.deepEqual([r.status, r.json.error.code], [409, 'busy']);
  slow.end(p0.subarray(1000));
  assert.deepEqual(await slowDone, { status: 200, json: { received: [0] } });
  const again = await w.chunk(`id=${a.id}&lease=${a.lease}&i=0`, p0, sha256(p0));
  assert.equal(again.status, 200, 'the slot is free again');
}));

test('complete over HTTP: 202 pending while finalize runs, 200 when called again', () => withHarness({ settings: { codesRequired: false, chunkMiB: 1 } }, async h => {
  online(h);
  const key = rotateWorkerKey(h.db, h.clock.t);
  const w = worker(h, key);
  await h.call('POST', '/api/yt/jobs', { body: { url: URL1 } });
  const a = (await w.post('claim', {})).json.job;
  const buf = mediaBytes('mp4', 1000);
  await w.post('upload/init', { id: a.id, lease: a.lease, size: 1000, sha256: sha256(buf), ext: 'mp4', title: 't' });
  await w.chunk(`id=${a.id}&lease=${a.lease}&i=0`, buf, sha256(buf));
  let release;
  const gate = new Promise(r => { release = r; });
  const real = h.yt.files.finalize;
  h.yt.files.finalize = async (...x) => { await gate; return real(...x); };
  const orig = h.yt.jobs.uploadComplete;
  h.yt.jobs.uploadComplete = (id, lease) => orig(id, lease, { waitMs: 50 });
  let r = await w.post('complete', { id: a.id, lease: a.lease });
  assert.deepEqual([r.status, r.json], [202, { ok: true, pending: true }]);
  release();
  await new Promise(res => setTimeout(res, 50));
  r = await w.post('complete', { id: a.id, lease: a.lease });
  assert.deepEqual([r.status, r.json], [200, { ok: true }]);
}));

test('a valid code skips the per-visitor submit limit (a playlist of more than 20); code-less and bad-code requests keep it', () => withHarness({ publicOpts: { perVisitor: 3 }, settings: { maxActivePerCode: 100, maxActivePerVisitor: 100, maxQueued: 100 } }, async h => {
  online(h);
  const code = h.yt.codes.create({ downloads: 50 });
  for (let i = 0; i < 25; i++) {
    const r = await h.call('POST', '/api/yt/jobs', { body: { url: `https://youtu.be/vid${String(i).padStart(8, '0')}`, code: code.code } });
    assert.equal(r.status, 202, `item ${i}: ${JSON.stringify(r.json)}`);
  }
  for (let i = 0; i < 3; i++) await h.call('POST', '/api/yt/jobs', { body: { url: URL1, code: 'ZZZZ-ZZZZ-ZZZZ-ZZZZ' } });
  const r = await h.call('POST', '/api/yt/jobs', { body: { url: URL1, code: 'ZZZZ-ZZZZ-ZZZZ-ZZZZ' } });
  assert.deepEqual([r.status, r.json.error.code], [429, 'rate_limit'], 'a bad code is limited per visitor');
}));
