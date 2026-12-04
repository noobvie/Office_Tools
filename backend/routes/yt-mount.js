'use strict';

// Builds the YouTube server downloads (codes, job queue, worker routes, file cache, the in-process
// yt-server engine) and returns ONE router for office-tools-server.js to mount after the tool gate:
//
//   app.use(mountYt({ db, env: process.env }));
//
// Environment:
//   YT_SECRET          ≥ 32 bytes. Keys the code hashes, the visitor keys and the proxy encryption.
//                      Missing or short: every /api/yt/* route answers 503 not_configured.
//   YT_DATA_DIR        cache root (files/ + staging/), default /opt/office-tools/data/yt-cache.
//                      Unusable (not a real directory): 503 not_configured too.
//   YT_ACCEL_PREFIX    nginx internal location for finished files (deploy writes /_ot_yt_files/);
//                      empty = this process streams the file itself.
//   YT_SERVER_PORT     yt-server's loopback port (default 9000), used only by the vps engine.
//   YT_ENGINE_SECRET   sent to yt-server as X-OT-Engine; without it the vps engine reads as down.
//
// The returned router carries .yt (the wired parts, for tests) and .stopYt() (clears the timers).

const crypto = require('crypto');
const express = require('express');
const { rateKey } = require('../lib/client-ip');
const { makeYtDownloadReader } = require('../lib/yt-download-switch');
const settings = require('../lib/yt-settings');
const { makeYtCodes } = require('../lib/yt-codes');
const { makeYtFiles } = require('../lib/yt-files');
const { makeYtJobs } = require('../lib/yt-jobs');
const { makeWorkerAuth } = require('../lib/yt-worker-auth');
const { makeVpsEngine } = require('../lib/yt-engine-vps');
const { makeYtPublicRoutes } = require('./yt-public');
const { makeYtWorkerRoutes } = require('./yt-worker');

const DEFAULT_DATA_DIR = '/opt/office-tools/data/yt-cache';
const ACCEL_RE = /^\/[A-Za-z0-9_/-]*\/$/;

function buildYt({ db, env, now, fetchImpl, freeBytes, log, vpsOpts = {} }) {
  const secret = String(env.YT_SECRET || '');
  if (Buffer.byteLength(secret, 'utf8') < settings.MIN_SECRET_BYTES) {
    log.warn('[yt] YT_SECRET is missing or short: the YouTube download API answers 503 not_configured');
    return null;
  }
  const accel = String(env.YT_ACCEL_PREFIX || '');
  const files = makeYtFiles({
    dataDir: env.YT_DATA_DIR || DEFAULT_DATA_DIR, db, now, log,
    accelPrefix: ACCEL_RE.test(accel) ? accel : '', ...(freeBytes ? { freeBytes } : {}),
  });
  if (!files.init()) {
    log.warn('[yt] the cache directory is unusable: the YouTube download API answers 503 not_configured');
    return null;
  }
  const getSettings = () => settings.readEngineSettings(db);
  const switchReader = makeYtDownloadReader(db);
  const isSwitchOn = () => switchReader.get().enabled;
  const getProxy = () => settings.readProxy(db, secret);
  const scrub = s => settings.scrubSecrets(s, settings.proxySecrets(getProxy()));
  const whoKeyBytes = settings.deriveKey(secret, 'yt-who');
  const whoKeyOf = ip => crypto.createHmac('sha256', whoKeyBytes).update(rateKey(ip)).digest('hex');

  const codes = makeYtCodes({ db, secret, now });
  const jobs = makeYtJobs({ db, codes, files, getSettings, now, scrub });
  const auth = makeWorkerAuth({ db, now });
  const port = parseInt(env.YT_SERVER_PORT, 10) || 9000;
  const engineSecret = String(env.YT_ENGINE_SECRET || '');
  const vps = makeVpsEngine({
    jobs, getSettings, isSwitchOn, getProxy, now, log, ...(fetchImpl ? { fetchImpl } : {}),
    base: `http://127.0.0.1:${port}`, secret: engineSecret, ...vpsOpts,
  });
  if (!engineSecret) vps.healthy = async () => false;
  return { codes, jobs, files, auth, vps, getSettings, isSwitchOn, whoKeyOf, getProxy };
}

function mountYt({ db, env = process.env, now = Date.now, fetchImpl, freeBytes, log = console, startTimers = true, sweepMs = 15_000, claimWaitMs, publicOpts = {}, vpsOpts }) {
  const ctx = buildYt({ db, env, now, fetchImpl, freeBytes, log, vpsOpts });
  const router = express.Router();
  router.use(makeYtPublicRoutes(ctx, { now, ...publicOpts }));
  router.use(makeYtWorkerRoutes(ctx, claimWaitMs ? { claimWaitMs } : {}));
  let sweepTimer = null;
  if (ctx && startTimers) {
    sweepTimer = setInterval(() => {
      try { ctx.jobs.sweep(); } catch (e) { log.error('[yt] sweep failed:', e?.message); }
    }, sweepMs);
    sweepTimer.unref?.();
    ctx.vps.start();
  }
  router.yt = ctx;
  router.stopYt = () => { clearInterval(sweepTimer); ctx?.vps.stop(); };
  return router;
}

module.exports = { mountYt, buildYt, DEFAULT_DATA_DIR };
