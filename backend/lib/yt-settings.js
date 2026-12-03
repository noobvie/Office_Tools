'use strict';

// Settings of the YouTube server downloads, stored as admin_settings rows. Shared by the public
// API (reads) and the admin server (writes inside its own audited transaction).
//
//   yt_engine = { engine, codesRequired, maxHeight, … }  see DEFAULTS and RANGES below
//   yt_proxy  = { v: 1, iv, tag, ct }                     AES-256-GCM of the proxy URL (base64)
//
//   validateEngineSettings(input, base?) → { ok, value } | { ok: false, errors }
//       input may be partial; missing fields come from `base` (default DEFAULTS). Unknown keys,
//       wrong types and out-of-range numbers are refused, never clamped, so the admin sees why.
//   readEngineSettings(db)               → a full value (never throws; a bad field reads as its default)
//   writeEngineSettings(db, value)       → stores an already validated value
//   validateProxyUrl(raw)                → { ok, url } | { ok: false, error }
//   writeProxy(db, secret, url) / clearProxy(db) / proxyState(db) → 'set' | 'not_set'
//   readProxy(db, secret)                → the URL or null (internal use only: never returned by a route)
//   proxySecrets(url) / scrubSecrets(text, secrets) → remove the proxy URL and its credentials from text
//   deriveKey(secret, label)             → 32-byte HKDF-SHA256 sub-key of YT_SECRET
//
// The proxy URL usually carries a password, so it is encrypted at rest with a key derived from
// YT_SECRET, written only (proxyState says 'set' or 'not_set'), never logged, never audited.

const crypto = require('crypto');

const KEY_ENGINE = 'yt_engine';
const KEY_PROXY = 'yt_proxy';
const MIN_SECRET_BYTES = 32;

const DEFAULTS = Object.freeze({
  engine: 'home', codesRequired: true, maxHeight: 1080, maxDurationMin: 240, maxFileGB: 4,
  queueTimeoutMin: 20, maxRuntimeMin: 45, jobTtlHours: 24, cacheMaxGB: 20, cacheMaxAgeDays: 14,
  chunkMiB: 32, vpsConcurrency: 2, maxQueued: 30, maxActivePerCode: 3, maxActivePerVisitor: 3,
});

// Integer fields: [min, max]. chunkMiB stays far under Cloudflare's 100 MB request limit.
const RANGES = Object.freeze({
  maxHeight: [144, 4320], maxDurationMin: [1, 1440], maxFileGB: [1, 50], queueTimeoutMin: [1, 240],
  maxRuntimeMin: [1, 240], jobTtlHours: [1, 168], cacheMaxGB: [1, 2000], cacheMaxAgeDays: [1, 365],
  chunkMiB: [1, 64], vpsConcurrency: [1, 8], maxQueued: [1, 1000], maxActivePerCode: [1, 100],
  maxActivePerVisitor: [1, 100],
});
const ENGINES = ['home', 'vps'];

function checkField(k, v) {
  if (k === 'engine') return ENGINES.includes(v) ? null : 'engine must be "home" or "vps".';
  if (k === 'codesRequired') return typeof v === 'boolean' ? null : 'codesRequired must be true or false.';
  const r = RANGES[k];
  if (!r) return `unknown setting "${String(k).slice(0, 40)}".`;
  return Number.isInteger(v) && v >= r[0] && v <= r[1] ? null : `${k} must be a whole number from ${r[0]} to ${r[1]}.`;
}

function validateEngineSettings(input, base = DEFAULTS) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, errors: ['settings must be an object.'] };
  const errors = [];
  const value = { ...DEFAULTS, ...base };
  for (const k of Object.keys(input)) {
    const err = checkField(k, input[k]);
    if (err) errors.push(err); else value[k] = input[k];
  }
  return errors.length ? { ok: false, errors } : { ok: true, value };
}

function readRow(db, key) {
  const row = db.prepare('SELECT value_json FROM admin_settings WHERE key = ?').get(key);
  if (!row) return null;
  try { return JSON.parse(row.value_json); } catch { return null; }
}

function writeRow(db, key, value) {
  db.prepare('INSERT INTO admin_settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json')
    .run(key, JSON.stringify(value));
}

function readEngineSettings(db) {
  let stored = null;
  try { stored = readRow(db, KEY_ENGINE); } catch { stored = null; }
  const out = { ...DEFAULTS };
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const k of Object.keys(DEFAULTS)) if (k in stored && !checkField(k, stored[k])) out[k] = stored[k];
  }
  return out;
}

function writeEngineSettings(db, value) {
  const r = validateEngineSettings(value);
  if (!r.ok) throw new Error(r.errors.join(' '));
  writeRow(db, KEY_ENGINE, r.value);
  return r.value;
}

// ── Proxy ────────────────────────────────────────────────────

const PROXY_SCHEMES = ['http:', 'https:', 'socks5:', 'socks5h:'];

function validateProxyUrl(input) {
  if (typeof input !== 'string' || !input.trim()) return { ok: false, error: 'proxy_required' };
  const raw = input.trim();     // yt-server trims too
  if (raw.length > 512) return { ok: false, error: 'proxy_too_long' };
  // The same character rule as yt-server/ytdlp-core.js checkProxyUrl (test/yt-settings.test.js
  // runs one corpus through both): yt-server writes the URL into a yt-dlp config line, where
  // quotes, backslashes, backticks and '#' would change its meaning, so it refuses them ('#' is
  // refused below, as a fragment), and a value saved here that yt-server refuses would fail
  // every vps job.
  if (!/^[\x21-\x7e]+$/.test(raw) || /["'\\`]/.test(raw)) return { ok: false, error: 'proxy_invalid' };
  let u;
  try { u = new URL(raw); } catch { return { ok: false, error: 'proxy_invalid' }; }
  if (!PROXY_SCHEMES.includes(u.protocol)) return { ok: false, error: 'proxy_scheme' };
  if (!u.hostname) return { ok: false, error: 'proxy_invalid' };
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash || raw.includes('?') || raw.includes('#')) return { ok: false, error: 'proxy_path' };
  return { ok: true, url: raw.replace(/\/$/, '') };
}

function deriveKey(secret, label) {
  const ikm = Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret ?? ''), 'utf8');
  if (ikm.length < MIN_SECRET_BYTES) throw new Error(`yt: YT_SECRET must be at least ${MIN_SECRET_BYTES} bytes`);
  return Buffer.from(crypto.hkdfSync('sha256', ikm, Buffer.alloc(0), Buffer.from(label, 'utf8'), 32));
}

function encryptProxy(secret, url) {
  const key = deriveKey(secret, 'yt-proxy');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(url, 'utf8'), c.final()]);
  return { v: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}

function decryptProxy(secret, blob) {
  if (!blob || blob.v !== 1) return null;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', deriveKey(secret, 'yt-proxy'), Buffer.from(String(blob.iv), 'base64'));
    d.setAuthTag(Buffer.from(String(blob.tag), 'base64'));
    return Buffer.concat([d.update(Buffer.from(String(blob.ct), 'base64')), d.final()]).toString('utf8');
  } catch { return null; }
}

function writeProxy(db, secret, raw) {
  const r = validateProxyUrl(raw);
  if (!r.ok) return r;
  writeRow(db, KEY_PROXY, encryptProxy(secret, r.url));
  return { ok: true };
}

function clearProxy(db) {
  db.prepare('DELETE FROM admin_settings WHERE key = ?').run(KEY_PROXY);
}

function proxyState(db) {
  try { return readRow(db, KEY_PROXY) ? 'set' : 'not_set'; } catch { return 'not_set'; }
}

function readProxy(db, secret) {
  try { return decryptProxy(secret, readRow(db, KEY_PROXY)); } catch { return null; }
}

/** Every spelling of the proxy credential that could show up in an error line. */
function proxySecrets(url) {
  if (!url) return [];
  const out = new Set([url, url + '/']);
  try {
    const u = new URL(url);
    for (const s of [u.username, u.password]) {
      if (!s) continue;
      out.add(s);
      try { out.add(decodeURIComponent(s)); } catch { /* raw form is listed */ }
    }
    out.add(u.host);
  } catch { /* the URL itself is listed */ }
  return [...out].filter(s => s.length >= 3).sort((a, b) => b.length - a.length);
}

function scrubSecrets(text, secrets = []) {
  let s = String(text ?? '');
  for (const sec of secrets) if (sec) s = s.split(sec).join('[redacted]');
  return s;
}

module.exports = {
  KEY_ENGINE, KEY_PROXY, DEFAULTS, RANGES, MIN_SECRET_BYTES,
  validateEngineSettings, readEngineSettings, writeEngineSettings,
  validateProxyUrl, encryptProxy, decryptProxy, writeProxy, clearProxy, proxyState, readProxy,
  proxySecrets, scrubSecrets, deriveKey,
};
