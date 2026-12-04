'use strict';

// The dashboard's health card: is each part of the box answering? READ-ONLY, nothing is restarted.
//
//   const health = makeHealth({ apiPort, ytPort, turnPort, dataDir, ytOff, ytWorker, now });
//   await health.check({ fresh }) → { checkedAt, items: [{ key, label, state, detail }] }
//   state: 'ok' | 'warn' | 'down' | 'off'   ('off' = not configured or switched off here, not a fault)
//
// Fixed targets only: every probe goes to 127.0.0.1 on a port taken from this host's own
// configuration (never from a request), so there is nothing for an operator-supplied address to
// steer (no SSRF). The systemd unit of the admin server restricts no network access.
//   backend    GET http://127.0.0.1:<PORT>/api/health            → {status:'ok'}
//   yt-server  GET http://127.0.0.1:<YT_PORT>/health             → {ok, ytdlp, ffmpeg, pot}
//              not probed while ytOff() is true (server downloads switched off in Settings): the
//              item reads 'off', since a stopped yt-server is then expected, not a fault
//   ytworker   the home downloader, read from the database through the injected ytWorker()
//              ({ engine, online, lastSeen, keySet, info }): no network probe, the worker calls in
//              itself. 'off' while downloads are switched off, the engine is yt-server ('vps') or
//              no worker key exists yet; 'down' when it has not called in for 90 s
//   coturn     TCP connect 127.0.0.1:<TURN port>  (the port in TURN_URLS; 'off' while TURN_URLS is empty)
//   disk       statfs of the data directory (the database and the uploads live there)
// Results are cached for 15 s so a refreshing dashboard cannot make the box probe itself in a loop;
// `fresh` (an operator pressing Refresh) skips the cache.

const fs = require('fs');
const net = require('net');
const http = require('http');

const CACHE_MS = 15_000;
const TIMEOUT_MS = 3000;
const BODY_MAX = 8192;
const GIB = 1024 ** 3;

/** GET a local JSON endpoint → { code, json } ; rejects with a short reason. */
function getJson(port, path, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', timeout: timeoutMs, agent: false }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { if (body.length < BODY_MAX) body += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch { /* not JSON */ }
        resolve({ code: res.statusCode, json });
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', e => reject(new Error(e.code || 'error')));
    req.end();
  });
}

function tcpOpen(port, timeoutMs) {
  return new Promise(resolve => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = ok => { s.destroy(); resolve(ok); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/** The port of the first turn:/turns: URI in a comma-separated TURN_URLS ('' → null). */
function turnPortFrom(urls, fallback = 3478) {
  const first = String(urls || '').split(',').map(s => s.trim()).find(Boolean);
  if (!first) return null;
  const m = /^turns?:(?:\[[^\]]+\]|[^:?/]+)(?::(\d{1,5}))?/i.exec(first);
  const p = m && m[1] ? Number(m[1]) : fallback;
  return p >= 1 && p <= 65535 ? p : fallback;
}

const item = (key, label, state, detail) => ({ key, label, state, detail });

async function probeBackend(port, ms) {
  try {
    const r = await getJson(port, '/api/health', ms);
    return r.code === 200 && r.json && r.json.status === 'ok'
      ? item('api', 'Backend API', 'ok', `/api/health answered on 127.0.0.1:${port}.`)
      : item('api', 'Backend API', 'down', `/api/health answered ${r.code} without status "ok".`);
  } catch (e) { return item('api', 'Backend API', 'down', `No answer on 127.0.0.1:${port} (${e.message}). Check: systemctl status office-tools-api`); }
}

async function probeYt(port, ms, ytOff) {
  let off = false;
  try { off = Boolean(ytOff && ytOff()); } catch { /* unreadable switch: probe as usual */ }
  if (off) return item('yt', 'yt-server', 'off', 'Server downloads are switched off in Settings: the YouTube Downloader page points visitors to its app and offline-library tabs.');
  try {
    const r = await getJson(port, '/health', ms);
    if (r.code !== 200 || !r.json) return item('yt', 'yt-server', 'down', `/health answered ${r.code}.`);
    const j = r.json;
    const bits = [`yt-dlp ${j.ytdlp || '?'}`, `ffmpeg ${j.ffmpeg ? 'yes' : 'NO'}`, `PO-token ${j.pot ? 'yes' : 'no'}`];
    const warn = !j.ok || !j.ffmpeg;
    return item('yt', 'yt-server', warn ? 'warn' : 'ok', bits.join(' · '));
  } catch (e) {
    return item('yt', 'yt-server', 'down', `No answer on 127.0.0.1:${port} (${e.message}). YouTube downloads are unavailable if it is installed. Check: systemctl status office-tools-cobalt`);
  }
}

const ago = ms => (ms < 120_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : ms < 7_200_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 3_600_000)} h`);

function probeWorker(ytWorker, ytOff, t) {
  const label = 'Home downloader';
  if (!ytWorker) return item('ytworker', label, 'off', 'Not wired into this admin.');
  let w, off = false;
  try {
    off = Boolean(ytOff && ytOff());
    w = ytWorker();
    if (!w || typeof w !== 'object') throw new Error('no state');
  } catch (e) { return item('ytworker', label, 'warn', `Could not read the worker state (${e.message}).`); }
  if (off) return item('ytworker', label, 'off', 'Server downloads are switched off in Settings.');
  if (w.engine === 'vps') return item('ytworker', label, 'off', 'The engine is yt-server on this box (YouTube page → Engine); the home downloader is not used.');
  if (!w.keySet) return item('ytworker', label, 'off', 'No worker key yet: create one on the YouTube page (Rotate worker key) and put it in the worker.');
  const seen = w.lastSeen ? `last seen ${ago(t - w.lastSeen)} ago` : 'never seen';
  const info = w.info || {};
  const versions = [info.version && `worker ${info.version}`, info.ytdlp && `yt-dlp ${info.ytdlp}`].filter(Boolean).join(' · ');
  return w.online
    ? item('ytworker', label, 'ok', `Online, ${seen}${versions ? ` · ${versions}` : ''}.`)
    : item('ytworker', label, 'down', `Offline, ${seen}. Visitors are told the downloader is offline; check the computer is on and its OfficeToolsWorker task is running.`);
}

async function probeTurn(port, ms) {
  if (!port) return item('turn', 'coturn (TURN relay)', 'off', 'TURN_URLS is empty: File Drop uses direct peer-to-peer only.');
  return (await tcpOpen(port, ms))
    ? item('turn', 'coturn (TURN relay)', 'ok', `TCP port ${port} accepts connections.`)
    : item('turn', 'coturn (TURN relay)', 'down', `Nothing listens on TCP ${port}. File Drop falls back to direct peer-to-peer. Check: systemctl status coturn`);
}

function probeDisk(dir) {
  try {
    const s = fs.statfsSync(dir);
    const free = Number(s.bavail) * Number(s.bsize);
    const total = Number(s.blocks) * Number(s.bsize);
    const pct = total ? (free / total) * 100 : 0;
    const state = free < 1 * GIB || pct < 5 ? 'down' : free < 5 * GIB || pct < 15 ? 'warn' : 'ok';
    return { ...item('disk', 'Disk free', state, `${(free / GIB).toFixed(1)} GiB free of ${(total / GIB).toFixed(1)} GiB (${pct.toFixed(0)}%) where the data lives.`), freeBytes: free, totalBytes: total };
  } catch (e) { return item('disk', 'Disk free', 'warn', `Could not read the file system (${e.code || e.message}).`); }
}

function makeHealth({ apiPort = 3001, ytPort = 9000, turnPort = null, dataDir = '/opt/office-tools/data', ytOff = null, ytWorker = null, now = Date.now, timeoutMs = TIMEOUT_MS, ttlMs = CACHE_MS } = {}) {
  let cached = null;
  let at = -Infinity;
  async function check({ fresh = false } = {}) {
    const t = now();
    if (!fresh && cached && t >= at && t - at < ttlMs) return cached;
    const [api, yt, turn] = await Promise.all([probeBackend(apiPort, timeoutMs), probeYt(ytPort, timeoutMs, ytOff), probeTurn(turnPort, timeoutMs)]);
    cached = { checkedAt: t, items: [api, yt, probeWorker(ytWorker, ytOff, t), turn, probeDisk(dataDir)] };
    at = t;
    return cached;
  }
  return { check };
}

module.exports = { makeHealth, turnPortFrom, getJson, tcpOpen };
