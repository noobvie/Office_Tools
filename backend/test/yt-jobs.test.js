'use strict';

// lib/yt-jobs.js — the job state machine: submit (caps + charge + insert), queue order and
// position, claim + lease, long-poll wake, upload, complete, failures with refund, every timeout.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { makeYtJobs } = require('../lib/yt-jobs');
const { makeYtCodes } = require('../lib/yt-codes');
const { makeYtFiles } = require('../lib/yt-files');
const { readEngineSettings } = require('../lib/yt-settings');
const { cacheKey } = require('../lib/yt-options');
const { makeDb, tmpDir, setSettings, mediaBytes, sha256, quiet, T0, SECRET, MiB } = require('./helpers/yt-harness');

const MIN = 60_000;
const SPEC = { mode: 'video', height: 720 };
const vid = n => `video${String(n).padStart(6, '0')}`;

function setup(settings = {}) {
  const clock = { t: T0 };
  const now = () => clock.t;
  const db = makeDb();
  const dir = tmpDir();
  setSettings(db, { chunkMiB: 1, ...settings });
  const codes = makeYtCodes({ db, secret: SECRET, now });
  const files = makeYtFiles({ dataDir: path.join(dir, 'c'), db, now, log: quiet, freeBytes: () => 1e15 });
  files.init();
  const jobs = makeYtJobs({ db, codes, files, getSettings: () => readEngineSettings(db), now });
  const submit = (n, extra = {}) => jobs.submit({ whoKey: `who${n % 1000}`, videoId: vid(n), spec: SPEC, cacheKey: cacheKey(vid(n), SPEC), ...extra });
  const done = () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { clock, db, codes, files, jobs, submit, done };
}

async function upload(jobs, c, buf) {
  const init = jobs.uploadInit(c.id, c.lease, { size: buf.length, sha256: sha256(buf), ext: 'mp4', title: 'My video' });
  assert.equal(init.ok, true, JSON.stringify(init));
  for (let i = 0; i < init.chunks; i++) {
    const part = buf.subarray(i * init.chunkSize, (i + 1) * init.chunkSize);
    assert.equal(jobs.uploadChunk(c.id, c.lease, i, part, sha256(part)).ok, true);
  }
  return jobs.uploadComplete(c.id, c.lease);
}

test('queue order, positions, and a full lifecycle queued → running → uploading → ready', async () => {
  const { clock, db, codes, jobs, submit, done } = setup();
  const code = codes.create({ downloads: 5 });
  const a = submit(1, { codeId: code.row.id });
  clock.t += 1;
  const b = submit(2);
  assert.equal(a.ok && b.ok, true);
  assert.deepEqual([jobs.view(a.row).position, jobs.view(jobs.get(b.row.id)).position], [1, 2]);
  assert.equal(codes.get(code.row.id).used, 1, 'charged on acceptance');
  const c = jobs.claim('home');
  assert.equal(c.id, a.row.id, 'oldest first');
  assert.equal(c.url, `https://www.youtube.com/watch?v=${vid(1)}`);
  assert.deepEqual(c.spec, SPEC);
  assert.equal(c.chunkSize, MiB);
  assert.deepEqual(c.limits, { maxDurationS: 240 * 60, maxFilesize: 4 * 1024 ** 3, maxRuntimeMs: 45 * MIN });
  assert.equal(jobs.view(jobs.get(b.row.id)).position, 1);
  assert.deepEqual(jobs.heartbeat(c.id, c.lease, { phase: 'download', progress: 41.6 }), { ok: true, cancel: false });
  assert.deepEqual(jobs.view(jobs.get(c.id)), { id: c.id, state: 'running', phase: 'download', progress: 42 });
  const buf = mediaBytes('mp4', MiB + 500);
  assert.deepEqual(await upload(jobs, c, buf), { ok: true });
  const v = jobs.view(jobs.get(c.id));
  assert.equal(v.state, 'ready');
  assert.equal(v.filename, 'My video.mp4');
  assert.equal(v.fileUrl, `file?id=${c.id}`);
  assert.equal(v.expiresAt, clock.t + 24 * 3_600_000);
  assert.equal(db.prepare('SELECT pinned_until FROM yt_cache').get().pinned_until, v.expiresAt);
  assert.equal(codes.get(code.row.id).used, 1, 'a ready job is not refunded');
  done();
});

test('caps: queue length, active jobs per code and per visitor', () => {
  const { codes, submit, done } = setup({ maxQueued: 3, maxActivePerCode: 2, maxActivePerVisitor: 2 });
  const code = codes.create({ downloads: 10 });
  assert.equal(submit(1, { codeId: code.row.id }).ok, true);
  assert.equal(submit(1001, { codeId: code.row.id }).ok, true);
  assert.deepEqual(submit(2001, { codeId: code.row.id }), { ok: false, status: 429, code: 'too_many_active' });
  assert.equal(codes.get(code.row.id).used, 2, 'a refused job is not charged');
  assert.deepEqual(submit(1), { ok: false, status: 429, code: 'too_many_active' }, 'visitor who1 has two active');
  assert.equal(submit(3).ok, true);
  assert.deepEqual(submit(4), { ok: false, status: 503, code: 'queue_full' });
  done();
});

test('charge and insert are one transaction: an exhausted code inserts nothing', () => {
  const { db, codes, submit, done } = setup();
  const code = codes.create({ downloads: 1 });
  assert.equal(submit(1, { codeId: code.row.id }).ok, true);
  assert.deepEqual(submit(2, { codeId: code.row.id }), { ok: false, status: 403, code: 'code_exhausted' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM yt_jobs').get().n, 1);
  done();
});

test('cancel: queued only, refunded once', () => {
  const { codes, jobs, submit, done } = setup();
  const code = codes.create({ downloads: 2 });
  const a = submit(1, { codeId: code.row.id });
  const r = jobs.cancel(a.row.id);
  assert.equal(r.ok, true);
  assert.equal(r.refunded, true);
  assert.equal(codes.get(code.row.id).used, 0);
  assert.deepEqual(jobs.cancel(a.row.id), { ok: false, status: 409, code: 'not_cancellable' });
  assert.equal(codes.get(code.row.id).used, 0);
  const b = submit(2, { codeId: code.row.id });
  jobs.claim('home');
  assert.deepEqual(jobs.cancel(b.row.id), { ok: false, status: 409, code: 'not_cancellable' });
  assert.deepEqual(jobs.cancel('nope'), { ok: false, status: 404, code: 'not_found' });
  done();
});

test('worker failure refunds once; codes outside the list become ytdlp_error; the lease is required', () => {
  const { codes, jobs, submit, done } = setup();
  const code = codes.create({ downloads: 2 });
  submit(1, { codeId: code.row.id });
  const c = jobs.claim('home');
  assert.deepEqual(jobs.fail(c.id, 'f'.repeat(32), 'video_refused', 'x'), { ok: false, status: 409, code: 'lease_lost' });
  assert.deepEqual(jobs.fail(c.id, c.lease, 'rm -rf', 'Sign in to confirm\nyou are not a bot'), { ok: true });
  const v = jobs.view(jobs.get(c.id));
  assert.deepEqual(v.error, { code: 'ytdlp_error', message: 'Sign in to confirm you are not a bot' });
  assert.equal(v.refunded, true);
  assert.equal(codes.get(code.row.id).used, 0);
  assert.deepEqual(jobs.fail(c.id, c.lease, 'video_refused', ''), { ok: false, status: 409, code: 'lease_lost' });
  assert.deepEqual(jobs.heartbeat(c.id, c.lease, {}), { ok: true, cancel: true }, 'the worker is told to stop');
  assert.equal(codes.get(code.row.id).used, 0, 'still refunded only once');
  done();
});

test('upload validation: index bounds, exact length, per-chunk hash, wrong lease, replay, extension, size cap', async () => {
  const { jobs, submit, done } = setup({ maxFileGB: 1 });
  submit(1);
  const c = jobs.claim('home');
  const buf = mediaBytes('mp4', 2 * MiB + 10);
  assert.deepEqual(jobs.uploadInit(c.id, c.lease, { size: buf.length, sha256: sha256(buf), ext: 'mp3' }), { ok: false, status: 400, code: 'bad_ext' });
  assert.deepEqual(jobs.uploadInit(c.id, c.lease, { size: buf.length, sha256: 'zz', ext: 'mp4' }), { ok: false, status: 400, code: 'bad_request' });
  const init = jobs.uploadInit(c.id, c.lease, { size: buf.length, sha256: sha256(buf), ext: 'mp4' });
  assert.deepEqual([init.chunks, init.chunkSize, init.received], [3, MiB, []]);
  const p0 = buf.subarray(0, MiB);
  assert.deepEqual(jobs.uploadChunk(c.id, c.lease, 3, p0, sha256(p0)), { ok: false, status: 400, code: 'bad_index' });
  assert.deepEqual(jobs.uploadChunk(c.id, c.lease, -1, p0, sha256(p0)), { ok: false, status: 400, code: 'bad_index' });
  assert.deepEqual(jobs.uploadChunk(c.id, c.lease, 2, p0, sha256(p0)), { ok: false, status: 400, code: 'bad_length' });
  assert.deepEqual(jobs.uploadChunk(c.id, c.lease, 0, p0, sha256(Buffer.from('x'))), { ok: false, status: 400, code: 'hash_mismatch' });
  assert.deepEqual(jobs.uploadChunk(c.id, 'f'.repeat(32), 0, p0, sha256(p0)), { ok: false, status: 409, code: 'lease_lost' });
  assert.deepEqual(jobs.uploadChunk(c.id, c.lease, 0, p0, sha256(p0)), { ok: true, received: [0] });
  assert.deepEqual(jobs.uploadChunk(c.id, c.lease, 0, p0, sha256(p0)), { ok: true, received: [0] }, 'a retried chunk is accepted');
  // init again with the same file resumes; complete before every chunk arrived fails the job.
  assert.deepEqual(jobs.uploadInit(c.id, c.lease, { size: buf.length, sha256: sha256(buf), ext: 'mp4' }).received, [0]);
  assert.deepEqual(await jobs.uploadComplete(c.id, c.lease), { ok: false, status: 422, code: 'incomplete' });
  assert.equal(jobs.get(c.id).state, 'failed');
  assert.deepEqual(jobs.uploadChunk(c.id, c.lease, 1, p0, sha256(p0)), { ok: false, status: 409, code: 'lease_lost' }, 'replay after the end');
  // Over maxFileGB: 413, and the job ends.
  submit(2);
  const d = jobs.claim('home');
  assert.deepEqual(jobs.uploadInit(d.id, d.lease, { size: 1024 ** 3 + 1, sha256: sha256(buf), ext: 'mp4' }), { ok: false, status: 413, code: 'too_large' });
  assert.equal(jobs.get(d.id).error_code, 'too_large');
  done();
});

test('a whole-file hash mismatch at complete fails the job and refunds', async () => {
  const { codes, jobs, submit, done } = setup();
  const code = codes.create({ downloads: 1 });
  submit(1, { codeId: code.row.id });
  const c = jobs.claim('home');
  const buf = mediaBytes('mp4', 1000);
  jobs.uploadInit(c.id, c.lease, { size: 1000, sha256: sha256(Buffer.from('other')), ext: 'mp4' });
  jobs.uploadChunk(c.id, c.lease, 0, buf, sha256(buf));
  assert.deepEqual(await jobs.uploadComplete(c.id, c.lease), { ok: false, status: 422, code: 'hash_mismatch' });
  assert.equal(codes.get(code.row.id).used, 0);
  done();
});

test('queue timeout fails a waiting job with a refund', () => {
  const { clock, codes, jobs, submit, done } = setup({ queueTimeoutMin: 20 });
  const code = codes.create({ downloads: 1 });
  const a = submit(1, { codeId: code.row.id });
  clock.t += 19 * MIN;
  jobs.sweep();
  assert.equal(jobs.get(a.row.id).state, 'queued');
  clock.t += MIN;
  jobs.sweep();
  const v = jobs.view(jobs.get(a.row.id));
  assert.equal(v.state, 'failed');
  assert.equal(v.error.code, 'worker_timeout');
  assert.equal(v.refunded, true);
  assert.equal(codes.get(code.row.id).used, 0);
  done();
});

test('a silent worker: requeued once (old lease lost), then failed with a refund', () => {
  const { clock, codes, jobs, submit, done } = setup({ queueTimeoutMin: 240, maxRuntimeMin: 240 });
  const code = codes.create({ downloads: 1 });
  const a = submit(1, { codeId: code.row.id });
  const c1 = jobs.claim('home');
  clock.t += 91_000;
  jobs.sweep();
  assert.equal(jobs.get(a.row.id).state, 'queued');
  assert.deepEqual(jobs.heartbeat(c1.id, c1.lease, {}), { ok: false, status: 409, code: 'lease_lost' });
  const c2 = jobs.claim('home');
  assert.equal(c2.id, a.row.id);
  assert.equal(jobs.get(a.row.id).attempts, 2);
  clock.t += 91_000;
  jobs.sweep();
  assert.equal(jobs.get(a.row.id).state, 'failed');
  assert.equal(jobs.get(a.row.id).error_code, 'worker_timeout');
  assert.equal(codes.get(code.row.id).used, 0);
  done();
});

test('max runtime fails a running job even while it heartbeats; ready jobs expire; old rows are deleted', () => {
  const { clock, jobs, submit, done } = setup({ maxRuntimeMin: 10, jobTtlHours: 1 });
  const a = submit(1);
  const c = jobs.claim('home');
  for (let i = 0; i < 10; i++) { clock.t += MIN; jobs.heartbeat(c.id, c.lease, { phase: 'download' }); jobs.sweep(); }
  assert.equal(jobs.get(a.row.id).error_code, 'timeout');
  clock.t += 8 * 86_400_000;
  jobs.sweep();
  assert.equal(jobs.get(a.row.id), null, 'ended rows go after 7 days');
  done();
});

test('a cache hit is ready at once, costs one download, needs no claim, and expires with its TTL', async () => {
  const { clock, codes, files, jobs, submit, done } = setup({ jobTtlHours: 1 });
  submit(1);
  const c = jobs.claim('home');
  await upload(jobs, c, mediaBytes('mp4', 500));
  const code = codes.create({ downloads: 3 });
  const key = cacheKey(vid(1), SPEC);
  const cached = files.lookup(key, 86_400_000);
  assert.ok(cached);
  const hit = submit(1, { codeId: code.row.id, cached });
  assert.equal(hit.row.state, 'ready');
  assert.equal(codes.get(code.row.id).used, 1);
  assert.equal(jobs.claim('home'), null);
  clock.t += 3_600_000;
  jobs.sweep();
  assert.equal(jobs.get(hit.row.id).state, 'expired');
  assert.equal(jobs.view(jobs.get(hit.row.id)).refunded, false);
  done();
});

test('waitForQueued wakes on a new job and on abort, else times out', async () => {
  const { jobs, submit, done } = setup();
  let t0 = Date.now();
  const w = jobs.waitForQueued(5000);
  setTimeout(() => submit(1), 20);
  await w;
  assert.ok(Date.now() - t0 < 2000, 'woken by the new job');
  const ac = new AbortController();
  t0 = Date.now();
  setTimeout(() => ac.abort(), 20);
  await jobs.waitForQueued(5000, ac.signal);
  assert.ok(Date.now() - t0 < 2000, 'woken by abort');
  await jobs.waitForQueued(30);
  done();
});

test('workerOnline follows yt_worker.last_seen within 90 s', () => {
  const { clock, db, jobs, done } = setup();
  assert.equal(jobs.workerOnline(), false);
  db.prepare('INSERT INTO yt_worker (id, last_seen) VALUES (1, ?)').run(clock.t);
  assert.equal(jobs.workerOnline(), true);
  clock.t += 91_000;
  assert.equal(jobs.workerOnline(), false);
  done();
});

test('queue timeout counts only while no engine works: a job waiting behind a busy or polling worker stays queued', () => {
  const { clock, db, jobs, submit, done } = setup({ queueTimeoutMin: 20, maxRuntimeMin: 240 });
  const seen = () => db.prepare('INSERT INTO yt_worker (id, last_seen) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen').run(clock.t);
  submit(1);
  const waiting = submit(2);
  const c = jobs.claim('home');
  for (let i = 0; i < 60; i++) { clock.t += MIN; jobs.heartbeat(c.id, c.lease, { phase: 'download' }); jobs.sweep(); }
  assert.equal(jobs.get(waiting.row.id).state, 'queued', 'an hour behind a running job that heartbeats');
  jobs.endJob(c.id, 'failed', 'ytdlp_error', '', { lease: c.lease });
  for (let i = 0; i < 60; i++) { clock.t += MIN; seen(); jobs.sweep(); }
  assert.equal(jobs.get(waiting.row.id).state, 'queued', 'the home worker keeps polling');
  clock.t += 19 * MIN;
  jobs.sweep();
  assert.equal(jobs.get(waiting.row.id).state, 'queued', 'not yet: 19 min without any engine');
  clock.t += MIN;
  jobs.sweep();
  assert.equal(jobs.get(waiting.row.id).error_code, 'worker_timeout', '20 min with no engine working');
  done();
});

test('queue timeout: home-worker polling does not count while the engine is vps', () => {
  const { clock, db, jobs, submit, done } = setup({ queueTimeoutMin: 20, engine: 'vps' });
  const a = submit(1);
  for (let i = 0; i < 20; i++) {
    clock.t += MIN;
    db.prepare('INSERT INTO yt_worker (id, last_seen) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen').run(clock.t);
    jobs.sweep();
  }
  assert.equal(jobs.get(a.row.id).error_code, 'worker_timeout');
  done();
});

test('a backend restart during an upload: init starts the upload over, a stale chunk or complete asks for a restart', async () => {
  const { db, files, jobs, submit, done } = setup();
  submit(1);
  const c = jobs.claim('home');
  const buf = mediaBytes('mp4', 2 * MiB + 100);
  const meta = { size: buf.length, sha256: sha256(buf), ext: 'mp4', title: 'T' };
  const init = jobs.uploadInit(c.id, c.lease, meta);
  const part = i => buf.subarray(i * init.chunkSize, (i + 1) * init.chunkSize);
  assert.equal(jobs.uploadChunk(c.id, c.lease, 0, part(0), sha256(part(0))).ok, true);
  assert.equal(files.init(), true, 'a restart empties staging/');
  assert.deepEqual(jobs.uploadChunk(c.id, c.lease, 1, part(1), sha256(part(1))), { ok: false, status: 409, code: 'restart_upload' });
  assert.deepEqual(jobs.uploadFor(c.id, c.lease), { ok: false, status: 409, code: 'restart_upload' });
  assert.deepEqual(await jobs.uploadComplete(c.id, c.lease), { ok: false, status: 409, code: 'restart_upload' });
  const again = jobs.uploadInit(c.id, c.lease, meta);
  assert.deepEqual(again.received, [], 'the resume starts over');
  assert.equal(JSON.parse(db.prepare('SELECT upload_json FROM yt_jobs WHERE id = ?').get(c.id).upload_json).received.length, 0);
  for (let i = 0; i < again.chunks; i++) assert.equal(jobs.uploadChunk(c.id, c.lease, i, part(i), sha256(part(i))).ok, true);
  assert.deepEqual(await jobs.uploadComplete(c.id, c.lease), { ok: true });
  assert.equal(jobs.get(c.id).state, 'ready');
  done();
});

test('complete: answers pending while finalize runs, then the stored outcome; init, chunk and fail are busy meanwhile', async () => {
  const { files, jobs, submit, done } = setup();
  submit(1);
  const c = jobs.claim('home');
  const buf = mediaBytes('mp4', 1000);
  jobs.uploadInit(c.id, c.lease, { size: 1000, sha256: sha256(buf), ext: 'mp4', title: 'T' });
  jobs.uploadChunk(c.id, c.lease, 0, buf, sha256(buf));
  let release;
  const gate = new Promise(r => { release = r; });
  const realFinalize = files.finalize;
  files.finalize = async (...a) => { await gate; return realFinalize(...a); };
  assert.deepEqual(await jobs.uploadComplete(c.id, c.lease, { waitMs: 20 }), { ok: true, pending: true });
  assert.equal(jobs.isFinishing(c.id), true);
  assert.deepEqual(jobs.uploadInit(c.id, c.lease, { size: 1000, sha256: sha256(buf), ext: 'mp4' }), { ok: false, status: 409, code: 'busy' });
  assert.deepEqual(jobs.uploadChunk(c.id, c.lease, 0, buf, sha256(buf)), { ok: false, status: 409, code: 'busy' });
  assert.deepEqual(jobs.uploadFor(c.id, c.lease), { ok: false, status: 409, code: 'busy' });
  assert.deepEqual(jobs.fail(c.id, c.lease, 'ytdlp_error', 'x'), { ok: false, status: 409, code: 'busy' });
  assert.deepEqual(await jobs.uploadComplete(c.id, c.lease, { waitMs: 20 }), { ok: true, pending: true }, 'a second complete waits on the same finish');
  release();
  assert.deepEqual(await jobs.uploadComplete(c.id, c.lease, { waitMs: 2000 }), { ok: true });
  assert.equal(jobs.get(c.id).state, 'ready');
  assert.deepEqual(await jobs.uploadComplete(c.id, c.lease), { ok: true }, 'a repeat after ready gets the stored outcome, not lease_lost');
  assert.deepEqual(await jobs.uploadComplete(c.id, 'f'.repeat(32)), { ok: false, status: 409, code: 'lease_lost' }, 'another lease learns nothing');
  done();
});

test('vps ingest: finishing for the whole stream (no requeue), size checked first, ENOSPC is disk_full', async () => {
  const { Readable, PassThrough } = require('stream');
  const { clock, files, jobs, submit, done } = setup({ maxRuntimeMin: 10 });
  submit(1);
  const c = jobs.claim('vps');
  const body = new PassThrough();
  const p = jobs.ingestStream(c.id, c.lease, { ext: 'mp4', title: 'T', size: 1000 }, body);
  await new Promise(r => setImmediate(r));
  assert.equal(jobs.isFinishing(c.id), true);
  clock.t += 5 * MIN;
  jobs.sweep();
  assert.equal(jobs.get(c.id).state, 'uploading', 'no heartbeat for 5 min, but the ingest is running: not requeued');
  body.end(mediaBytes('mp4', 1000));
  assert.deepEqual(await p, { ok: true });
  assert.equal(jobs.get(c.id).state, 'ready');

  submit(2);
  const d = jobs.claim('vps');
  assert.deepEqual(await jobs.ingestStream(d.id, d.lease, { ext: 'mp4', title: 'T', size: 5 * 1024 ** 3 }, Readable.from([])), { ok: false, status: 422, code: 'too_large' });
  submit(3);
  const e = jobs.claim('vps');
  files.hasSpace = () => false;
  assert.deepEqual(await jobs.ingestStream(e.id, e.lease, { ext: 'mp4', title: 'T', size: 1000 }, Readable.from([])), { ok: false, status: 507, code: 'disk_full' });
  assert.equal(jobs.get(e.id).error_code, 'disk_full');
  submit(4);
  const f = jobs.claim('vps');
  files.hasSpace = () => true;
  files.writeStream = async () => { const x = new Error('no space'); x.code = 'ENOSPC'; throw x; };
  assert.deepEqual(await jobs.ingestStream(f.id, f.lease, { ext: 'mp4', title: 'T', size: 1000 }, Readable.from([])), { ok: false, status: 422, code: 'disk_full' });
  done();
});

test('a stuck finish is still bounded: twice maxRuntimeMin ends it', async () => {
  const { PassThrough } = require('stream');
  const { clock, jobs, submit, done } = setup({ maxRuntimeMin: 10 });
  submit(1);
  const c = jobs.claim('vps');
  const body = new PassThrough();
  const p = jobs.ingestStream(c.id, c.lease, { ext: 'mp4', title: 'T' }, body);
  await new Promise(r => setImmediate(r));
  clock.t += 19 * MIN; jobs.sweep();
  assert.equal(jobs.get(c.id).state, 'uploading');
  clock.t += 2 * MIN; jobs.sweep();
  assert.equal(jobs.get(c.id).error_code, 'timeout');
  body.destroy();
  await p;
  done();
});

test('titles lose bidi, zero-width and C1 characters before they reach a filename', async () => {
  const { jobs, submit, done } = setup();
  submit(1);
  const c = jobs.claim('home');
  const buf = mediaBytes('mp4', 1000);
  jobs.uploadInit(c.id, c.lease, { size: 1000, sha256: sha256(buf), ext: 'mp4', title: 'Clip\u202Eevil\u200B\u0085\u2067x\uFEFF' });
  jobs.uploadChunk(c.id, c.lease, 0, buf, sha256(buf));
  assert.deepEqual(await jobs.uploadComplete(c.id, c.lease), { ok: true });
  const name = jobs.view(jobs.get(c.id)).filename;
  assert.ok(!/[\u0080-\u009f\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/.test(name), JSON.stringify(name));
  assert.match(name, /^Clip evil x\.mp4$/);
  done();
});
