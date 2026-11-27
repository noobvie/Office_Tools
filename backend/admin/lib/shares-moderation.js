'use strict';

// The operator's side of the three "create a link" tools (short_urls, pastes, file_shares; the
// public side is lib/shares.js and the routes in office-tools-server.js).
//
//   const sh = makeShares(db, { uploadsDir, now });
//   sh.parseCode(text)       → code | null        a bare code, or any share link / report text holding one
//   sh.lookup(code)          → { code, matches: [{ kind, ...metadata }], reports: [...] }
//   sh.takedown(kind, code)  → { ok, before, moved } | { ok:false, error }   inside the caller's transaction
//   sh.finish(result)        → fileRemoved   after the COMMIT: deletes the file set aside
//   sh.restore(result)       → undo the set-aside when the transaction did not commit
//
// METADATA ONLY. A paste's text and an uploaded file are never read into a result: the admin
// browser must not render what a stranger uploaded. A paste is described by its title, syntax,
// length and dates, a file by its name, size and whether it still exists on disk, a short URL by
// its target address (shown as text, never as a link). The public routes record no author
// address for any of the three, so there is no creator information to show.
//
// takedown removes the row, so the public routes answer 404 at once, records the code in
// share_takedowns (the public create routes refuse it from then on, so the same link cannot be
// registered again), and deals with the uploaded file in three steps so the file and the row
// never disagree: inside the transaction the file is only RENAMED aside (<path>.takedown, same
// directory); after the COMMIT finish() deletes it; if the transaction fails restore() puts it
// back. A file is only ever touched inside the uploads directory (the stored path is checked
// again here, as the expiry sweeper does). A missing file is fine; any other rename error
// aborts the whole transaction, so the row stays and the takedown can be retried. A crash
// between the COMMIT and finish() leaves a <name>.takedown orphan in the uploads directory
// (counted in the dashboard's uploads size), never a row without its file.

const fs = require('fs');
const path = require('path');
const { SHARE_CODE_RE, parseExpiry } = require('../../lib/shares');

const KINDS = ['short', 'paste', 'file'];
const REPORT_LIMIT = 10;
const SAMPLE_MAX = 300;
const REPORT_TEXT_RE = /^Report abuse: (?:paste|file|short URL) ([A-Za-z0-9-]{4,20})(?:\s|$)/;

const escapeLike = s => s.replace(/[\\%_]/g, c => `\\${c}`);
const createdMs = s => {
  const t = typeof s === 'string' && s ? Date.parse(`${s.replace(' ', 'T')}Z`) : NaN;
  return Number.isFinite(t) ? t : null;
};
const expiryOf = (s, now) => {
  const t = parseExpiry(s);
  return { expires: Number.isFinite(t) ? t : null, expired: Number.isFinite(t) && t < now };
};

function makeShares(db, { uploadsDir = null, now = Date.now } = {}) {
  const root = uploadsDir ? path.resolve(uploadsDir) : null;
  const insideUploads = p => {
    const fp = typeof p === 'string' && p ? path.resolve(p) : '';
    return Boolean(fp && root && fp.startsWith(root + path.sep));
  };

  /** A bare code, a link on this site (?id=, ?c=, ?report=, /s/<code>, #<code>) or a feedback
   *  "Report abuse: <kind> <code>" line. Anything else → null. */
  function parseCode(input) {
    const t = typeof input === 'string' ? input.trim().slice(0, 600) : '';
    if (!t) return null;
    if (SHARE_CODE_RE.test(t)) return t;
    const rep = REPORT_TEXT_RE.exec(t);
    if (rep) return rep[1];
    let u;
    try { u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t}`); } catch { return null; }
    for (const k of ['id', 'c', 'report']) {
      const v = u.searchParams.get(k);
      if (v && SHARE_CODE_RE.test(v)) return v;
    }
    let frag = '';
    try { frag = decodeURIComponent(u.hash.slice(1)); } catch { /* malformed escape: not a code */ }
    if (SHARE_CODE_RE.test(frag)) return frag;
    const seg = u.pathname.split('/').filter(Boolean);
    if (seg[0] === 's' && seg[1] && SHARE_CODE_RE.test(seg[1])) return seg[1];
    return null;
  }

  function fileState(filePath) {
    if (!insideUploads(filePath)) return { onDisk: false, diskBytes: null, outside: true };
    try {
      const st = fs.statSync(filePath);
      return { onDisk: st.isFile(), diskBytes: st.isFile() ? st.size : null, outside: false };
    } catch { return { onDisk: false, diskBytes: null, outside: false }; }
  }

  function describe(kind, code, t = now()) {
    if (kind === 'short') {
      const r = db.prepare('SELECT code, long_url, expires, created FROM short_urls WHERE code = ?').get(code);
      if (!r) return null;
      return { kind, code: r.code, created: createdMs(r.created), ...expiryOf(r.expires, t), target: String(r.long_url).slice(0, 2048) };
    }
    if (kind === 'paste') {
      const r = db.prepare('SELECT code, title, syntax, expires, burn_after_read, created, LENGTH(content) AS chars FROM pastes WHERE code = ?').get(code);
      if (!r) return null;
      return { kind, code: r.code, created: createdMs(r.created), ...expiryOf(r.expires, t), title: String(r.title || '').slice(0, 200), syntax: r.syntax || 'plain', chars: Number(r.chars) || 0, burnAfterRead: Boolean(r.burn_after_read) };
    }
    const r = db.prepare('SELECT code, original_name, file_size, file_path, expires, created FROM file_shares WHERE code = ?').get(code);
    if (!r) return null;
    return { kind, code: r.code, created: createdMs(r.created), ...expiryOf(r.expires, t), name: String(r.original_name || '').slice(0, 255), bytes: Number(r.file_size) || 0, ...fileState(r.file_path) };
  }

  /** Feedback messages that mention the code (the "Report abuse" links post it), newest first. */
  function reports(code) {
    const rows = db.prepare("SELECT id, message, created, read_at FROM feedback WHERE message LIKE ? ESCAPE '\\' ORDER BY rowid DESC LIMIT ?")
      .all(`%${escapeLike(code)}%`, REPORT_LIMIT);
    return rows.map(r => ({ id: r.id, created: createdMs(r.created), read: r.read_at !== null, sample: String(r.message).slice(0, SAMPLE_MAX) }));
  }

  function lookup(code) {
    const t = now();
    const matches = KINDS.map(k => describe(k, code, t)).filter(Boolean);
    return { code, matches, reports: reports(code) };
  }

  function takedown(kind, code) {
    if (!KINDS.includes(kind)) return { ok: false, error: 'bad_kind' };
    const before = describe(kind, code);
    if (!before) return { ok: false, error: 'not_found' };
    let moved = null;                 // { from, to } when a file was set aside
    if (kind === 'file') {
      const r = db.prepare('SELECT file_path FROM file_shares WHERE code = ?').get(code);
      if (insideUploads(r.file_path)) {   // a path outside the uploads directory is never touched
        const to = `${r.file_path}.takedown`;
        try { fs.renameSync(r.file_path, to); moved = { from: r.file_path, to }; } catch (e) {
          if (e.code !== 'ENOENT') throw Object.assign(new Error(`could not set the file aside (${e.code || e.message})`), { unlink: true });
        }
      }
      db.prepare('DELETE FROM file_shares WHERE code = ?').run(code);
    } else {
      db.prepare(`DELETE FROM ${kind === 'short' ? 'short_urls' : 'pastes'} WHERE code = ?`).run(code);
    }
    db.prepare('INSERT OR REPLACE INTO share_takedowns (kind, code, ts) VALUES (?, ?, ?)').run(kind, code, now());
    return { ok: true, before, moved };
  }

  /** After the COMMIT: delete the file set aside. → true (gone), false (not removed or none was there). */
  function finish(result) {
    if (!result?.moved) return result?.before?.kind === 'file' ? false : null;
    try { fs.unlinkSync(result.moved.to); return true; } catch { return false; }
  }

  /** The transaction did not commit: put the set-aside file back where the row says it is. */
  function restore(result) {
    if (!result?.moved) return;
    try { fs.renameSync(result.moved.to, result.moved.from); } catch (e) { console.error('[admin] could not restore a set-aside file:', e?.code || e?.message); }
  }

  return { parseCode, lookup, takedown, finish, restore, KINDS };
}

module.exports = { makeShares, KINDS };
