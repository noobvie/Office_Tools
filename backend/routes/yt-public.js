'use strict';

// Requester routes of the YouTube server downloads. nginx maps the public prefix /yt-api/ to
// /api/yt/, so the page keeps its base URL; while the switch is off nginx answers every /yt-api/
// path itself with 503 {"status":"error","error":{"code":"server_off"}}. In the backend only the
// routes that start new work (status, code, jobs) check the switch too. job, job/cancel and file
// only follow work that was already accepted, so they stay open on purpose: if the nginx marker
// is missing, a visitor can still follow, cancel (refund) or fetch what they already paid for.
//
//   GET  /api/yt/status  (alias GET /api/yt/)  {status:'ok', engine, available, reason?, codesRequired,
//                                               queue:{length}, limits:{maxHeight, maxDurationMin}}
//   POST /api/yt/code     {code}                {status:'ok', remaining, expiresAt}
//   POST /api/yt/jobs     {url, code?, downloadMode, videoQuality, audioFormat, audioBitrate}
//                         202 {status:'queued', job, remaining} | 200 {status:'ready', job, remaining} (cache hit)
//   GET  /api/yt/job?id=                        {status:'ok', job, remaining?}
//   POST /api/yt/job/cancel {id}                {status:'ok', job, refunded}   (queued jobs only)
//   GET  /api/yt/file?id=   (HEAD too)          the file: X-Accel-Redirect, or streamed when no prefix is set
//
//   job = {id, state, position?, phase?, progress?, filename?, size?, fileUrl?, expiresAt?, error?:{code, message}, refunded?}
//
// Errors are {status:'error', error:{code, message?}}. Job ids travel in query strings and
// bodies only (nginx's access log drops the query); the code travels only in POST bodies.
// POST /jobs checks, in order: switch, code (when codes are required and one was sent), the
// per-visitor limit (20 / 10 min), URL, options, cache, availability (skipped on a cache hit,
// which needs no engine), then caps + charge + insert in one transaction (lib/yt-jobs.js).
// Nothing is charged before that last step. A request with a valid, usable code skips the
// per-visitor limit: a code is already bounded by its download count and maxActivePerCode, and a
// playlist sends one request per video. Requests without a code, or with a bad one, keep it.

const express = require('express');
const { clientIp, rateKey } = require('../lib/client-ip');
const { makeRateLimiter } = require('../lib/rate-limit');
const { asyncRoute } = require('../lib/http-guards');
const { str } = require('../lib/sanitize');
const { validateRequest, normalizeSpec, cacheKey } = require('../lib/yt-options');

const HTML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function fail(res, status, code, message) {
  res.status(status).set('Cache-Control', 'no-store').json({ status: 'error', error: message ? { code, message } : { code } });
}

/** A file-route error: the browser navigated here, so it gets a page unless it asked for JSON. */
function fileError(req, res, status, code, message) {
  if (/application\/json/i.test(String(req.headers.accept || ''))) return fail(res, status, code, message);
  const safe = String(message).replace(/[&<>"']/g, c => HTML_ESC[c]);
  res.status(status).set('Cache-Control', 'no-store').type('html').send(`<!doctype html>
<html><head><meta charset="utf-8"><title>Download unavailable</title>
<meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
             background:#0f1115;color:#e5e7eb;font:15px/1.55 system-ui,sans-serif;padding:1.5rem">
  <div style="max-width:36rem;background:#171a21;border:1px solid #2a2f3a;border-radius:12px;padding:1.5rem">
    <h1 style="margin:0 0 .6rem;font-size:1.15rem">Download unavailable</h1>
    <p style="margin:0;color:#9ca3af">${safe}</p>
  </div>
</body></html>`);
}

/** ctx = { jobs, codes, files, getSettings, isSwitchOn, whoKeyOf, vps } or null (answers 503 not_configured). */
function makeYtPublicRoutes(ctx, { perVisitor = 20, windowMs = 600_000, now = Date.now } = {}) {
  const router = express.Router();
  const submitRL = makeRateLimiter({ windowMs, max: perVisitor, now });
  const need = (req, res, next) => (ctx ? next() : fail(res, 503, 'not_configured'));
  const switchOn = (req, res, next) => (ctx.isSwitchOn() ? next() : fail(res, 503, 'server_off'));

  async function availability(s) {
    if (s.engine === 'home') return ctx.jobs.workerOnline() ? { available: true } : { available: false, reason: 'worker_offline' };
    return (await ctx.vps.healthy()) ? { available: true } : { available: false, reason: 'engine_down' };
  }

  const status = asyncRoute(async (req, res) => {
    const s = ctx.getSettings();
    const a = await availability(s);
    res.set('Cache-Control', 'no-store').json({
      status: 'ok', engine: s.engine, available: a.available, ...(a.reason ? { reason: a.reason } : {}),
      codesRequired: s.codesRequired, queue: { length: ctx.jobs.counts().queued },
      limits: { maxHeight: s.maxHeight, maxDurationMin: s.maxDurationMin },
    });
  });
  router.get('/api/yt/', need, switchOn, status);
  router.get('/api/yt/status', need, switchOn, status);

  router.post('/api/yt/code', need, switchOn, (req, res) => {
    const c = ctx.codes.check(req.body?.code, clientIp(req));
    if (!c.ok) return fail(res, c.status, c.code);
    res.set('Cache-Control', 'no-store').json({ status: 'ok', remaining: c.remaining, expiresAt: c.expiresAt });
  });

  router.post('/api/yt/jobs', need, switchOn, asyncRoute(async (req, res) => {
    const ip = clientIp(req);
    const s = ctx.getSettings();
    const sentCode = typeof req.body?.code === 'string' && req.body.code.trim() ? req.body.code : null;
    const c = s.codesRequired && sentCode ? ctx.codes.check(sentCode, ip) : null;
    if (!c?.ok && !submitRL.allow(`ytjob:${rateKey(ip)}`)) return fail(res, 429, 'rate_limit');
    const v = validateRequest(req.body);
    if (v.error) return fail(res, 400, v.error);
    const spec = normalizeSpec(v.options, s.maxHeight);
    const key = cacheKey(v.videoId, spec);
    const cached = ctx.files.lookup(key, s.cacheMaxAgeDays * 86_400_000);
    if (!cached) {
      const a = await availability(s);
      if (!a.available) return fail(res, 503, a.reason);
    }
    let codeId = null;
    if (s.codesRequired) {
      if (!c) return fail(res, 403, 'code_required');
      if (!c.ok) return fail(res, c.status, c.code);
      codeId = c.row.id;
    }
    const r = ctx.jobs.submit({ codeId, whoKey: ctx.whoKeyOf(ip), videoId: v.videoId, spec, cacheKey: key, cached });
    if (!r.ok) return fail(res, r.status, r.code);
    const remaining = codeId !== null ? ctx.codes.remainingOf(codeId) : null;
    res.status(cached ? 200 : 202).set('Cache-Control', 'no-store')
      .json({ status: cached ? 'ready' : 'queued', job: ctx.jobs.view(r.row), remaining });
  }));

  router.get('/api/yt/job', need, (req, res) => {
    const row = ctx.jobs.get(str(req.query.id));
    if (!row) return fail(res, 404, 'not_found');
    const out = { status: 'ok', job: ctx.jobs.view(row) };
    if (row.code_id !== null) out.remaining = ctx.codes.remainingOf(row.code_id);
    res.set('Cache-Control', 'no-store').json(out);
  });

  router.post('/api/yt/job/cancel', need, (req, res) => {
    const r = ctx.jobs.cancel(str(req.body?.id));
    if (!r.ok) return fail(res, r.status, r.code);
    res.set('Cache-Control', 'no-store').json({ status: 'ok', job: ctx.jobs.view(r.row), refunded: r.refunded });
  });

  router.get('/api/yt/file', need, (req, res) => {
    const row = ctx.jobs.get(str(req.query.id));
    if (!row) return fileError(req, res, 404, 'not_found', 'This download link is unknown.');
    if (row.state === 'expired' || (row.state === 'ready' && row.expires <= now())) {
      return fileError(req, res, 410, 'expired', 'This download link has expired. Start the download again.');
    }
    if (row.state !== 'ready') return fileError(req, res, 409, 'not_ready', 'This file is not ready.');
    if (!ctx.files.lookup(row.cache_key, Infinity)) return fileError(req, res, 410, 'gone', 'This file is no longer on the server. Start the download again.');
    ctx.files.serve(req, res, { key: row.cache_key, ext: row.ext, title: row.title });
  });

  return router;
}

module.exports = { makeYtPublicRoutes, fail };
