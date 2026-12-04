'use strict';

// The worker's configuration file (install.ps1 writes it to
// C:\ProgramData\OfficeToolsWorker\worker.json, readable only by SYSTEM, Administrators and the
// account the worker runs as).
//
//   {
//     "vpsUrl":    "https://tools.example/yt-api/",   base of the worker API (…/worker/claim etc.)
//     "workerKey": "otw_…",                            from the web admin (YouTube → Rotate key)
//     "ytdlp":     "C:\\…\\yt-dlp.exe",                or [exe, ...args] (tests: [node, fake-ytdlp.js])
//     "ffmpeg":    "C:\\…\\ffmpeg.exe",                optional; empty = yt-dlp looks on PATH
//     "deno":      "C:\\…\\deno.exe",                  optional; empty = yt-dlp solves with this Node
//     "workDir":   "C:\\ProgramData\\OfficeToolsWorker\\data\\jobs",
//     "logDir":    "C:\\ProgramData\\OfficeToolsWorker\\data\\logs",   optional; default ../logs
//     "heartbeatMs": 20000,                            optional, 1000–60000
//     "maxFileGB": 50, "maxRuntimeMin": 240, "maxDurationMin": 1440
//                                                      optional local ceilings (defaults = the
//                                                      largest values the VPS admin allows)
//   }
//
// The ceilings bound what the VPS can ask of this PC: a job runs with min(VPS limit, ceiling),
// and a VPS limit of 0 or nothing ("no limit") means the ceiling. A compromised VPS can then
// not make this PC download for days or fill its disk.
//
// loadConfig(file) → { ok: true, config } | { ok: false, errors: [...] }. Error texts never
// contain the key. The VPS URL must be https: a plain-http URL would send the key in clear
// text, so http is accepted only for a loopback host (local tests).

const fs = require('fs');
const path = require('path');

const KEY_RE = /^otw_[A-Za-z0-9_-]{43}$/;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const CEILINGS = { maxFileGB: [1, 50], maxRuntimeMin: [1, 240], maxDurationMin: [1, 1440] };

function defaultConfigPath(env = process.env) {
  return path.join(env.ProgramData || 'C:\\ProgramData', 'OfficeToolsWorker', 'worker.json');
}

/* → { url } (always ending in "/") or { error } */
function checkVpsUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return { error: 'vpsUrl is missing.' };
  let u;
  try { u = new URL(raw.trim()); } catch { return { error: 'vpsUrl is not a URL.' }; }
  if (u.username || u.password) return { error: 'vpsUrl must not contain a user name or password.' };
  if (u.search || u.hash) return { error: 'vpsUrl must not have a query or fragment.' };
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) {
    return { error: 'vpsUrl must start with https:// (http is accepted only for 127.0.0.1 / localhost).' };
  }
  if (!u.pathname.endsWith('/')) u.pathname += '/';
  return { url: u.href };
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/* A tool entry → { cmd, args } or { error }. `optional` tools may be empty. */
function checkTool(name, v, { optional = false } = {}) {
  if (v === undefined || v === null || v === '') {
    return optional ? { cmd: null, args: [] } : { error: `${name} is missing.` };
  }
  const list = Array.isArray(v) ? v : [v];
  if (!list.length || !list.every(x => typeof x === 'string' && x.length > 0 && x.length < 1024)) {
    return { error: `${name} must be a path or a list of strings.` };
  }
  if (!path.isAbsolute(list[0])) return { error: `${name} must be an absolute path.` };
  if (!isFile(list[0])) return { error: `${name} not found: ${list[0]}` };
  return { cmd: list[0], args: list.slice(1) };
}

function validateConfig(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['The config is not a JSON object.'] };
  const vps = checkVpsUrl(raw.vpsUrl);
  if (vps.error) errors.push(vps.error);
  if (typeof raw.workerKey !== 'string' || !KEY_RE.test(raw.workerKey)) {
    errors.push('workerKey is missing or not a worker key (otw_ followed by 43 characters).');
  }
  const ytdlp = checkTool('ytdlp', raw.ytdlp);
  const ffmpeg = checkTool('ffmpeg', raw.ffmpeg, { optional: true });
  const deno = checkTool('deno', raw.deno, { optional: true });
  for (const t of [ytdlp, ffmpeg, deno]) if (t.error) errors.push(t.error);
  if (ffmpeg.args?.length || deno.args?.length) errors.push('ffmpeg and deno must be single paths.');
  if (typeof raw.workDir !== 'string' || !path.isAbsolute(raw.workDir)) errors.push('workDir must be an absolute path.');
  if (raw.logDir !== undefined && (typeof raw.logDir !== 'string' || !path.isAbsolute(raw.logDir))) errors.push('logDir must be an absolute path.');
  let heartbeatMs = 20_000;
  if (raw.heartbeatMs !== undefined) {
    if (!Number.isInteger(raw.heartbeatMs) || raw.heartbeatMs < 1000 || raw.heartbeatMs > 60_000) errors.push('heartbeatMs must be 1000–60000.');
    else heartbeatMs = raw.heartbeatMs;
  }
  const ceil = {};
  for (const [k, [lo, hi]] of Object.entries(CEILINGS)) {
    if (raw[k] === undefined) { ceil[k] = hi; continue; }
    if (!Number.isInteger(raw[k]) || raw[k] < lo || raw[k] > hi) errors.push(`${k} must be ${lo}–${hi}.`);
    else ceil[k] = raw[k];
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    config: {
      vpsUrl: vps.url,
      workerKey: raw.workerKey,
      ytdlp: { cmd: ytdlp.cmd, args: ytdlp.args },
      ffmpeg: ffmpeg.cmd,
      deno: deno.cmd,
      workDir: path.resolve(raw.workDir),
      logDir: path.resolve(raw.logDir || path.join(raw.workDir, '..', 'logs')),
      heartbeatMs,
      ceilings: {
        maxFilesize: ceil.maxFileGB * 1024 ** 3,
        maxRuntimeMs: ceil.maxRuntimeMin * 60_000,
        maxDurationS: ceil.maxDurationMin * 60,
      },
    },
  };
}

function loadConfig(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    return { ok: false, errors: [`Cannot read the config file ${file} (${e.code || 'error'}).`] };
  }
  let raw;
  try { raw = JSON.parse(text.replace(/^\uFEFF/, '')); } catch {
    return { ok: false, errors: [`The config file ${file} is not valid JSON.`] };
  }
  return validateConfig(raw);
}

module.exports = { loadConfig, validateConfig, checkVpsUrl, defaultConfigPath, KEY_RE, CEILINGS };
