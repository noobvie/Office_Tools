'use strict';

// lib/yt-options.js — request validation, spec normalisation, cache keys, and the URL allowlist
// that must behave exactly like yt-server/url-guard.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const o = require('../lib/yt-options');
const guard = require(path.join(__dirname, '..', '..', 'yt-server', 'url-guard.js'));

const CORPUS = [
  'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'http://youtube.com/watch?v=dQw4w9WgXcQ&t=5',
  'https://m.youtube.com/watch/?v=dQw4w9WgXcQ', 'https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1',
  'https://youtu.be/dQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ/', 'https://www.youtube.com/shorts/dQw4w9WgXcQ',
  'https://www.youtube.com/live/dQw4w9WgXcQ', 'https://www.youtube.com/embed/dQw4w9WgXcQ', 'https://www.youtube.com/v/dQw4w9WgXcQ',
  'https://YOUTUBE.COM./watch?v=dQw4w9WgXcQ', 'https://evilyoutube.com/watch?v=dQw4w9WgXcQ', 'https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ',
  'https://user:pw@youtube.com/watch?v=dQw4w9WgXcQ', 'https://youtube.com:8443/watch?v=dQw4w9WgXcQ', 'ftp://youtube.com/watch?v=dQw4w9WgXcQ',
  'javascript:alert(1)', '', '   ', 'not a url', 'https://youtube.com\\@evil.example/', 'https://www.youtube.com/playlist?list=PL1',
  'https://www.youtube.com/@channel', 'https://www.youtube.com/results?search_query=x', 'https://www.youtube.com/watch?v=short',
  'https://www.youtube.com/watch?v=dQw4w9WgXcQx', 'https://www.youtube.com/watch', 'https://gaming.youtube.com/watch?v=dQw4w9WgXcQ',
  'https://youtu.be/', 'https://youtu.be/a/b', 'https://www.youtube.com/shorts/', 'https://studio.youtube.com/video/dQw4w9WgXcQ',
  'https://www.youtube.com/watch?v=dQw4w9WgX%63Q', 'https://127.0.0.1/watch?v=dQw4w9WgXcQ', 'https://[::1]/watch?v=dQw4w9WgXcQ',
];

test('the URL allowlist behaves exactly like yt-server/url-guard.js', () => {
  for (const u of [...CORPUS, null, undefined, 42]) {
    const mine = o.checkVideoUrl(u);
    const theirs = guard.checkVideoUrl(u);
    assert.deepEqual(mine.error ? { error: mine.error } : { href: mine.href }, theirs, `differs on ${JSON.stringify(u)}`);
  }
  assert.deepEqual(o.ALLOWED_HOSTS, guard.ALLOWED_HOSTS);
  assert.equal(String(o.VIDEO_ID_RE), String(guard.VIDEO_ID_RE));
});

test('validateRequest: missing and bad URLs, options with defaults', () => {
  assert.deepEqual(o.validateRequest({}), { error: 'missing_url' });
  assert.deepEqual(o.validateRequest({ url: '  ' }), { error: 'missing_url' });
  assert.deepEqual(o.validateRequest({ url: 5 }), { error: 'invalid_url' });
  assert.deepEqual(o.validateRequest({ url: 'https://x.example/watch?v=dQw4w9WgXcQ' }), { error: 'unsupported_host' });
  assert.deepEqual(o.validateRequest({ url: 'https://youtu.be/dQw4w9WgXcQ', videoQuality: '999' }), { error: 'invalid_option', field: 'videoQuality' });
  const r = o.validateRequest({ url: 'https://youtu.be/dQw4w9WgXcQ', videoQuality: 720 });
  assert.equal(r.videoId, 'dQw4w9WgXcQ');
  assert.equal(r.href, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.deepEqual(r.options, { downloadMode: 'auto', videoQuality: '720', audioFormat: 'mp3', audioBitrate: '128' });
});

test('normalizeSpec applies the height cap and folds equivalent options', () => {
  const opts = p => ({ downloadMode: 'auto', videoQuality: '1080', audioFormat: 'mp3', audioBitrate: '128', ...p });
  assert.deepEqual(o.normalizeSpec(opts({ videoQuality: 'max' }), 1080), { mode: 'video', height: 1080 });
  assert.deepEqual(o.normalizeSpec(opts({ videoQuality: '2160' }), 1080), { mode: 'video', height: 1080 });
  assert.deepEqual(o.normalizeSpec(opts({ videoQuality: '480', downloadMode: 'mute' }), 1080), { mode: 'video', height: 480 });
  assert.deepEqual(o.normalizeSpec(opts({ downloadMode: 'audio', audioBitrate: '320' }), 1080), { mode: 'audio', format: 'mp3', bitrate: 320 });
  assert.deepEqual(o.normalizeSpec(opts({ downloadMode: 'audio', audioFormat: 'best' }), 1080), { mode: 'audio', format: 'm4a' });
  assert.equal(o.specExt({ mode: 'video', height: 720 }), 'mp4');
  assert.equal(o.specExt({ mode: 'audio', format: 'mp3', bitrate: 128 }), 'mp3');
  assert.equal(o.specExt({ mode: 'audio', format: 'm4a' }), 'm4a');
});

test('cacheKey is stable, key-order independent and differs per id and spec', () => {
  const a = o.cacheKey('dQw4w9WgXcQ', { mode: 'audio', format: 'mp3', bitrate: 128 });
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, o.cacheKey('dQw4w9WgXcQ', { bitrate: 128, format: 'mp3', mode: 'audio' }));
  assert.notEqual(a, o.cacheKey('dQw4w9WgXcR', { mode: 'audio', format: 'mp3', bitrate: 128 }));
  assert.notEqual(a, o.cacheKey('dQw4w9WgXcQ', { mode: 'audio', format: 'mp3', bitrate: 320 }));
  // "max" under a 1080 cap and "1080" are the same file.
  const opts = { downloadMode: 'auto', audioFormat: 'mp3', audioBitrate: '128' };
  assert.equal(o.cacheKey('dQw4w9WgXcQ', o.normalizeSpec({ ...opts, videoQuality: 'max' }, 1080)),
    o.cacheKey('dQw4w9WgXcQ', o.normalizeSpec({ ...opts, videoQuality: '1080' }, 1080)));
});
