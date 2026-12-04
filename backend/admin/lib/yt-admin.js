'use strict';

// Read side of the admin's YouTube page, shared by routes/youtube.js, the dashboard health card
// and cli.js yt-engine. Nothing here opens a transaction or writes the audit log: the callers do.
//
//   workerView(db, now)       → { online, lastSeen, lastIp, version, ytdlp, ffmpeg, deno, keySet, rotated, currentJob }
//                               online = the worker called in during the last 90 s; lastIp = the
//                               address of its last authenticated call (an unknown one = a leaked key)
//   queueCounts(db)           → { queued, running, uploading, ready, failed, cancelled, expired }
//   recentJobs(db, limit)     → [{ id8, state, engine, videoId, created, size, errorCode, codeHint }]
//   cacheView(db, settings)   → { bytes, files, capBytes }
//   purgeCache({ db, dataDir, now }) → { ok, removed, bytes } | { ok: false, error: 'cache_unusable' }
//                               removes every finished file that is not pinned (a ready job's link)
//   ytWorkerFrom(db, now)     → () => { engine, online, lastSeen, keySet, info } for the health probe
//
// The worker key, the proxy URL and the download codes are never read here: the admin learns
// only whether a key or proxy is set and a code's last four characters (its hint).

const fs = require('fs');
const path = require('path');
const ytSettings = require('../../lib/yt-settings');
const { workerStatus } = require('../../lib/yt-worker-auth');
const { makeYtFiles, GiB } = require('../../lib/yt-files');

const ONLINE_MS = 90_000;
const STATES = ['queued', 'running', 'uploading', 'ready', 'failed', 'cancelled', 'expired'];
const DEFAULT_DATA_DIR = '/opt/office-tools/data/yt-cache';

function currentJob(db) {
  const r = db.prepare(`SELECT id, state, phase, progress, video_id, claimed_at FROM yt_jobs
    WHERE state IN ('running', 'uploading') AND engine = 'home' ORDER BY claimed_at, rowid LIMIT 1`).get();
  return r ? { id8: r.id.slice(0, 8), state: r.state, phase: r.phase, progress: r.progress, videoId: r.video_id, started: r.claimed_at } : null;
}

function workerView(db, now = Date.now()) {
  const s = workerStatus(db);
  const info = s.info && typeof s.info === 'object' ? s.info : {};
  return {
    online: Boolean(s.lastSeen && s.lastSeen >= now - ONLINE_MS),
    lastSeen: s.lastSeen, lastIp: s.lastIp, keySet: s.keySet, rotated: s.rotated,
    version: info.version || null, ytdlp: info.ytdlp || null, ffmpeg: info.ffmpeg || null, deno: info.deno || null,
    currentJob: currentJob(db),
  };
}

function queueCounts(db) {
  const out = Object.fromEntries(STATES.map(s => [s, 0]));
  for (const r of db.prepare('SELECT state, COUNT(*) AS n FROM yt_jobs GROUP BY state').all()) {
    if (r.state in out) out[r.state] = Number(r.n);
  }
  return out;
}

function recentJobs(db, limit = 50) {
  const n = Math.min(200, Math.max(1, Math.floor(Number(limit)) || 50));
  return db.prepare(`SELECT j.id, j.state, j.engine, j.video_id, j.created, j.size, j.error_code, c.hint
    FROM yt_jobs j LEFT JOIN yt_codes c ON c.id = j.code_id ORDER BY j.created DESC, j.rowid DESC LIMIT ?`).all(n)
    .map(r => ({
      id8: r.id.slice(0, 8), state: r.state, engine: r.engine, videoId: r.video_id, created: r.created,
      size: r.size, errorCode: r.error_code, codeHint: r.hint ?? null,
    }));
}

function cacheView(db, settings = ytSettings.readEngineSettings(db)) {
  const r = db.prepare('SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS files FROM yt_cache').get();
  return { bytes: Number(r.bytes), files: Number(r.files), capBytes: settings.cacheMaxGB * GiB };
}

const realDir = d => { try { const st = fs.lstatSync(d); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; } };

/** Remove every unpinned finished file. Never calls the cache's init(): that empties staging/,
 *  which would break an upload the public process is receiving right now. */
function purgeCache({ db, dataDir, now = Date.now }) {
  const root = path.resolve(String(dataDir || DEFAULT_DATA_DIR));
  if (!path.isAbsolute(String(dataDir || DEFAULT_DATA_DIR)) || !realDir(root) || !realDir(path.join(root, 'files'))) {
    return { ok: false, error: 'cache_unusable' };
  }
  const files = makeYtFiles({ dataDir: root, db, now, log: { error() {}, warn() {}, info() {} } });
  return { ok: true, ...files.purge() };
}

function ytWorkerFrom(db, now = Date.now) {
  return () => {
    const s = workerStatus(db);
    return {
      engine: ytSettings.readEngineSettings(db).engine,
      online: Boolean(s.lastSeen && s.lastSeen >= now() - ONLINE_MS),
      lastSeen: s.lastSeen, keySet: s.keySet, info: s.info || {},
    };
  };
}

module.exports = { workerView, queueCounts, recentJobs, cacheView, purgeCache, ytWorkerFrom, ONLINE_MS, DEFAULT_DATA_DIR };
