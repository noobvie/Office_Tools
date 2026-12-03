'use strict';

// Admin routes of the YouTube server downloads (behind the session; CSRF and JSON-only come from
// the server's middleware). Every write is one BEGIN IMMEDIATE transaction with its audit row.
//
//   GET    /youtube            → { settings, ranges, defaults, proxy: 'set'|'not_set', worker, cache, queue,
//                                  configured: { secret } , now }   (lib/yt-admin.js documents worker/cache/queue)
//   PUT    /youtube/settings   partial yt_engine → { ok, settings }; 400 invalid {errors} for an unknown
//                              key, a wrong type or a number outside its range (refused, never clamped)
//   PUT    /youtube/proxy      {url} → { ok, proxy: 'set' }      DELETE /youtube/proxy → { ok, proxy: 'not_set' }
//   POST   /youtube/worker/rotate → { ok, key, worker }   the new worker key, shown this once; the old one is dead
//   POST   /youtube/cache/purge   → { ok, removed, bytes, cache }  pinned files (a ready job's link) are kept
//   GET    /youtube/jobs?limit=50 → { jobs }   no address: jobs store only a keyed visitor hash, never shown
//   GET    /youtube/codes         → { codes }
//   POST   /youtube/codes         {downloads, label?, expiresAt?} → { ok, code, row }   the code, this once
//   PATCH  /youtube/codes/:id     {enabled?, label?, addDownloads?, expiresAt?} → { ok, row }
//   DELETE /youtube/codes/:id     → { ok }   its jobs keep code_id; a later refund then changes nothing
//
// Secrets: the proxy URL is written only (never read back, never in a response); the worker key
// and a new code appear in exactly one response each. None of them reaches the audit log, whose
// rows carry 'set' / 'not_set', a rotation time, or a code's row (hint = its last four characters).
// Audit actions: youtube.settings, youtube.proxy, youtube.worker_rotate, youtube.cache_purge,
// youtube.code_create, youtube.code_update, youtube.code_delete.
//
// YT_SECRET (≥ 32 bytes, the same value as the public API process) keys the code hashes and the
// proxy encryption: without it the code and proxy writes answer 503 not_configured.

const express = require('express');
const audit = require('../lib/audit');
const { requireSession, withTx } = require('../lib/middleware');
const ytSettings = require('../../lib/yt-settings');
const { makeYtCodes } = require('../../lib/yt-codes');
const { rotateWorkerKey } = require('../../lib/yt-worker-auth');
const yt = require('../lib/yt-admin');

const PROXY_ERRORS = {
  proxy_required: 'Enter the proxy URL.',
  proxy_too_long: 'The proxy URL is longer than 512 characters.',
  proxy_invalid: 'That is not a valid URL (no spaces or control characters).',
  proxy_scheme: 'The proxy must start with http://, https://, socks5:// or socks5h://.',
  proxy_path: 'Give only scheme, optional user:password, host and port: no path, query or #fragment.',
};
const NOT_CONFIGURED = 'YT_SECRET is missing or shorter than 32 bytes in the backend .env: run deploy.sh Option 5, then restart the admin.';

const bad = (res, error, detail, extra) => res.status(400).json({ error, detail, ...extra });
const plain = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const idOf = req => (/^[1-9]\d{0,15}$/.test(req.params.id) ? Number(req.params.id) : null);

function makeYoutubeRoutes({ db, secret = '', dataDir = yt.DEFAULT_DATA_DIR, now = Date.now }) {
  const router = express.Router({ caseSensitive: true, strict: true });
  const configured = Buffer.byteLength(String(secret || ''), 'utf8') >= ytSettings.MIN_SECRET_BYTES;
  const codes = configured ? makeYtCodes({ db, secret, now }) : null;
  const needSecret = (req, res, next) => (configured ? next() : res.status(503).json({ error: 'not_configured', detail: NOT_CONFIGURED }));

  const overview = () => {
    const settings = ytSettings.readEngineSettings(db);
    return {
      settings, ranges: ytSettings.RANGES, defaults: ytSettings.DEFAULTS,
      proxy: ytSettings.proxyState(db), worker: yt.workerView(db, now()),
      cache: yt.cacheView(db, settings), queue: yt.queueCounts(db), configured: { secret: configured }, now: now(),
    };
  };

  router.get('/youtube', requireSession, (req, res) => { res.json(overview()); });

  router.put('/youtube/settings', requireSession, (req, res) => {
    const body = plain(req.body);
    if (!body || !Object.keys(body).length) return bad(res, 'bad_request', 'Nothing to change.');
    const before = ytSettings.readEngineSettings(db);
    const v = ytSettings.validateEngineSettings(body, before);
    if (!v.ok) return bad(res, 'invalid', v.errors.join(' '), { errors: v.errors });
    const after = withTx(db, () => {
      const stored = ytSettings.writeEngineSettings(db, v.value);
      audit.record(db, { action: 'youtube.settings', target: 'yt-engine', before, after: stored, ip: req.ot.ip }, now());
      return stored;
    });
    res.json({ ok: true, settings: after });
  });

  router.put('/youtube/proxy', requireSession, needSecret, (req, res) => {
    const url = plain(req.body)?.url;
    const before = ytSettings.proxyState(db);
    const r = withTx(db, () => {
      const out = ytSettings.writeProxy(db, secret, url);
      if (out.ok) audit.record(db, { action: 'youtube.proxy', target: 'yt-proxy', before: { proxy: before }, after: { proxy: 'set' }, ip: req.ot.ip }, now());
      return out;
    });
    if (!r.ok) return bad(res, r.error, PROXY_ERRORS[r.error] || 'The proxy URL was refused.');
    res.json({ ok: true, proxy: 'set' });
  });

  router.delete('/youtube/proxy', requireSession, (req, res) => {
    const before = ytSettings.proxyState(db);
    withTx(db, () => {
      ytSettings.clearProxy(db);
      audit.record(db, { action: 'youtube.proxy', target: 'yt-proxy', before: { proxy: before }, after: { proxy: 'not_set' }, ip: req.ot.ip }, now());
    });
    res.json({ ok: true, proxy: 'not_set' });
  });

  router.post('/youtube/worker/rotate', requireSession, (req, res) => {
    const prev = yt.workerView(db, now());
    const t = now();
    const key = withTx(db, () => {
      const k = rotateWorkerKey(db, t);
      audit.record(db, { action: 'youtube.worker_rotate', target: 'yt-worker', before: { keySet: prev.keySet, rotated: prev.rotated }, after: { keySet: true, rotated: t }, ip: req.ot.ip }, t);
      return k;
    });
    res.json({ ok: true, key, worker: yt.workerView(db, now()) });
  });

  router.post('/youtube/cache/purge', requireSession, (req, res) => {
    const before = yt.cacheView(db);
    const r = withTx(db, () => {
      const out = yt.purgeCache({ db, dataDir, now });
      if (out.ok) audit.record(db, { action: 'youtube.cache_purge', target: 'yt-cache', before: { bytes: before.bytes, files: before.files }, after: { removed: out.removed, bytes: out.bytes }, ip: req.ot.ip }, now());
      return out;
    });
    if (!r.ok) return res.status(409).json({ error: r.error, detail: 'The cache directory (YT_DATA_DIR) is missing or is not a real directory; nothing was removed.' });
    res.json({ ok: true, removed: r.removed, bytes: r.bytes, cache: yt.cacheView(db) });
  });

  router.get('/youtube/jobs', requireSession, (req, res) => {
    res.json({ jobs: yt.recentJobs(db, req.query.limit) });
  });

  router.get('/youtube/codes', requireSession, needSecret, (req, res) => {
    res.json({ codes: codes.list() });
  });

  router.post('/youtube/codes', requireSession, needSecret, (req, res) => {
    const body = plain(req.body) || {};
    const r = withTx(db, () => {
      const out = codes.create({ downloads: body.downloads, label: body.label, expiresAt: body.expiresAt ?? null });
      if (out.ok) audit.record(db, { action: 'youtube.code_create', target: `yt-code:${out.row.id}`, after: out.row, ip: req.ot.ip }, now());
      return out;
    });
    if (!r.ok) return bad(res, 'invalid', r.error);
    res.status(201).json({ ok: true, code: r.code, row: r.row });
  });

  router.patch('/youtube/codes/:id', requireSession, needSecret, (req, res) => {
    const id = idOf(req);
    const body = plain(req.body);
    if (id === null) return res.status(404).json({ error: 'not_found' });
    if (!body || !Object.keys(body).length) return bad(res, 'bad_request', 'Nothing to change.');
    const r = withTx(db, () => {
      const out = codes.update(id, body);
      if (out.ok) audit.record(db, { action: 'youtube.code_update', target: `yt-code:${id}`, before: out.before, after: out.row, ip: req.ot.ip }, now());
      return out;
    });
    if (!r.ok) return r.error === 'not_found' ? res.status(404).json({ error: 'not_found' }) : bad(res, 'invalid', r.error);
    res.json({ ok: true, row: r.row });
  });

  router.delete('/youtube/codes/:id', requireSession, needSecret, (req, res) => {
    const id = idOf(req);
    if (id === null) return res.status(404).json({ error: 'not_found' });
    const r = withTx(db, () => {
      const out = codes.remove(id);
      if (out.ok) audit.record(db, { action: 'youtube.code_delete', target: `yt-code:${id}`, before: out.before, ip: req.ot.ip }, now());
      return out;
    });
    if (!r.ok) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true });
  });

  return router;
}

module.exports = { makeYoutubeRoutes, PROXY_ERRORS };
