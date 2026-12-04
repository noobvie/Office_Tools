'use strict';

// yt-dlp argv builders and output parsers, with no express and no I/O. Two programs load
// this file: yt-server (the VPS engine) and the Windows home worker, whose installer copies
// it next to url-guard.js. Everything that decides what reaches yt-dlp's command line lives
// here, so the two engines cannot drift apart.
//
// Rules every builder keeps (each one is a hole when broken):
// - `--ignore-config` comes first: a planted yt-dlp.conf could otherwise add --exec.
// - The URL handed to yt-dlp is rebuilt by url-guard from the checked video id, never the
//   caller's string, and it follows `--` so it can never be read as an option.
// - A proxy reaches yt-dlp only through a config file named by --config-locations, never
//   in argv, where every local user can read it in the process list.

const { checkVideoUrl } = require('./url-guard');

/* ── Download spec ──────────────────────────────────────────────────────────────
   What one job produces. The backend turns the page's request options into one of:
     { mode: 'video', height }                       mp4; height 0 = no cap
     { mode: 'audio', format: 'mp3', bitrate }       mp3 at bitrate kbit/s
     { mode: 'audio', format: 'm4a' }                m4a, no re-encode when the source is m4a */
const SPEC_SCHEMA = {
  video: { height: { min: 144, max: 4320, zeroMeansUncapped: true } },
  audio: {
    mp3: { bitrate: [64, 96, 128, 256, 320] },
    m4a: {},
  },
};

// An integer, or a string of digits, as a number; anything else as NaN.
function intOf(v) {
  if (Number.isInteger(v)) return v;
  if (typeof v === 'string' && /^\d{1,6}$/.test(v)) return parseInt(v, 10);
  return NaN;
}

/* → { spec } normalised (only the known fields, numbers as numbers), or
     { error: 'invalid_spec', field }. */
function validateSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return { error: 'invalid_spec', field: 'spec' };
  if (spec.mode === 'video') {
    const h = intOf(spec.height === undefined || spec.height === null ? 0 : spec.height);
    const { min, max } = SPEC_SCHEMA.video.height;
    if (!(h === 0 || (h >= min && h <= max))) return { error: 'invalid_spec', field: 'height' };
    return { spec: { mode: 'video', height: h } };
  }
  if (spec.mode === 'audio') {
    if (spec.format === 'mp3') {
      const b = intOf(spec.bitrate);
      if (!SPEC_SCHEMA.audio.mp3.bitrate.includes(b)) return { error: 'invalid_spec', field: 'bitrate' };
      return { spec: { mode: 'audio', format: 'mp3', bitrate: b } };
    }
    if (spec.format === 'm4a') return { spec: { mode: 'audio', format: 'm4a' } };
    return { error: 'invalid_spec', field: 'format' };
  }
  return { error: 'invalid_spec', field: 'mode' };
}

/* File extension a (validated) spec produces. */
function specExt(spec) {
  return spec.mode === 'video' ? 'mp4' : spec.format;
}

/* ── Limits ─────────────────────────────────────────────────────────────────── */

/* A size for yt-dlp --max-filesize from an operator string ('4G', '500M', '0'/'none' = off),
   or '' for no limit. yt-dlp's own syntax: digits, optional fraction, optional k/M/G/T. */
function parseFilesizeLimit(raw, def = '4G') {
  if (raw === undefined || raw === null || String(raw).trim() === '') return def;
  const s = String(raw).trim();
  if (s === '0' || s.toLowerCase() === 'none') return '';
  if (/^\d+(?:\.\d+)?[kKmMgGtT]?$/.test(s)) return s;
  console.warn(`[config] MAX_FILESIZE="${raw}" is not a size like 4G or 500M - using ${def}`);
  return def;
}

/* A job's maxFilesize as the --max-filesize value: a byte count (number; 0 = off) or a
   size string; anything else → the default. */
function normalizeFilesize(v, def = '4G') {
  if (Number.isInteger(v) && v >= 0) return v === 0 ? '' : String(v);
  if (typeof v === 'string') return parseFilesizeLimit(v, def);
  return def;
}

/* --js-runtimes argv for a YTDLP_JS_RUNTIMES setting.
   yt-dlp solves YouTube's JavaScript challenges in an external runtime and enables only
   Deno by itself. On a host without Deno it would otherwise extract with formats missing
   and say so only in a warning, which every call here silences (--no-warnings). Naming a
   second runtime costs nothing when Deno is there: yt-dlp prefers Deno, and skips a
   runtime whose binary it cannot find.
     unset/empty → node:<nodePath>, the Node binary running the caller
     "none"      → no flag (a yt-dlp older than 2025.11.12 rejects it)
     other       → passed through as RUNTIME[:PATH] */
function jsRuntimeArgs(raw, nodePath) {
  const s = String(raw ?? '').trim();
  if (s.toLowerCase() === 'none') return [];
  return ['--js-runtimes', s || `node:${nodePath}`];
}

/* The argv frame of every yt-dlp call that reaches YouTube: --ignore-config first, the JS
   runtime next (here, so no call can be added without it), `--` right before the URL. */
function ytdlpArgs(options, url, runtimeArgs = []) {
  return ['--ignore-config', ...runtimeArgs, ...options, '--', url];
}

// Player-client override (an emergency knob; empty = yt-dlp's defaults, which is what the
// PO-token plugin expects). Only a plain client list is passed on.
function clientArgs(playerClient) {
  const pc = String(playerClient ?? '').trim();
  if (!pc || !/^[A-Za-z0-9_,-]{1,100}$/.test(pc)) return [];
  return ['--extractor-args', `youtube:player_client=${pc}`];
}

function configArgs(configFile) {
  return configFile ? ['--config-locations', String(configFile)] : [];
}

// The canonical watch URL for `url`, or a thrown Error with code = the url-guard reason.
function canonicalUrl(url) {
  const checked = checkVideoUrl(url);
  if (checked.error) {
    const e = new Error(`refused URL (${checked.error})`);
    e.code = checked.error;
    throw e;
  }
  return checked.href;
}

/* argv for the metadata lookup (`-j`): title, duration, live state.
   opts: { runtimeArgs, configFile, playerClient } */
function buildInfoArgs(url, opts = {}) {
  const href = canonicalUrl(url);
  return ytdlpArgs([
    '--no-playlist', '-j', '--no-warnings',
    ...clientArgs(opts.playerClient), ...configArgs(opts.configFile),
  ], href, opts.runtimeArgs || []);
}

/* argv for the download itself, writing exactly `outPath`.
   spec:   a validated spec (validateSpec)
   limits: { maxFilesize }  (byte count or size string; absent → 4G)
   opts:   { url, ffmpeg, runtimeArgs, configFile, playerClient }
   Video: best video ≤ height + best audio, merged to mp4 (ffmpeg); without ffmpeg yt-dlp
   falls back to one pre-merged stream. mp3: best audio converted by ffmpeg. m4a: the m4a
   audio stream as it is. --newline puts each progress update on its own line for
   parseProgress. */
function buildDownloadArgs(spec, outPath, limits = {}, opts = {}) {
  const v = validateSpec(spec);
  if (v.error) {
    const e = new Error(`invalid spec (${v.field})`);
    e.code = 'invalid_spec';
    throw e;
  }
  const s = v.spec;
  if (typeof outPath !== 'string' || !outPath) throw new Error('outPath is required');
  const href = canonicalUrl(opts.url);
  const ffmpeg = opts.ffmpeg || 'ffmpeg';
  const size = normalizeFilesize(limits.maxFilesize);
  const common = [
    '--no-playlist', '--no-warnings', '--newline',
    ...clientArgs(opts.playerClient), ...configArgs(opts.configFile),
    ...(size ? ['--max-filesize', size] : []),
  ];
  let fmt;
  if (s.mode === 'video') {
    const q = s.height ? `[height<=${s.height}]` : '';
    fmt = [
      '-f', `bestvideo${q}[ext=mp4]+bestaudio[ext=m4a]/bestvideo${q}+bestaudio/best${q}/best`,
      '--merge-output-format', 'mp4',
      '--ffmpeg-location', ffmpeg,
    ];
  } else if (s.format === 'mp3') {
    fmt = ['-x', '--audio-format', 'mp3', '--audio-quality', `${s.bitrate}K`, '--ffmpeg-location', ffmpeg];
  } else {
    fmt = ['-f', 'bestaudio[ext=m4a]/bestaudio/best'];
  }
  return ytdlpArgs([...common, ...fmt, '-o', outPath], href, opts.runtimeArgs || []);
}

/* ── Proxy ────────────────────────────────────────────────────────────────────
   → { url } or { error: 'invalid_proxy' }. The URL is written into a yt-dlp config file,
   which yt-dlp splits like a shell line: whitespace, quotes, backslashes and '#' would let
   a value add options of its own, so they are refused rather than escaped. Only a scheme,
   optional credentials, a host and a port. */
const PROXY_SCHEMES = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);
function checkProxyUrl(raw) {
  if (typeof raw !== 'string') return { error: 'invalid_proxy' };
  const s = raw.trim();
  if (!s || s.length > 512 || !/^[\x21-\x7e]+$/.test(s) || /["'\\#`]/.test(s)) return { error: 'invalid_proxy' };
  let u;
  try { u = new URL(s); } catch { return { error: 'invalid_proxy' }; }
  if (!PROXY_SCHEMES.has(u.protocol) || !u.hostname) return { error: 'invalid_proxy' };
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash) return { error: 'invalid_proxy' };
  return { url: s };
}

/* The strings of a proxy URL that must never be shown: the URL itself and its credentials,
   raw and percent-decoded. Credential parts shorter than 4 characters are left out — they
   would blank out ordinary words — and give no protection worth having anyway. */
function proxySecretParts(raw) {
  if (typeof raw !== 'string' || !raw) return [];
  const out = new Set([raw.trim()]);
  let u;
  try { u = new URL(raw.trim()); } catch { return [...out]; }
  const dec = x => { try { return decodeURIComponent(x); } catch { return x; } };
  for (const p of [u.username, u.password]) {
    for (const v of [p, dec(p)]) if (v && v.length >= 4) out.add(v);
  }
  if (u.username || u.password) out.add(`${u.username}:${u.password}`);
  return [...out].filter(Boolean);
}

/* ── Output scrubbing ─────────────────────────────────────────────────────────── */

/* Replace absolute filesystem paths with "<path>" in text shown to visitors (yt-dlp error
   lines name temp paths). URLs are left alone: the "//" after "https:" never starts a
   match, and a path must follow whitespace, a quote, a bracket, "=", "," or ":" (or the
   start of the text). */
function scrubPaths(text) {
  return String(text)
    .replace(/(^|[\s'"(\[=,:])\/[A-Za-z0-9._~@%+-][^\s'"<>)\]]*/g, '$1<path>')
    .replace(/(^|[\s'"(\[=,:])[A-Za-z]:\\[^\s'"<>)\]]*/g, '$1<path>');
}

/* Replace every occurrence of each secret with "<secret>", longest first so a secret that
   contains another is removed whole. */
function scrubSecrets(text, secrets) {
  let out = String(text);
  const list = (Array.isArray(secrets) ? secrets : [])
    .filter(s => typeof s === 'string' && s.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const s of list) out = out.split(s).join('<secret>');
  return out;
}

/* ── Output parsing ───────────────────────────────────────────────────────────── */

function formatDuration(s) {
  return s >= 3600 ? `${+(s / 3600).toFixed(1)} hours` : `${Math.round(s / 60)} minutes`;
}

/* Reason to refuse a video before downloading it, from yt-dlp's -j metadata, or null.
   A missing duration is not refused: the size and runtime limits still apply. */
function infoRefusal(info, maxDurationS) {
  if (!info || typeof info !== 'object') return null;
  if (info.is_live === true || info.live_status === 'is_live') {
    return 'Live streams cannot be downloaded. Try again after the stream has ended.';
  }
  if (info.live_status === 'is_upcoming') {
    return 'This video has not started yet (upcoming premiere or stream).';
  }
  if (maxDurationS > 0 && typeof info.duration === 'number' && info.duration > maxDurationS) {
    return `This video is longer than this server's limit of ${formatDuration(maxDurationS)}.`;
  }
  return null;
}

/* The job error code for a yt-dlp failure, from its error line(s):
     youtube_blocked    YouTube refused this machine (bot check, 403, 429)
     video_unavailable  private, removed, region/age/members gated, not found
     too_large          over --max-filesize
     timeout            a network read or the lookup timed out
     tool_missing       yt-dlp or ffmpeg could not be started
     ytdlp_error        anything else */
function classifyYtdlpError(text) {
  const t = String(text ?? '');
  if (/max-filesize/i.test(t)) return 'too_large';
  if (/ENOENT|not found.*(yt-dlp|ffmpeg)|(yt-dlp|ffmpeg).*not found|could not be started|ffprobe and ffmpeg not found/i.test(t)) return 'tool_missing';
  if (/not a bot|bot check|HTTP Error 403|HTTP Error 429|Too Many Requests|rate-limited|confirm you.re not|Sign in to confirm you/i.test(t)
      && !/confirm your age/i.test(t)) return 'youtube_blocked';
  if (/Video unavailable|Private video|has been removed|is not available|members[- ]only|confirm your age|age[- ]restricted|copyright|account associated with this video has been terminated|This video is unavailable|Incomplete YouTube ID|HTTP Error 404/i.test(t)) return 'video_unavailable';
  if (/timed out|timeout/i.test(t)) return 'timeout';
  return 'ytdlp_error';
}

/* One line of yt-dlp output (with --newline) → { phase, progress? } or null.
     [download]  42.3% of …      → { phase: 'download', progress: 42 }
     [Merger] / [ExtractAudio] / [VideoConvertor] / [Fixup…] / [ffmpeg]
                                  → { phase: 'convert' } */
function parseProgress(line) {
  const s = String(line ?? '').trim();
  const m = /^\[download\]\s+(\d{1,3}(?:\.\d+)?)%/.exec(s);
  if (m) return { phase: 'download', progress: Math.max(0, Math.min(100, Math.floor(parseFloat(m[1])))) };
  if (/^\[(Merger|ExtractAudio|VideoConvertor|VideoRemuxer|Fixup\w*|ffmpeg)\]/.test(s)) return { phase: 'convert' };
  return null;
}

module.exports = {
  SPEC_SCHEMA, validateSpec, specExt,
  parseFilesizeLimit, normalizeFilesize, jsRuntimeArgs, ytdlpArgs,
  buildInfoArgs, buildDownloadArgs,
  checkProxyUrl, proxySecretParts,
  scrubPaths, scrubSecrets,
  formatDuration, infoRefusal, classifyYtdlpError, parseProgress,
};
