'use strict';

// What a YouTube download request may ask for, and the normalised job spec it becomes.
//
//   checkVideoUrl(raw)               → { href, videoId } | { error: 'invalid_url' | 'unsupported_host' | 'unsupported_url' }
//   validateOptions(body)            → { options } | { error: 'invalid_option', field }
//   validateRequest(body)            → { videoId, href, options } | { error, field? }
//   normalizeSpec(options, maxHeight)→ { mode: 'video', height } | { mode: 'audio', format: 'mp3', bitrate }
//                                      | { mode: 'audio', format: 'm4a' }
//   specExt(spec)                    → 'mp4' | 'mp3' | 'm4a'
//   cacheKey(videoId, spec)          → 64 hex: sha256('v1|' + id + '|' + canonical JSON of spec)
//
// checkVideoUrl is a copy of yt-server/url-guard.js: backend/ and yt-server/ deploy to separate
// directories, so neither can require the other. test/yt-options.test.js runs both copies over
// the same URL corpus and fails on any difference. The rules (why each one is load-bearing) are
// documented there: exact host match or a real subdomain, a single video only, and yt-dlp only
// ever gets the URL rebuilt from the checked id.
//
// The quality cap is applied BEFORE the cache key is computed, so "max" and "1080" under a
// 1080 cap share one cached file. downloadMode "mute" is a video download, as it always was;
// audioFormat "best" is the m4a download (bestaudio, m4a preferred).

const crypto = require('crypto');

const ALLOWED_HOSTS = ['youtube.com', 'youtu.be'];
const VIDEO_HOSTS   = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);
const VIDEO_ID_RE   = /^[A-Za-z0-9_-]{11}$/;
const ID_PATH_RE    = /^\/(?:shorts|live|embed|v)\/([^/]*)\/?$/;

function videoIdFrom(host, u) {
  if (host === 'youtu.be') {
    const m = /^\/([^/]*)\/?$/.exec(u.pathname);
    return m ? m[1] : undefined;
  }
  if (!VIDEO_HOSTS.has(host)) return undefined;
  if (u.pathname === '/watch' || u.pathname === '/watch/') return u.searchParams.get('v') || '';
  const m = ID_PATH_RE.exec(u.pathname);
  return m ? m[1] : undefined;
}

function checkVideoUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return { error: 'invalid_url' };
  let u;
  try { u = new URL(raw.trim()); } catch { return { error: 'invalid_url' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: 'invalid_url' };
  if (u.username || u.password || u.port) return { error: 'unsupported_host' };
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!ALLOWED_HOSTS.some(h => host === h || host.endsWith('.' + h))) return { error: 'unsupported_host' };
  const id = videoIdFrom(host, u);
  if (id === undefined) return { error: 'unsupported_url' };
  if (!VIDEO_ID_RE.test(id)) return { error: 'invalid_url' };
  return { href: `https://www.youtube.com/watch?v=${id}`, videoId: id };
}

const REQUEST_OPTIONS = Object.freeze({
  downloadMode: { def: 'auto', allowed: ['auto', 'audio', 'mute'] },
  videoQuality: { def: '1080', allowed: ['max', '4320', '2160', '1440', '1080', '720', '480', '360', '240', '144'] },
  audioFormat:  { def: 'mp3',  allowed: ['mp3', 'm4a', 'best'] },
  audioBitrate: { def: '128',  allowed: ['320', '256', '128', '96', '64'] },
});

function validateOptions(body) {
  const src = body && typeof body === 'object' ? body : {};
  const options = {};
  for (const [field, { def, allowed }] of Object.entries(REQUEST_OPTIONS)) {
    let v = src[field];
    if (v === undefined || v === null) v = def;
    else if (Number.isInteger(v)) v = String(v);
    if (typeof v !== 'string' || !allowed.includes(v)) return { error: 'invalid_option', field };
    options[field] = v;
  }
  return { options };
}

function validateRequest(body) {
  const raw = body && typeof body === 'object' ? body.url : undefined;
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) return { error: 'missing_url' };
  if (typeof raw !== 'string' || raw.length > 2048) return { error: 'invalid_url' };
  const u = checkVideoUrl(raw);
  if (u.error) return { error: u.error };
  const o = validateOptions(body);
  if (o.error) return o;
  return { videoId: u.videoId, href: u.href, options: o.options };
}

function normalizeSpec(options, maxHeight) {
  if (options.downloadMode === 'audio') {
    if (options.audioFormat === 'mp3') return { mode: 'audio', format: 'mp3', bitrate: parseInt(options.audioBitrate, 10) };
    return { mode: 'audio', format: 'm4a' };
  }
  const want = options.videoQuality === 'max' ? maxHeight : parseInt(options.videoQuality, 10);
  return { mode: 'video', height: Math.min(want, maxHeight) };
}

function specExt(spec) {
  if (spec.mode === 'video') return 'mp4';
  return spec.format === 'mp3' ? 'mp3' : 'm4a';
}

function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

function cacheKey(videoId, spec) {
  return crypto.createHash('sha256').update(`v1|${videoId}|${canonicalJson(spec)}`).digest('hex');
}

/** The canonical URL for a stored video id (jobs keep the id, never the visitor's URL). */
const watchUrl = videoId => `https://www.youtube.com/watch?v=${videoId}`;

module.exports = {
  ALLOWED_HOSTS, VIDEO_ID_RE, REQUEST_OPTIONS,
  checkVideoUrl, validateOptions, validateRequest, normalizeSpec, specExt, canonicalJson, cacheKey, watchUrl,
};
