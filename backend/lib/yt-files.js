'use strict';

// Finished-file cache and upload staging of the YouTube server downloads.
//
//   <dataDir>/staging/<job id>.part        one sparse file per job being uploaded, written by position
//   <dataDir>/staging/<job id>.verify      the same file while finalize checks it: it is renamed away
//                                          from .part first, so no late chunk write can change the
//                                          bytes between the check and the move into files/
//   <dataDir>/files/<cache key>.<ext>      finished files, served by nginx (X-Accel-Redirect) or by us
//
// Every name is derived from a 32-hex job id or a 64-hex cache key, never from a title. Files are
// created with O_EXCL + O_NOFOLLOW, every directory is checked to be a real directory (not a
// symlink), and a finished file reaches files/ only by an atomic rename after its size, sha256 and
// magic bytes were checked. staging/ is emptied at every start.
//
//   const files = makeYtFiles({ dataDir, db, now, accelPrefix, freeBytes, reserveBytes });
//   files.init()                                  → true | false (false = unusable: refuse uploads)
//   files.openStaging(jobId, size, reset)         creates or keeps <job>.part at `size` bytes
//   files.hasStaging(jobId, size)                 true while <job>.part is there at `size` bytes
//                                                 (false after a restart emptied staging/)
//   files.writeChunk(jobId, offset, buf)
//   files.finalize(jobId, meta)                   → { ok: true } | { ok: false, code: size_mismatch | hash_mismatch | bad_type }
//   files.writeStream(jobId, readable, maxBytes)  → { size, sha256 } (the in-process engine's path)
//   files.lookup(key, maxAgeMs) / touch(key, pinUntil) / pin(key, until)
//   files.evict({ maxBytes, maxAgeMs }) / purge() / usage() / hasSpace(size, caps)
//   files.serve(req, res, { key, ext, title })
//
// Eviction: least recently used first once the cache is over its size cap, and anything older
// than the max age. It never removes a pinned row (pinned_until > now: a ready job may still be
// fetched until its link expires) or a file this process is streaming right now.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { emptyDirInside } = require('./fs-safe');

const JOB_RE = /^[0-9a-f]{32}$/;
const KEY_RE = /^[0-9a-f]{64}$/;
const EXTS = ['mp4', 'mp3', 'm4a'];
const FILE_RE = /^[0-9a-f]{64}\.(mp4|mp3|m4a)$/;
const CONTENT_TYPE = { mp4: 'video/mp4', mp3: 'audio/mpeg', m4a: 'audio/mp4' };
const C = fs.constants;
const NOFOLLOW = C.O_NOFOLLOW || 0;
const GiB = 1024 ** 3;

// Characters that change how a name reads without being seen: C0/C1 controls, DEL, zero-width
// and bidirectional marks (U+200B-U+200F, U+202A-U+202E, U+2060-U+2069) and the BOM. A title
// with U+202E could make a name display with its letters reversed.
const INVISIBLE_RE = /[\x00-\x1f\x7f-\x9f\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

/** mp4 / m4a: 'ftyp' at byte 4. mp3: an ID3 tag or an MPEG frame sync. */
function magicOk(ext, head) {
  if (!head || head.length < 8) return false;
  if (ext === 'mp4' || ext === 'm4a') return head.toString('latin1', 4, 8) === 'ftyp';
  if (ext === 'mp3') return head.toString('latin1', 0, 3) === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
  return false;
}

/** RFC 6266 header: an ASCII fallback plus the UTF-8 name. The title never reaches the disk. */
function contentDisposition(title, ext) {
  const base = String(title || 'download').replace(INVISIBLE_RE, '').replace(/["\\/:*?<>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 150) || 'download';
  const ascii = base.replace(/[^\x20-\x7e]/g, '_').replace(/%/g, '_');
  return `attachment; filename="${ascii}.${ext}"; filename*=UTF-8''${encodeURIComponent(`${base}.${ext}`)}`;
}

function realDir(d) {
  try { const st = fs.lstatSync(d); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; }
}

function defaultFreeBytes(dir) {
  const s = fs.statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
}

function makeYtFiles({ dataDir, db, now = Date.now, accelPrefix = '', freeBytes = defaultFreeBytes, reserveBytes = GiB, log = console }) {
  const root = path.resolve(String(dataDir || ''));
  const filesDir = path.join(root, 'files');
  const stagingDir = path.join(root, 'staging');
  const serving = new Map();      // key → number of responses this process is streaming
  let usable = false;

  const stagePath = jobId => {
    if (!JOB_RE.test(jobId)) throw new Error('yt-files: bad job id');
    return path.join(stagingDir, `${jobId}.part`);
  };
  const verifyPath = jobId => stagePath(jobId).replace(/\.part$/, '.verify');
  const filePath = (key, ext) => {
    if (!KEY_RE.test(key) || !EXTS.includes(ext)) throw new Error('yt-files: bad cache name');
    return path.join(filesDir, `${key}.${ext}`);
  };
  const dirsOk = () => realDir(root) && realDir(filesDir) && realDir(stagingDir);

  function init() {
    usable = false;
    try {
      if (!dataDir || !path.isAbsolute(String(dataDir))) throw new Error('YT_DATA_DIR must be an absolute path');
      fs.mkdirSync(root, { recursive: true });
      for (const d of [filesDir, stagingDir]) { try { fs.mkdirSync(d); } catch (e) { if (e.code !== 'EEXIST') throw e; } }
      if (!dirsOk()) throw new Error('the cache directories must be real directories, not links');
      if (!emptyDirInside(stagingDir, root, log)) throw new Error('could not empty staging/');
      // Rows whose file is gone are dropped; cache-shaped files without a row are removed.
      const rows = new Map(db.prepare('SELECT key, ext FROM yt_cache').all().map(r => [`${r.key}.${r.ext}`, r.key]));
      for (const [name, key] of rows) if (!isRegular(path.join(filesDir, name))) db.prepare('DELETE FROM yt_cache WHERE key = ?').run(key);
      for (const name of fs.readdirSync(filesDir)) {
        if (FILE_RE.test(name) && !rows.has(name)) { try { fs.unlinkSync(path.join(filesDir, name)); } catch { /* next start */ } }
      }
      usable = true;
    } catch (e) {
      log.error('[yt] cache directory unusable:', e.message);
    }
    return usable;
  }

  function isRegular(p) {
    try { const st = fs.lstatSync(p); return st.isFile() && !st.isSymbolicLink(); } catch { return false; }
  }

  function unlinkQuiet(p) {
    try { fs.unlinkSync(p); return true; } catch (e) { return e.code === 'ENOENT'; }
  }

  function openStaging(jobId, size, reset = false) {
    if (!usable || !dirsOk()) throw new Error('yt-files: cache unusable');
    const p = stagePath(jobId);
    if (!reset && isRegular(p) && fs.statSync(p).size === size) return;
    unlinkQuiet(p);
    const fd = fs.openSync(p, C.O_WRONLY | C.O_CREAT | C.O_EXCL | NOFOLLOW, 0o640);
    try { fs.ftruncateSync(fd, size); } finally { fs.closeSync(fd); }
  }

  function hasStaging(jobId, size) {
    const p = stagePath(jobId);
    try { const st = fs.lstatSync(p); return st.isFile() && !st.isSymbolicLink() && st.size === size; } catch { return false; }
  }

  function writeChunk(jobId, offset, buf) {
    const p = stagePath(jobId);
    if (!isRegular(p)) throw new Error('yt-files: staging file missing');
    const fd = fs.openSync(p, C.O_WRONLY | NOFOLLOW);
    try {
      let done = 0;
      while (done < buf.length) done += fs.writeSync(fd, buf, done, buf.length - done, offset + done);
    } finally { fs.closeSync(fd); }
  }

  function discardStaging(jobId) {
    if (!JOB_RE.test(jobId)) return;
    unlinkQuiet(stagePath(jobId));
    unlinkQuiet(verifyPath(jobId));
  }

  async function scan(p) {
    const h = crypto.createHash('sha256');
    let size = 0, head = Buffer.alloc(0);
    for await (const chunk of fs.createReadStream(p, { flags: C.O_RDONLY | NOFOLLOW })) {
      h.update(chunk);
      if (head.length < 16) head = Buffer.concat([head, chunk.subarray(0, 16 - head.length)]);
      size += chunk.length;
    }
    return { size, sha256: h.digest('hex'), head };
  }

  async function finalize(jobId, { size, sha256, ext, key, videoId, spec, title, pinUntil = 0 }) {
    const part = stagePath(jobId);
    if (!isRegular(part) || !dirsOk()) return { ok: false, code: 'incomplete' };
    // Check and move the same file: once it is renamed to .verify, a chunk write (which opens
    // .part) can no longer reach the bytes being checked.
    const p = verifyPath(jobId);
    fs.renameSync(part, p);
    const refuse = code => { unlinkQuiet(p); return { ok: false, code }; };
    const s = await scan(p);
    if (s.size !== size) return refuse('size_mismatch');
    if (s.sha256 !== sha256) return refuse('hash_mismatch');
    if (!magicOk(ext, s.head)) return refuse('bad_type');
    const dest = filePath(key, ext);
    try { if (fs.lstatSync(dest).isSymbolicLink()) fs.unlinkSync(dest); } catch { /* absent */ }
    fs.renameSync(p, dest);
    const t = now();
    db.prepare(`INSERT INTO yt_cache (key, video_id, spec_json, ext, size, title, created, last_used, hits, pinned_until)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      ON CONFLICT(key) DO UPDATE SET ext = excluded.ext, size = excluded.size, title = excluded.title, created = excluded.created,
        last_used = excluded.last_used, pinned_until = MAX(yt_cache.pinned_until, excluded.pinned_until)`)
      .run(key, videoId, JSON.stringify(spec), ext, size, String(title || '').slice(0, 200), t, t, pinUntil);
    return { ok: true };
  }

  async function writeStream(jobId, readable, maxBytes) {
    if (!usable || !dirsOk()) throw new Error('yt-files: cache unusable');
    const p = stagePath(jobId);
    unlinkQuiet(p);
    const h = crypto.createHash('sha256');
    let size = 0;
    const fd = fs.openSync(p, C.O_WRONLY | C.O_CREAT | C.O_EXCL | NOFOLLOW, 0o640);
    try {
      for await (const chunk of readable) {
        size += chunk.length;
        if (size > maxBytes) { const e = new Error('too large'); e.code = 'too_large'; throw e; }
        h.update(chunk);
        let done = 0;
        while (done < chunk.length) done += fs.writeSync(fd, chunk, done, chunk.length - done);
      }
    } catch (e) {
      fs.closeSync(fd);
      unlinkQuiet(p);
      throw e;
    }
    fs.closeSync(fd);
    return { size, sha256: h.digest('hex') };
  }

  /** The cached row for a key while its file is there and young enough; a stale row is dropped. */
  function lookup(key, maxAgeMs) {
    const row = db.prepare('SELECT * FROM yt_cache WHERE key = ?').get(key);
    if (!row) return null;
    const p = filePath(key, row.ext);
    let ok = false;
    try { const st = fs.lstatSync(p); ok = st.isFile() && st.size === row.size; } catch { ok = false; }
    if (!ok) { db.prepare('DELETE FROM yt_cache WHERE key = ?').run(key); return null; }
    if (row.created <= now() - maxAgeMs && row.pinned_until <= now()) return null;
    return row;
  }

  function touch(key, pinUntil = 0) {
    db.prepare('UPDATE yt_cache SET last_used = ?, hits = hits + 1, pinned_until = MAX(pinned_until, ?) WHERE key = ?').run(now(), pinUntil, key);
  }

  function pin(key, until) {
    db.prepare('UPDATE yt_cache SET pinned_until = MAX(pinned_until, ?) WHERE key = ?').run(until, key);
  }

  function removeRow(row) {
    if (serving.get(row.key)) return null;
    if (!unlinkQuiet(filePath(row.key, row.ext))) return null;
    db.prepare('DELETE FROM yt_cache WHERE key = ?').run(row.key);
    return row.size;
  }

  function evict({ maxBytes, maxAgeMs }) {
    const t = now();
    let removed = 0, bytes = 0;
    for (const row of db.prepare('SELECT * FROM yt_cache WHERE pinned_until <= ? AND created <= ? ORDER BY last_used').all(t, t - maxAgeMs)) {
      const b = removeRow(row);
      if (b !== null) { removed++; bytes += b; }
    }
    let total = usage().bytes;
    if (total > maxBytes) {
      for (const row of db.prepare('SELECT * FROM yt_cache WHERE pinned_until <= ? ORDER BY last_used, created').all(t)) {
        if (total <= maxBytes) break;
        const b = removeRow(row);
        if (b !== null) { removed++; bytes += b; total -= b; }
      }
    }
    return { removed, bytes };
  }

  const purge = () => evict({ maxBytes: 0, maxAgeMs: 0 });

  function usage() {
    const r = db.prepare('SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS files FROM yt_cache').get();
    return { bytes: Number(r.bytes), files: Number(r.files) };
  }

  /** Room for `size` more bytes on the disk (keeping the reserve), evicting unpinned files if needed. */
  function hasSpace(size, caps) {
    const free = () => { try { return freeBytes(root); } catch { return 0; } };
    if (free() - size >= reserveBytes) return true;
    const need = size + reserveBytes - free();
    evict({ maxBytes: Math.max(0, usage().bytes - need), maxAgeMs: caps.maxAgeMs });
    return free() - size >= reserveBytes;
  }

  function serve(req, res, { key, ext, title }) {
    const name = path.basename(filePath(key, ext));
    const headers = {
      'Content-Type': CONTENT_TYPE[ext],
      'Content-Disposition': contentDisposition(title, ext),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    if (accelPrefix) {
      res.set(headers).set('X-Accel-Redirect', accelPrefix + name);
      return res.status(200).end();
    }
    serving.set(key, (serving.get(key) || 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const n = (serving.get(key) || 1) - 1;
      if (n > 0) serving.set(key, n); else serving.delete(key);
    };
    res.on('close', release);
    res.sendFile(name, { root: filesDir, dotfiles: 'deny', headers, lastModified: false, etag: false }, err => {
      release();
      if (err && !res.headersSent) res.status(404).json({ status: 'error', error: { code: 'not_found' } });
    });
  }

  return {
    init, openStaging, hasStaging, writeChunk, discardStaging, finalize, writeStream, lookup, touch, pin, evict, purge, usage, hasSpace, serve,
    isUsable: () => usable, dirs: { root, filesDir, stagingDir }, serving,
  };
}

module.exports = { makeYtFiles, magicOk, contentDisposition, INVISIBLE_RE, JOB_RE, KEY_RE, FILE_RE, CONTENT_TYPE, GiB };
