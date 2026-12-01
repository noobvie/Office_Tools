'use strict';

// The "server downloads" switch of the YouTube Downloader (table admin_settings, key 'yt_download').
// Written by the admin Settings page and by `cli.js yt-download`; enforced by nginx, because
// yt-server is a separate process with no database:
//
//   value = { enabled: boolean }
//
//   validateYtDownload(input)       → { ok: true, value } | { ok: false, errors: [..] }
//   makeYtDownloadReader(db)        → { get() → value (never null) }
//   syncMarker(stateDir, enabled)   → 'written' | 'removed' | 'unchanged'   (throws on I/O errors)
//   markerPresent(stateDir)         → boolean                               (throws on I/O errors)
//
// While the switch is off, the marker file <stateDir>/yt-download.off exists, and the /yt-api/
// location in lib/nginx.sh answers every request with 503 {"status":"error","error":{"code":
// "server_off"}} without reaching yt-server. The page then points visitors to its app and
// offline-library tabs, which keep working. The tool's own state (live/paused/…) is a different
// thing: pausing the tool would take those tabs down too.
//
// The marker name contains a dot on purpose. Tool-state markers are named by tool id, which can
// never contain a dot (tool-state-files.js ID_RE), and syncMarkers deletes every id-shaped name
// that is not a non-live tool. A dotted name is never listed by listMarkers, so the tool-state
// sync can never remove this file, and it can never be taken for a tool's marker.
//
// A missing or broken row reads as enabled: a fresh install serves downloads as before.

const fs = require('fs');
const path = require('path');
const { writeAtomic } = require('./tool-state-files');

const KEY = 'yt_download';
const MARKER = 'yt-download.off';
const ON = Object.freeze({ enabled: true });

function validateYtDownload(input) {
  const v = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
  if (!v || typeof v.enabled !== 'boolean') return { ok: false, errors: ['enabled must be true or false.'] };
  return { ok: true, value: { enabled: v.enabled } };
}

function makeYtDownloadReader(db) {
  const getQ = db.prepare('SELECT value_json FROM admin_settings WHERE key = ?');
  function get() {
    const row = getQ.get(KEY);
    if (!row) return { ...ON };
    let parsed;
    try { parsed = JSON.parse(row.value_json); } catch { return { ...ON }; }
    const r = validateYtDownload(parsed);
    return r.ok ? r.value : { ...ON };
  }
  return { get };
}

function markerPresent(stateDir) {
  try { fs.lstatSync(path.join(stateDir, MARKER)); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

/** Make the marker match the switch: present while downloads are off, absent while on. */
function syncMarker(stateDir, enabled) {
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) throw new Error('the tool-state directory is not set');
  const file = path.join(stateDir, MARKER);
  if (enabled) {
    try { fs.unlinkSync(file); return 'removed'; } catch (e) { if (e.code === 'ENOENT') return 'unchanged'; throw e; }
  }
  if (markerPresent(stateDir)) return 'unchanged';
  writeAtomic(stateDir, MARKER, 'off\n');
  return 'written';
}

module.exports = { KEY, MARKER, validateYtDownload, makeYtDownloadReader, markerPresent, syncMarker };
