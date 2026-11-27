'use strict';

// GET /audit?limit=50&before=<id>   the admin audit log, newest first, behind the session.
// → { rows: [{id, ts, action, target, ip, before, after}], next }   `next` is the id to pass
// as `before` for the following page, or null on the last page. before/after are the stored
// JSON values (credentials already redacted at write time); the UI shows them as text.

const express = require('express');
const audit = require('../lib/audit');
const { requireSession } = require('../lib/middleware');

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function intParam(v) {
  if (v === undefined) return undefined;
  return /^\d{1,15}$/.test(String(v)) ? Number(v) : null;
}

function makeAuditRoutes({ db }) {
  const router = express.Router({ caseSensitive: true, strict: true });

  router.get('/audit', requireSession, (req, res) => {
    const limit = intParam(req.query.limit);
    const before = intParam(req.query.before);
    if (limit === null || before === null) return res.status(400).json({ error: 'bad_request' });
    const n = Math.min(MAX_LIMIT, Math.max(1, limit || DEFAULT_LIMIT));
    const rows = audit.list(db, { limit: n, beforeId: before });
    res.json({ rows, next: rows.length === n ? rows[rows.length - 1].id : null });
  });

  return router;
}

module.exports = { makeAuditRoutes, DEFAULT_LIMIT, MAX_LIMIT };
