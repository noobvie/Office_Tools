'use strict';

// lib/yt-files.js — staging, positional chunk writes, verified atomic finalize, symlink refusal,
// LRU / max-age eviction that spares pinned and in-use files, the disk guard.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const { makeYtFiles, magicOk, contentDisposition } = require('../lib/yt-files');
const { makeDb, tmpDir, mediaBytes, sha256, quiet, T0 } = require('./helpers/yt-harness');

const DAY = 86_400_000;
const JOB = 'a'.repeat(32);
const key = n => String(n).repeat(64).slice(0, 64);

function setup(opts = {}) {
  const clock = { t: T0 };
  const db = makeDb();
  const dir = tmpDir();
  const files = makeYtFiles({ dataDir: path.join(dir, 'c'), db, now: () => clock.t, log: quiet, freeBytes: () => 1e15, ...opts });
  assert.equal(files.init(), true);
  const done = () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { clock, db, dir, files, done };
}

async function store(files, k, buf, extra = {}) {
  const job = extra.job || k.slice(0, 32);
  files.openStaging(job, buf.length, true);
  files.writeChunk(job, 0, buf);
  return files.finalize(job, { size: buf.length, sha256: sha256(buf), ext: 'mp4', key: k, videoId: 'dQw4w9WgXcQ', spec: { mode: 'video', height: 720 }, title: 't', ...extra });
}

test('magic bytes and Content-Disposition', () => {
  assert.equal(magicOk('mp4', mediaBytes('mp4', 16)), true);
  assert.equal(magicOk('m4a', mediaBytes('m4a', 16)), true);
  assert.equal(magicOk('mp3', mediaBytes('mp3', 16)), true);
  assert.equal(magicOk('mp3', Buffer.from([0xff, 0xfb, 0, 0, 0, 0, 0, 0])), true);
  assert.equal(magicOk('mp4', Buffer.from('<html><body>')), false);
  assert.equal(magicOk('mp4', Buffer.alloc(3)), false);
  const cd = contentDisposition('Ünïcode "quote" / slash\r\n', 'mp4');
  assert.match(cd, /^attachment; filename="_n_code quote slash\.mp4"; filename\*=UTF-8''/);
  assert.ok(!/[\r\n]/.test(cd));
});

test('init empties staging and drops cache rows whose file is gone', () => {
  const { db, files, done } = setup();
  fs.writeFileSync(path.join(files.dirs.stagingDir, `${JOB}.part`), 'x');
  db.prepare(`INSERT INTO yt_cache (key, video_id, spec_json, ext, size, created, last_used) VALUES (?, 'v', '{}', 'mp4', 1, 1, 1)`).run(key(1));
  fs.writeFileSync(path.join(files.dirs.filesDir, `${key(2)}.mp4`), 'orphan');
  assert.equal(files.init(), true);
  assert.deepEqual(fs.readdirSync(files.dirs.stagingDir), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM yt_cache').get().n, 0);
  assert.deepEqual(fs.readdirSync(files.dirs.filesDir), []);
  done();
});

test('chunks are written by position, in any order, and finalize renames into files/', async () => {
  const { db, files, done } = setup();
  const buf = mediaBytes('mp4', 2500);
  files.openStaging(JOB, buf.length, true);
  files.writeChunk(JOB, 2000, buf.subarray(2000));
  files.writeChunk(JOB, 0, buf.subarray(0, 1000));
  files.writeChunk(JOB, 1000, buf.subarray(1000, 2000));
  files.writeChunk(JOB, 1000, buf.subarray(1000, 2000));   // a retried chunk
  const r = await files.finalize(JOB, { size: 2500, sha256: sha256(buf), ext: 'mp4', key: key(3), videoId: 'v', spec: {}, title: 'T', pinUntil: T0 + DAY });
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(fs.readdirSync(files.dirs.stagingDir), []);
  assert.deepEqual(fs.readFileSync(path.join(files.dirs.filesDir, `${key(3)}.mp4`)), buf);
  assert.equal(db.prepare('SELECT pinned_until FROM yt_cache').get().pinned_until, T0 + DAY);
  assert.equal(files.lookup(key(3), DAY).size, 2500);
  assert.deepEqual(files.usage(), { bytes: 2500, files: 1 });
  done();
});

test('finalize refuses a wrong size, a wrong hash and a wrong type, and leaves files/ untouched', async () => {
  const { files, done } = setup();
  const buf = mediaBytes('mp4', 100);
  const stage = () => { files.openStaging(JOB, 100, true); files.writeChunk(JOB, 0, buf); };
  const meta = { size: 100, sha256: sha256(buf), ext: 'mp4', key: key(4), videoId: 'v', spec: {}, title: '' };
  stage();
  assert.deepEqual(await files.finalize(JOB, { ...meta, size: 101 }), { ok: false, code: 'size_mismatch' });
  assert.deepEqual(fs.readdirSync(files.dirs.stagingDir), [], 'a refused file is removed, .part and .verify alike');
  stage();
  assert.deepEqual(await files.finalize(JOB, { ...meta, sha256: sha256(Buffer.from('x')) }), { ok: false, code: 'hash_mismatch' });
  stage();
  assert.deepEqual(await files.finalize(JOB, { ...meta, ext: 'mp3' }), { ok: false, code: 'bad_type' });
  assert.deepEqual(await files.finalize('b'.repeat(32), meta), { ok: false, code: 'incomplete' });
  assert.deepEqual(fs.readdirSync(files.dirs.filesDir), []);
  assert.throws(() => files.openStaging('../evil', 1, true), /bad job id/);
  done();
});

test('hasStaging follows the .part file; finalize checks a renamed copy that a late chunk write cannot reach', async () => {
  const { files, done } = setup();
  const buf = mediaBytes('mp4', 100);
  assert.equal(files.hasStaging(JOB, 100), false);
  files.openStaging(JOB, 100, true);
  assert.equal(files.hasStaging(JOB, 100), true);
  assert.equal(files.hasStaging(JOB, 99), false, 'size must match');
  files.writeChunk(JOB, 0, buf);
  const meta = { size: 100, sha256: sha256(buf), ext: 'mp4', key: key(5), videoId: 'v', spec: {}, title: '' };
  const p = files.finalize(JOB, meta);
  // finalize renamed .part away synchronously, before its first await: a chunk write now fails.
  assert.equal(files.hasStaging(JOB, 100), false);
  assert.throws(() => files.writeChunk(JOB, 0, Buffer.alloc(100)), /staging file missing/);
  assert.deepEqual(await p, { ok: true });
  assert.deepEqual(fs.readFileSync(path.join(files.dirs.filesDir, `${key(5)}.mp4`)), buf, 'the checked bytes are the cached bytes');
  done();
});

test('Content-Disposition drops bidi, zero-width and C1 characters from the title', () => {
  const h = contentDisposition('evil\u202Etxt\u200B.\u0085name\u2066x\uFEFF', 'mp4');
  assert.ok(!/%E2%80%AE|%E2%80%8B|%C2%85|%E2%81%A6|%EF%BB%BF/.test(h), h);
  assert.match(h, /filename="eviltxt.namex.mp4"/);
});

test('a symlinked cache directory makes the cache unusable', t => {
  const dir = tmpDir();
  const db = makeDb();
  const real = path.join(dir, 'real');
  fs.mkdirSync(path.join(real, 'files'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'c'));
  try { fs.symlinkSync(path.join(real, 'files'), path.join(dir, 'c', 'files'), 'junction'); } catch (e) {
    db.close(); fs.rmSync(dir, { recursive: true, force: true });
    return t.skip(`cannot create a link here: ${e.code}`);
  }
  const files = makeYtFiles({ dataDir: path.join(dir, 'c'), db, log: quiet, freeBytes: () => 1e15 });
  assert.equal(files.init(), false);
  assert.throws(() => files.openStaging(JOB, 1, true), /unusable/);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a staging file replaced by a link is refused', async t => {
  const { files, dir, done } = setup();
  files.openStaging(JOB, 10, true);
  const p = path.join(files.dirs.stagingDir, `${JOB}.part`);
  fs.unlinkSync(p);
  fs.writeFileSync(path.join(dir, 'target'), 'x');
  try { fs.symlinkSync(path.join(dir, 'target'), p); } catch (e) { done(); return t.skip(`cannot create a symlink here: ${e.code}`); }
  assert.throws(() => files.writeChunk(JOB, 0, Buffer.from('y')), /missing/);
  assert.equal(fs.readFileSync(path.join(dir, 'target'), 'utf8'), 'x');
  done();
});

test('eviction: max age first, then least recently used over the size cap; pinned and in-use files stay', async () => {
  const { clock, db, files, done } = setup();
  for (let i = 1; i <= 4; i++) { assert.deepEqual(await store(files, key(i), mediaBytes('mp4', 1000)), { ok: true }); clock.t += 1000; }
  files.touch(key(1));                      // 1 is now the most recently used
  files.pin(key(2), clock.t + DAY);         // 2 is pinned by a ready job
  files.serving.set(key(3), 1);             // 3 is being streamed right now
  const r = files.evict({ maxBytes: 2000, maxAgeMs: 10 * DAY });
  // Unpinned and not in use: 4 (least recently used), then 1, until the cap is met.
  assert.deepEqual(r, { removed: 2, bytes: 2000 });
  const left = db.prepare('SELECT key FROM yt_cache ORDER BY key').all().map(x => x.key);
  assert.deepEqual(left, [key(2), key(3)], 'pinned and in-use survive');
  assert.equal(files.usage().bytes, 2000);
  // Max age: everything older than 1 day goes, except what is pinned or in use.
  clock.t += 2 * DAY;
  files.serving.delete(key(3));
  files.evict({ maxBytes: 1e12, maxAgeMs: DAY });
  assert.deepEqual(db.prepare('SELECT key FROM yt_cache').all().map(x => x.key), []);
  assert.deepEqual(fs.readdirSync(files.dirs.filesDir), []);
  done();
});

test('purge removes every unpinned file; lookup ignores too-old rows', async () => {
  const { clock, files, done } = setup();
  await store(files, key(5), mediaBytes('mp4', 10));
  await store(files, key(6), mediaBytes('mp4', 10));
  files.pin(key(6), T0 + DAY);
  clock.t += 5 * DAY;
  assert.equal(files.lookup(key(5), DAY), null);
  files.pin(key(6), clock.t + DAY);
  assert.ok(files.lookup(key(6), DAY), 'a pinned row is served even when old');
  assert.equal(files.purge().removed, 1);
  assert.equal(files.usage().files, 1);
  done();
});

test('the disk guard evicts unpinned files to make room, and refuses when it cannot', async () => {
  let free = 5000;
  const { files, done } = setup({ freeBytes: () => free, reserveBytes: 1000 });
  await store(files, key(7), mediaBytes('mp4', 3000));
  assert.equal(files.hasSpace(3000, { maxAgeMs: DAY }), true);
  free = 2000;
  // Not enough: evicting key(7) (3000 bytes) would help on a real disk; here free stays fixed.
  assert.equal(files.hasSpace(3000, { maxAgeMs: DAY }), false);
  assert.equal(files.usage().files, 0, 'unpinned files were evicted trying to make room');
  done();
});

test('writeStream hashes while writing and stops at the size cap', async () => {
  const { files, done } = setup();
  const buf = mediaBytes('mp4', 3000);
  const r = await files.writeStream(JOB, Readable.from([buf.subarray(0, 1000), buf.subarray(1000)]), 5000);
  assert.deepEqual(r, { size: 3000, sha256: sha256(buf) });
  await assert.rejects(files.writeStream(JOB, Readable.from([buf, buf]), 5000), e => e.code === 'too_large');
  assert.deepEqual(fs.readdirSync(files.dirs.stagingDir), []);
  done();
});
