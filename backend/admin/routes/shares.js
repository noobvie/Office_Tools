'use strict';

// Admin routes for share takedown (behind the session; see server.js). Lookup by code, see
// metadata, take it down. Never the content: a paste's text and an uploaded file are not read
// into any response (admin/lib/shares-moderation.js says what is shown instead).
//
//   GET  /shares?q=<code | share link | report text>
//        → { code, matches: [{ kind: 'short'|'paste'|'file', code, created, expires, expired, ... }],
//            reports: [{ id, created, read, sample }] }
//        400 bad_code when no code can be read from q. No match is 200 with an empty list, because
//        the reports may still be worth reading (a code that has already expired).
//   POST /shares/takedown   { kind, code, reason? }
//        → { ok, removed: { kind, code }, fileRemoved: true | false | null }
//        Deletes the row (the public routes answer 404 at once) and the uploaded file, and writes
//        'share.takedown' in the same transaction, with the metadata as the before value.
//        404 not_found when the code is not (or no longer) there; 500 when the file cannot be
//        deleted: the transaction rolls back, nothing changed, retry.

const express = require('express');
const audit = require('../lib/audit');
const { requireSession, withTx } = require('../lib/middleware');
const { makeShares } = require('../lib/shares-moderation');
const { SHARE_CODE_RE } = require('../../lib/shares');

const REASON_MAX = 200;
const CTL_RE = /[\u0000-\u001f\u007f]+/g;
const bad = (res, detail, error = 'bad_request') => res.status(400).json({ error, detail });

function makeSharesRoutes({ db, uploadsDir = null, now = Date.now }) {
  const router = express.Router({ caseSensitive: true, strict: true });
  const sh = makeShares(db, { uploadsDir, now });

  router.get('/shares', requireSession, (req, res) => {
    const code = sh.parseCode(req.query.q);
    if (!code) return bad(res, 'Enter a share code, a share link or the text of a report (codes are 4 to 20 letters, digits or dashes).', 'bad_code');
    res.json(sh.lookup(code));
  });

  router.post('/shares/takedown', requireSession, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { kind, code } = body;
    const reason = typeof body.reason === 'string' ? body.reason.replace(CTL_RE, ' ').trim() : '';
    if (!sh.KINDS.includes(kind) || typeof code !== 'string' || !SHARE_CODE_RE.test(code)) return bad(res, 'kind must be short, paste or file, with a valid code.');
    if (reason.length > REASON_MAX) return bad(res, `The reason is at most ${REASON_MAX} characters.`);
    // The file is only set aside inside the transaction; it is deleted once the row's removal
    // and its audit row have committed, and put back when they did not.
    let out = null, committed = false;
    try {
      out = withTx(db, () => {
        const r = sh.takedown(kind, code);
        if (r.ok) {
          out = r;
          audit.record(db, { action: 'share.takedown', target: `${kind}:${code}`, before: r.before, after: { fileRemoved: Boolean(r.moved), reason }, ip: req.ot.ip }, now());
        }
        return r;
      });
      committed = true;
    } catch (e) {
      sh.restore(out);
      if (!e.unlink) throw e;
      return res.status(500).json({ error: 'file_delete_failed', detail: `Nothing was changed: ${e.message}. Check the uploads directory permissions and try again.` });
    }
    if (!committed || !out.ok) return res.status(404).json({ error: out.error, detail: 'That code is not there (it may already have expired or been removed).' });
    const fileRemoved = sh.finish(out);
    res.json({ ok: true, removed: { kind, code }, fileRemoved, leftover: out.moved && !fileRemoved ? true : undefined });
  });

  return router;
}

module.exports = { makeSharesRoutes };
