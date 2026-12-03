'use strict';

// Routes the home worker calls (public /yt-api/worker/* → /api/yt/worker/*). The worker never
// accepts connections; it pulls. Every route needs `Authorization: Bearer otw_…`
// (lib/yt-worker-auth.js: 401 bad_key; the right key always passes, and 429 rate_limit answers
// wrong keys after 20 an hour) and refreshes the worker's last-seen time and last address.
// POST bodies carry protocol: 1; any other value → 426 upgrade_required. A job is bound by
// {id, lease}; a stale lease → 409 lease_lost.
//
//   POST claim        {protocol, version, ytdlp, ffmpeg, deno}
//                     200 {job:{id, lease, url, spec, limits:{maxDurationS, maxFilesize, maxRuntimeMs}, chunkSize}} | 204
//                     long-poll up to 25 s; 204 at once while the engine is not 'home' or the switch is off
//   POST heartbeat    {protocol, id, lease, phase, progress}             → {ok, cancel}
//   POST upload/init  {protocol, id, lease, size, sha256, ext, title, durationS}
//                                                                         → {chunkSize, chunks, received}
//                     idempotent; 413 too_large, 507 disk_full (both end the job, refunded), 400 bad_ext,
//                     409 busy while the job is being finished
//   PUT  chunk?id=&lease=&i=   raw body, header X-Chunk-Sha256            → {received}
//                     400 bad_index | bad_length | hash_mismatch; resending a received index is allowed;
//                     409 busy (another chunk of this job is in flight, or the job is being finished);
//                     409 restart_upload (the staging file is gone after a restart: call upload/init again)
//   POST complete     {protocol, id, lease}                               → 200 {ok} | 202 {ok, pending}
//                     422 incomplete | size_mismatch | hash_mismatch | bad_type (the job fails, refunded);
//                     409 restart_upload. 202 = still verifying after ~20 s: call complete again
//                     (it answers the stored outcome once there is one).
//   POST fail         {protocol, id, lease, code, message}                → {ok}   (409 busy while finishing)
//   GET  ping                                                             → {ok, engine}
//
// A refusal on the chunk route reads (and drops) the request body before it answers, so the
// client sees the answer instead of a reset connection; only a body over HARD_CAP is cut short.
// One chunk per job is read at a time, so a key holder cannot pile up parallel buffered bodies.
//
// These routes are not behind the yt-download switch in nginx (an upload in flight may finish)
// and are shared infrastructure for the tool-state gate (a paused tool must not strand an upload).

const express = require('express');
const { asyncRoute } = require('../lib/http-guards');
const { clientIp } = require('../lib/client-ip');
const { str } = require('../lib/sanitize');
const { fail } = require('./yt-public');

// The largest chunk the settings allow (chunkMiB ≤ 64) plus slack. A body past this is abuse:
// the answer goes out at once and the connection is closed instead of drained.
const HARD_CAP = 64 * 1024 * 1024 + 64 * 1024;

/**
 * Reads the body. → { buf } when it is at most `max` bytes; { over: true, drained: true } when
 * it was longer and was read to its end (dropped); { over: true, drained: false } when it went
 * past `hardCap` (reading stopped). Rejects when the client goes away mid-body.
 */
function readBody(req, max, hardCap = HARD_CAP) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0, over = false, settled = false;
    const settle = (fn, v) => {
      if (settled) return;
      settled = true;
      req.off('data', onData); req.off('end', onEnd); req.off('error', onError); req.off('close', onClose);
      fn(v);
    };
    function onData(d) {
      size += d.length;
      if (size > hardCap) { parts.length = 0; settle(resolve, { over: true, drained: false }); return; }
      if (over) return;
      if (size > max) { over = true; parts.length = 0; return; }
      parts.push(d);
    }
    function onEnd() { settle(resolve, over ? { over: true, drained: true } : { buf: Buffer.concat(parts) }); }
    function onError(e) { settle(reject, e); }
    function onClose() { if (!req.complete) settle(reject, new Error('the client went away')); }
    if (req.complete) { resolve({ buf: Buffer.alloc(0) }); return; }
    req.on('data', onData); req.on('end', onEnd); req.on('error', onError); req.on('close', onClose);
  });
}

/** Answers an error after the body has been read and dropped (see the header). */
async function refuse(req, res, status, code) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > HARD_CAP) {
    res.set('Connection', 'close');
    return fail(res, status, code);
  }
  let r;
  try { r = await readBody(req, 0); } catch { return res.destroy(); }
  if (r.over && !r.drained) res.set('Connection', 'close');
  return fail(res, status, code);
}

const send = (res, r, body) => (r.ok ? res.set('Cache-Control', 'no-store').json(body(r)) : fail(res, r.status, r.code));

/** ctx = { jobs, auth, getSettings, isSwitchOn } or null (answers 503 not_configured). */
function makeYtWorkerRoutes(ctx, { claimWaitMs = 25_000 } = {}) {
  const router = express.Router();
  const inflight = new Set();          // job ids with a chunk body being read right now
  const need = (req, res, next) => (ctx ? next() : fail(res, 503, 'not_configured'));
  const authed = (req, res, next) => {
    const v = ctx.auth.verify(req);
    if (!v.ok) return fail(res, v.status, v.code);
    ctx.auth.touch(undefined, clientIp(req));
    next();
  };
  // The chunk route reads its own body: its refusals must drain it first (see refuse()).
  const authedRaw = (req, res, next) => {
    const v = ctx.auth.verify(req);
    if (!v.ok) return refuse(req, res, v.status, v.code);
    ctx.auth.touch(undefined, clientIp(req));
    next();
  };
  const proto = (req, res, next) => (req.body?.protocol === 1 ? next() : fail(res, 426, 'upgrade_required'));
  const pre = [need, authed];

  router.post('/api/yt/worker/claim', ...pre, proto, asyncRoute(async (req, res) => {
    ctx.auth.touch(req.body);
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const deadline = Date.now() + claimWaitMs;
    for (;;) {
      if (!ctx.isSwitchOn() || ctx.getSettings().engine !== 'home') return res.status(204).end();
      if (ac.signal.aborted) return undefined;
      const c = ctx.jobs.claim('home');
      if (c) {
        return res.set('Cache-Control', 'no-store').json({
          job: { id: c.id, lease: c.lease, url: c.url, spec: c.spec, limits: c.limits, chunkSize: c.chunkSize },
        });
      }
      const left = deadline - Date.now();
      if (left <= 0) return res.status(204).end();
      await ctx.jobs.waitForQueued(left, ac.signal);
    }
  }));

  router.post('/api/yt/worker/heartbeat', ...pre, proto, (req, res) => {
    const b = req.body;
    const r = ctx.jobs.heartbeat(str(b.id), str(b.lease), { phase: b.phase, progress: typeof b.progress === 'number' ? b.progress : undefined });
    send(res, r, x => ({ ok: true, cancel: x.cancel }));
  });

  router.post('/api/yt/worker/upload/init', ...pre, proto, (req, res) => {
    const b = req.body;
    const r = ctx.jobs.uploadInit(str(b.id), str(b.lease), {
      size: b.size, sha256: typeof b.sha256 === 'string' ? b.sha256.toLowerCase() : '', ext: b.ext,
      title: typeof b.title === 'string' ? b.title : '', durationS: typeof b.durationS === 'number' ? b.durationS : undefined,
    });
    send(res, r, x => ({ chunkSize: x.chunkSize, chunks: x.chunks, received: x.received }));
  });

  router.put('/api/yt/worker/chunk', need, authedRaw, asyncRoute(async (req, res) => {
    const id = str(req.query.id), lease = str(req.query.lease);
    const i = /^\d{1,7}$/.test(str(req.query.i)) ? Number(req.query.i) : -1;
    const u = ctx.jobs.uploadFor(id, lease);
    if (!u.ok) return refuse(req, res, u.status, u.code);
    if (inflight.has(id)) return refuse(req, res, 409, 'busy');
    const want = ctx.jobs.chunkLength(u.upload, i);
    if (want === null) return refuse(req, res, 400, 'bad_index');
    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) !== want) return refuse(req, res, 400, 'bad_length');
    inflight.add(id);
    try {
      let body;
      try { body = await readBody(req, want); } catch { return res.destroy(); }
      if (body.over) {
        if (!body.drained) res.set('Connection', 'close');
        return fail(res, 400, 'bad_length');
      }
      const r = ctx.jobs.uploadChunk(id, lease, i, body.buf, str(req.headers['x-chunk-sha256']));
      return send(res, r, x => ({ received: x.received }));
    } finally {
      inflight.delete(id);
    }
  }));

  router.post('/api/yt/worker/complete', ...pre, proto, asyncRoute(async (req, res) => {
    const r = await ctx.jobs.uploadComplete(str(req.body.id), str(req.body.lease));
    if (r.ok && r.pending) return res.status(202).set('Cache-Control', 'no-store').json({ ok: true, pending: true });
    send(res, r, () => ({ ok: true }));
  }));

  router.post('/api/yt/worker/fail', ...pre, proto, (req, res) => {
    const b = req.body;
    const r = ctx.jobs.fail(str(b.id), str(b.lease), str(b.code), typeof b.message === 'string' ? b.message.slice(0, 2000) : '');
    send(res, r, () => ({ ok: true }));
  });

  router.get('/api/yt/worker/ping', ...pre, (req, res) => {
    res.set('Cache-Control', 'no-store').json({ ok: true, engine: ctx.getSettings().engine });
  });

  return router;
}

module.exports = { makeYtWorkerRoutes, readBody, HARD_CAP };
