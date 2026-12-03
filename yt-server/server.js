/**
 * yt-server — the VPS download engine of the YouTube Downloader.
 *
 * The backend (backend/, port 3001) owns everything a visitor touches: download codes, the
 * job queue, the cache, /yt-api/. When the operator picks the "vps" engine, the backend
 * pushes each job here over 127.0.0.1 and fetches the finished file. nginx never proxies to
 * this server, and every route except /health answers 404 unless the request carries the
 * shared engine secret, so nothing reaches yt-dlp without passing the backend's codes,
 * limits and caps first.
 *
 * ═══════════════════════════════════════════════════════════════════
 *  PREREQUISITES  (deploy.sh installs all of them)
 * ═══════════════════════════════════════════════════════════════════
 *  Node.js 18+ · yt-dlp with yt-dlp-ejs and a JS runtime (pip "yt-dlp[default,deno]",
 *  nightly) · ffmpeg (mp3 conversion, merging separate video + audio) · the bgutil
 *  PO-token provider (office-tools-pot), which the yt-dlp plugin finds by itself.
 *
 * ═══════════════════════════════════════════════════════════════════
 *  ENVIRONMENT  (yt-server/.env; only YT_ENGINE_SECRET is required)
 * ═══════════════════════════════════════════════════════════════════
 *   YT_ENGINE_SECRET     shared with the backend (deploy copies the backend's value here);
 *                        sent as the X-OT-Engine header. Unset or shorter than 32
 *                        characters → the internal API is off (every route 404).
 *   PORT / HOST          listen address (default 9000 / 127.0.0.1)
 *   YTDLP / FFMPEG       binaries (default "yt-dlp" / "ffmpeg")
 *   TEMP_DIR             work directory (default: OS temp dir; systemd gives the unit a
 *                        private /tmp). Files named ytdl-<32 hex>* there belong to this
 *                        server and are removed at start-up.
 *   MAX_CONCURRENT       jobs at once (default 2; 0 = no limit). Over it → 503 server_busy.
 *   JOB_TTL_MS           how long a settled job waits for the backend (default 30 min)
 *   YTDLP_INFO_TIMEOUT_MS  metadata lookup limit (default 90 s)
 *   Fallbacks when a job carries no limits of its own:
 *   YTDLP_MAX_RUNTIME_MS (30 min) · MAX_DURATION_S (4 h; 0 = none) · MAX_FILESIZE ("4G")
 *   MAX_QUALITY          optional height ceiling on top of the job's own (default: none — the
 *                        backend's maxHeight setting is the one cap, and the cache key is built
 *                        from it, so a second cap here would store the wrong resolution)
 *   YTDLP_PLAYER_CLIENT  emergency player-client override; leave EMPTY (the PO-token plugin
 *                        needs yt-dlp's own defaults)
 *   YTDLP_JS_RUNTIMES    fallback JS runtime as RUNTIME[:PATH] (default: this Node; "none")
 *   POT_PROVIDER_URL     PO-token provider, for /health only (default http://127.0.0.1:4416)
 *
 * ═══════════════════════════════════════════════════════════════════
 *  API  (header X-OT-Engine: <YT_ENGINE_SECRET>; without it every route is a 404)
 * ═══════════════════════════════════════════════════════════════════
 *  POST   /internal/jobs        {id, url, spec, limits?, proxy?}
 *           id      32 lowercase hex, chosen by the backend
 *           url     a single YouTube video; re-checked here (url-guard) and rebuilt
 *           spec    {mode:'video',height} | {mode:'audio',format:'mp3',bitrate} |
 *                   {mode:'audio',format:'m4a'}   (ytdlp-core validateSpec)
 *           limits  {maxDurationS, maxFilesize, maxRuntimeMs}
 *           proxy   http(s)/socks5(h) URL; handed to yt-dlp in a 0600 config file that
 *                   is deleted when the job's processes end; never echoed or logged
 *         → 202 {id, state, phase, progress, …}  (same id again → 202, same job)
 *           400 invalid_id | invalid_url | unsupported_host | unsupported_url |
 *               invalid_spec | invalid_proxy ;  503 server_busy
 *  GET    /internal/jobs/:id    → {state:'running'|'ready'|'failed', phase, progress, size,
 *                                  ext, title, durationS, error?:{code, message}}
 *  GET    /internal/jobs/:id/file   the finished file (409 not_ready before that)
 *  DELETE /internal/jobs/:id    kills a running job, deletes its files, forgets it
 *  GET    /health               {ok, ytdlp, ffmpeg, pot} — also without the header, from
 *                               loopback only; computed at most once a minute
 *  Error codes of a failed job: video_refused, youtube_blocked, video_unavailable,
 *  too_large, timeout, tool_missing, ytdlp_error, cancelled.
 */

'use strict';

const express   = require('express');
const { spawn } = require('child_process');
const path      = require('path');
const crypto    = require('crypto');
const fs        = require('fs');
const os        = require('os');
const { checkVideoUrl } = require('./url-guard');
const core = require('./ytdlp-core');

const IS_WIN = process.platform === 'win32';
const JOB_ID_RE = /^[0-9a-f]{32}$/;
// A -j dump for one video is a few hundred KB to ~2 MB (format and caption lists); far
// beyond that is not one video, and buffering it unbounded costs memory.
const INFO_MAX_BYTES  = 16 * 1024 * 1024;
const HEALTH_CACHE_MS = 60 * 1000;
const MAX_RUNTIME_CAP_MS = 6 * 60 * 60 * 1000;

/* ── Config ─────────────────────────────────────────────────── */
// Non-negative integer from the environment; unset, empty or unparsable → the default.
function intEnv(env, name, def) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return def;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) {
    console.warn(`[config] ${name}="${raw}" is not a non-negative integer - using ${def}`);
    return def;
  }
  return n;
}

/* Optional operator height ceiling. Unset, "", "max", "none" or "0" = no cap of its own (the
   backend caps the spec before it builds the cache key). A typo in an explicit value must not
   fail open or give a nonsense cap: parseInt('1o80') is 1, which would filter every format
   away, so anything below the smallest real height falls back to 1080. */
function qualityCap(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s === 'max' || s === 'none' || s === '0') return 0;
  const n = parseInt(s, 10);
  if (!Number.isFinite(n) || n < 144) {
    console.warn(`[config] MAX_QUALITY="${raw}" is not a usable height - using 1080`);
    return 1080;
  }
  return n;
}

function configFromEnv(env = process.env) {
  return {
    engineSecret:  env.YT_ENGINE_SECRET || '',
    ytdlp:         env.YTDLP  || 'yt-dlp',
    ytdlpPrefixArgs: [],
    ffmpeg:        env.FFMPEG || 'ffmpeg',
    tempDir:       env.TEMP_DIR || os.tmpdir(),
    maxConcurrent: intEnv(env, 'MAX_CONCURRENT', 2),
    jobTtlMs:      intEnv(env, 'JOB_TTL_MS', 30 * 60 * 1000) || 30 * 60 * 1000,
    infoTimeoutMs: intEnv(env, 'YTDLP_INFO_TIMEOUT_MS', 90 * 1000) || 90 * 1000,
    maxRuntimeMs:  intEnv(env, 'YTDLP_MAX_RUNTIME_MS', 30 * 60 * 1000) || 30 * 60 * 1000,
    maxDurationS:  intEnv(env, 'MAX_DURATION_S', 4 * 60 * 60),
    maxFilesize:   core.parseFilesizeLimit(env.MAX_FILESIZE),
    heightCap:     qualityCap(env.MAX_QUALITY),
    playerClient:  env.YTDLP_PLAYER_CLIENT || '',
    runtimeArgs:   core.jsRuntimeArgs(env.YTDLP_JS_RUNTIMES, process.execPath),
    potUrl:        env.POT_PROVIDER_URL || 'http://127.0.0.1:4416',
  };
}

/* ── Temp files ─────────────────────────────────────────────── */
// Files this server owns: ytdl-<32 hex job id>, then anything yt-dlp adds (.mp4, .part,
// .f137.mp4, .ytdl, .temp.mp4 …) and the job's .proxy.conf. With a jobId, only that job's.
const TEMP_NAME_RE = /^ytdl-([0-9a-f]{32})(?![0-9a-f])/;
function isJobTempFile(name, jobId) {
  const m = TEMP_NAME_RE.exec(String(name));
  if (!m) return false;
  if (jobId === undefined) return true;
  return JOB_ID_RE.test(jobId) && m[1] === jobId;
}

function removeTempFiles(dir, jobId) {
  fs.readdir(dir, (err, names) => {
    if (err) return;
    for (const name of names) {
      if (isJobTempFile(name, jobId)) fs.unlink(path.join(dir, name), () => {});
    }
  });
}

/* ── Child processes ─────────────────────────────────────────── */
// On Linux every tool runs in its own process group so a kill also reaches the ffmpeg
// that yt-dlp starts. Windows has no process groups; there the direct child is killed.
function killTree(proc) {
  if (!proc) return;
  if (!IS_WIN && proc.pid) {
    try { process.kill(-proc.pid, 'SIGKILL'); return; } catch { /* fall through */ }
  }
  try { proc.kill('SIGKILL'); } catch { /* already gone */ }
}

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest(); }

function isLoopback(addr) {
  const a = String(addr || '');
  return a === '::1' || a.startsWith('127.') || a.startsWith('::ffff:127.');
}

function jsonError(res, status, code) {
  return res.status(status).json({ status: 'error', error: { code } });
}

function cleanTitle(t) {
  if (typeof t !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return t.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 200);
}

/* ══════════════════════════════════════════════════════════════
   createApp(cfg) — the express app plus its job engine.
   cfg: configFromEnv() output; tests inject ytdlp + ytdlpPrefixArgs (a fake yt-dlp run by
   node) and their own tempDir. app.ytEngine = { jobs, shutdown() }.
══════════════════════════════════════════════════════════════ */
function createApp(cfgIn = {}) {
  const cfg = { ...configFromEnv({}), ...cfgIn };
  const secretHash = typeof cfg.engineSecret === 'string' && cfg.engineSecret.length >= 32
    ? sha256(cfg.engineSecret) : null;
  const jobs = new Map();
  let activeSlots = 0;

  function spawnTool(args) {
    return spawn(cfg.ytdlp, [...(cfg.ytdlpPrefixArgs || []), ...args], { detached: !IS_WIN, windowsHide: true });
  }

  /* ── Job lifecycle ── */
  function view(job) {
    const v = {
      id: job.id, state: job.state, phase: job.phase, progress: job.progress,
      size: job.size, ext: job.ext, title: job.title, durationS: job.durationS,
    };
    if (job.error) v.error = job.error;
    return v;
  }

  function settle(job) {
    job.phase = null;
    job.expires = Date.now() + cfg.jobTtlMs;
    clearTimeout(job.runTimer);
  }

  function fail(job, code, message) {
    if (job.cancelled || job.state !== 'running') return;
    const msg = core.scrubSecrets(core.scrubPaths(message || code), job.secrets).slice(0, 300);
    job.state = 'failed';
    job.error = { code, message: msg };
    settle(job);
    removeTempFiles(cfg.tempDir, job.id);
  }

  function ready(job, size) {
    if (job.cancelled || job.state !== 'running') return;
    job.state = 'ready';
    job.progress = 100;
    job.size = size;
    settle(job);
  }

  // Drop a job and its files (deleted by the backend, or expired).
  function forget(job) {
    job.cancelled = true;
    if (job.proc) killTree(job.proc);
    clearTimeout(job.runTimer);
    removeTempFiles(cfg.tempDir, job.id);
    if (jobs.get(job.id) === job) jobs.delete(job.id);
  }

  // Run one yt-dlp process for `job`. Resolves { code, out, err, killed, spawnError }.
  // stdout lines go to onLine; the tails of both streams are kept for the error message.
  function runTool(job, args, { onStdout, timeoutMs } = {}) {
    return new Promise(resolve => {
      let proc;
      try { proc = spawnTool(args); } catch (e) { return resolve({ spawnError: e }); }
      job.proc = proc;
      let err = '', done = false, timer = null, timedOut = false;
      const finish = r => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (job.proc === proc) job.proc = null;
        resolve({ ...r, err, timedOut });
      };
      if (timeoutMs) timer = setTimeout(() => { timedOut = true; killTree(proc); }, timeoutMs);
      proc.stdout.on('data', d => { if (onStdout && onStdout(d) === false) killTree(proc); });
      proc.stderr.on('data', d => { err = (err + d).slice(-8192); });
      proc.on('close', code => finish({ code }));
      proc.on('error', e => finish({ spawnError: e }));
    });
  }

  function lastErrorLine(text) {
    return String(text).trim().split(/\r?\n/).map(l => l.trim())
      .filter(l => l && !l.startsWith('[download]')).pop() || '';
  }

  function failFromTool(job, r, fallback) {
    if (job.killReason) return fail(job, job.killCode || 'timeout', job.killReason);
    if (r.spawnError) return fail(job, 'tool_missing', 'yt-dlp could not be started on the server.');
    const line = lastErrorLine(r.err) || fallback;
    const code = core.classifyYtdlpError(line);
    // YouTube's bot-check text names login workarounds this server does not use.
    if (code === 'youtube_blocked') return fail(job, code, 'YouTube refused this server (bot check). Try again later.');
    return fail(job, code, line);
  }

  async function lookupInfo(job) {
    const chunks = [];
    let len = 0, overflow = false;
    const r = await runTool(job, core.buildInfoArgs(job.url, {
      runtimeArgs: cfg.runtimeArgs, configFile: job.configFile, playerClient: cfg.playerClient,
    }), {
      timeoutMs: cfg.infoTimeoutMs,
      onStdout: d => {
        len += d.length;
        if (len > INFO_MAX_BYTES) { overflow = true; return false; }
        chunks.push(d);
        return true;
      },
    });
    if (job.killReason || r.spawnError) { failFromTool(job, r); return null; }
    if (r.timedOut) { fail(job, 'timeout', 'Reading the video information timed out - try again in a moment.'); return null; }
    if (overflow) { fail(job, 'ytdlp_error', 'yt-dlp returned more video information than expected for one video.'); return null; }
    if (r.code !== 0) { failFromTool(job, r, `yt-dlp exited with code ${r.code}`); return null; }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
      fail(job, 'ytdlp_error', 'Could not parse yt-dlp JSON output');
      return null;
    }
  }

  async function download(job) {
    let outTail = '', partial = '';
    const r = await runTool(job, core.buildDownloadArgs(job.spec, job.outPath, job.limits, {
      url: job.url, ffmpeg: cfg.ffmpeg, runtimeArgs: cfg.runtimeArgs,
      configFile: job.configFile, playerClient: cfg.playerClient,
    }), {
      onStdout: d => {
        const text = partial + d.toString('utf8');
        outTail = (outTail + d).slice(-4096);
        const lines = text.split(/[\r\n]/);
        partial = lines.pop();
        for (const line of lines) {
          const p = core.parseProgress(line);
          if (!p) continue;
          job.phase = p.phase;
          if (p.progress !== undefined) job.progress = p.progress;
        }
        return true;
      },
    });
    if (job.cancelled) return;
    if (job.killReason || r.spawnError) return failFromTool(job, r);
    if (r.code === 0) {
      let st = null;
      try { st = fs.statSync(job.outPath); } catch { /* not produced */ }
      if (st && st.isFile()) return ready(job, st.size);
    }
    if (/max-filesize/i.test(outTail + r.err)) {
      const lim = core.normalizeFilesize(job.limits.maxFilesize);
      return fail(job, 'too_large', `This file is larger than this server's limit${lim ? ` of ${lim}B` : ''}.`);
    }
    return failFromTool(job, r, `yt-dlp exited with code ${r.code}`);
  }

  // The proxy goes to yt-dlp in a config file only the service user can read, created
  // exclusively (wx) so an existing file or link is never written through.
  function writeProxyConfig(job) {
    const p = path.join(cfg.tempDir, `ytdl-${job.id}.proxy.conf`);
    fs.writeFileSync(p, `--proxy ${job.proxy}\n`, { mode: 0o600, flag: 'wx' });
    return p;
  }

  async function runJob(job, release) {
    try {
      if (job.proxy) {
        try { job.configFile = writeProxyConfig(job); } catch {
          return fail(job, 'ytdlp_error', 'The proxy setting could not be prepared on the server.');
        }
      }
      const info = await lookupInfo(job);
      if (!info || job.cancelled || job.state !== 'running') return;
      const refusal = core.infoRefusal(info, job.limits.maxDurationS);
      if (refusal) return fail(job, 'video_refused', refusal);
      job.title = cleanTitle(info.title) || 'download';
      job.durationS = typeof info.duration === 'number' ? Math.round(info.duration) : null;
      job.phase = 'download';
      job.progress = 0;
      await download(job);
    } catch (e) {
      fail(job, 'ytdlp_error', (e && e.message) || 'internal error');
    } finally {
      if (job.configFile) fs.unlink(job.configFile, () => {});
      job.configFile = null;
      job.proxy = null;
      release();
    }
  }

  function normalizeLimits(raw) {
    const l = raw && typeof raw === 'object' ? raw : {};
    const maxDurationS = Number.isInteger(l.maxDurationS) && l.maxDurationS >= 0 ? l.maxDurationS : cfg.maxDurationS;
    const maxRuntimeMs = Number.isInteger(l.maxRuntimeMs) && l.maxRuntimeMs > 0
      ? Math.min(l.maxRuntimeMs, MAX_RUNTIME_CAP_MS) : cfg.maxRuntimeMs;
    const maxFilesize = l.maxFilesize !== undefined ? core.normalizeFilesize(l.maxFilesize, cfg.maxFilesize) : cfg.maxFilesize;
    return { maxDurationS, maxRuntimeMs, maxFilesize };
  }

  function capSpec(spec) {
    if (spec.mode !== 'video' || !cfg.heightCap) return spec;
    return { ...spec, height: spec.height ? Math.min(spec.height, cfg.heightCap) : cfg.heightCap };
  }

  /* ── Health ── */
  function probe(args, onClose) {
    return new Promise(resolve => {
      let out = '', proc, settled = false, timer = null;
      const done = v => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
      try { proc = spawn(args[0], args.slice(1), { detached: !IS_WIN, windowsHide: true }); } catch { return resolve(onClose(null, '')); }
      timer = setTimeout(() => { killTree(proc); done(onClose(null, '')); }, 10_000);
      proc.stdout.on('data', d => { out = (out + d).slice(0, 4096); });
      proc.stderr.on('data', () => {});
      proc.on('close', code => done(onClose(code, out)));
      proc.on('error', () => done(onClose(null, '')));
    });
  }
  async function potStatus() {
    try {
      const r = await fetch(`${cfg.potUrl}/ping`, { signal: AbortSignal.timeout(3000) });
      if (!r.ok) return false;
      const d = await r.json();
      return (d && d.version) || 'unknown';
    } catch { return false; }
  }
  async function healthPayload() {
    const [ytdlpVer, ffmpegOk, pot] = await Promise.all([
      probe([cfg.ytdlp, ...(cfg.ytdlpPrefixArgs || []), '--ignore-config', '--version'],
        (code, out) => (code === 0 ? out.trim().split(/\r?\n/)[0] : null)),
      probe([cfg.ffmpeg, '-version'], code => code === 0),
      potStatus(),
    ]);
    return { ok: !!ytdlpVer, ytdlp: ytdlpVer || 'not found', ffmpeg: ffmpegOk, pot };
  }
  let healthCache = null;   // { at, promise }
  function cachedHealth() {
    const now = Date.now();
    if (healthCache && now - healthCache.at < HEALTH_CACHE_MS) return healthCache.promise;
    const promise = healthPayload();
    healthCache = { at: now, promise };
    promise.catch(() => { if (healthCache && healthCache.promise === promise) healthCache = null; });
    return promise;
  }

  /* ── Routes ── */
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);

  function hasEngineHeader(req) {
    if (!secretHash) return false;
    const v = req.get('x-ot-engine');
    if (typeof v !== 'string' || !v) return false;
    return crypto.timingSafeEqual(sha256(v), secretHash);
  }
  // Without the header the server looks absent: the same 404 as an unknown path.
  const absent = (req, res) => res.status(404).type('text/plain').send('Not Found');

  app.get('/health', (req, res, next) => {
    if (!hasEngineHeader(req) && !isLoopback(req.socket.remoteAddress)) return absent(req, res);
    cachedHealth().then(h => res.json(h), next);
  });

  // The header is checked before any body is parsed.
  app.use('/internal', (req, res, next) => (hasEngineHeader(req) ? next() : absent(req, res)));
  app.use('/internal', express.json({ limit: '16kb' }));

  app.post('/internal/jobs', (req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof b.id !== 'string' || !JOB_ID_RE.test(b.id)) return jsonError(res, 400, 'invalid_id');
    const existing = jobs.get(b.id);
    if (existing) return res.status(202).json(view(existing));
    const checked = checkVideoUrl(b.url);
    if (checked.error) return jsonError(res, 400, checked.error);
    const v = core.validateSpec(b.spec);
    if (v.error) return res.status(400).json({ status: 'error', error: { code: v.error, field: v.field } });
    let proxy = null;
    if (b.proxy !== undefined && b.proxy !== null && b.proxy !== '') {
      const p = core.checkProxyUrl(b.proxy);
      if (p.error) return jsonError(res, 400, p.error);
      proxy = p.url;
    }
    if (cfg.maxConcurrent > 0 && activeSlots >= cfg.maxConcurrent) return jsonError(res, 503, 'server_busy');

    const spec = capSpec(v.spec);
    const ext = core.specExt(spec);
    const limits = normalizeLimits(b.limits);
    const job = {
      id: b.id, url: checked.href, spec, limits, ext,
      outPath: path.join(cfg.tempDir, `ytdl-${b.id}.${ext}`),
      proxy, secrets: proxy ? core.proxySecretParts(proxy) : [], configFile: null,
      state: 'running', phase: 'info', progress: 0, size: null, title: null, durationS: null,
      error: null, proc: null, killReason: null, killCode: null, cancelled: false,
      runTimer: null, expires: Date.now() + limits.maxRuntimeMs + cfg.jobTtlMs,
    };
    job.runTimer = setTimeout(() => {
      job.killCode = 'timeout';
      job.killReason = `The download took longer than ${core.formatDuration(limits.maxRuntimeMs / 1000)} and was stopped.`;
      killTree(job.proc);
    }, limits.maxRuntimeMs);
    jobs.set(job.id, job);
    activeSlots++;
    let released = false;
    const release = () => { if (!released) { released = true; activeSlots--; } };
    runJob(job, release);
    res.status(202).json(view(job));
  });

  function jobParam(req, res) {
    const id = req.params.id;
    const job = JOB_ID_RE.test(id) ? jobs.get(id) : null;
    if (!job) { jsonError(res, 404, 'not_found'); return null; }
    return job;
  }

  app.get('/internal/jobs/:id', (req, res) => {
    const job = jobParam(req, res);
    if (job) res.json(view(job));
  });

  // Express routes HEAD here too: headers only.
  app.get('/internal/jobs/:id/file', (req, res) => {
    const job = jobParam(req, res);
    if (!job) return;
    if (job.state !== 'ready') return jsonError(res, 409, 'not_ready');
    let st;
    try { st = fs.statSync(job.outPath); } catch { return jsonError(res, 410, 'gone'); }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', st.size);
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(job.outPath);
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });

  app.delete('/internal/jobs/:id', (req, res) => {
    const id = req.params.id;
    const job = JOB_ID_RE.test(id) ? jobs.get(id) : null;
    if (!job) return res.json({ ok: true, existed: false });
    if (job.state === 'running') {
      job.killCode = 'cancelled';
      job.killReason = 'The download was cancelled.';
    }
    forget(job);
    res.json({ ok: true, existed: true });
  });

  app.use(absent);
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large')) {
      return jsonError(res, err.type === 'entity.too.large' ? 413 : 400, 'bad_body');
    }
    console.error('[route]', (err && err.stack) || err);
    if (!res.headersSent) jsonError(res, 500, 'internal_error');
    else res.destroy();
  });

  /* ── Housekeeping ── */
  if (cfg.sweepOnStart !== false) removeTempFiles(cfg.tempDir);
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const job of jobs.values()) if (job.expires < now) forget(job);
  }, 60_000);
  sweep.unref();

  function shutdown() {
    clearInterval(sweep);
    for (const job of [...jobs.values()]) forget(job);
  }

  app.ytEngine = { jobs, shutdown, enabled: !!secretHash, cachedHealth };
  return app;
}

/* ══════════════════════════════════════════════════════════════
   START
══════════════════════════════════════════════════════════════ */
function main() {
  // Backstop: one bad request must not take the whole service down.
  process.on('unhandledRejection', err => console.error('[unhandledRejection]', (err && err.stack) || err));
  process.on('uncaughtException',  err => console.error('[uncaughtException]',  (err && err.stack) || err));

  const cfg = configFromEnv(process.env);
  const port = parseInt(process.env.PORT || '9000', 10);
  const host = process.env.HOST || '127.0.0.1';
  const app = createApp(cfg);

  app.listen(port, host, async () => {
    console.log(`\n  yt-server (VPS download engine)  →  http://${host}:${port}/`);
    if (!app.ytEngine.enabled) {
      console.warn('  ✗ YT_ENGINE_SECRET is unset or shorter than 32 characters — the internal API is OFF (deploy.sh copies it from the backend .env)');
    }
    const { ytdlp, ffmpeg: ffmpegOk, pot, ok } = await app.ytEngine.cachedHealth();
    console.log(`  yt-dlp  : ${ok ? `✓ ${ytdlp}` : '✗ NOT FOUND — install: pip install -U --pre "yt-dlp[default,deno]"'}`);
    console.log(`  JS run. : Deno when installed${cfg.runtimeArgs.length ? `, else ${cfg.runtimeArgs[1]}` : ' (no fallback: YTDLP_JS_RUNTIMES=none)'}`);
    console.log(`  ffmpeg  : ${ffmpegOk ? '✓ found' : '✗ NOT FOUND — MP3 and 1080p will not work (install ffmpeg)'}`);
    console.log(`  PO-token: ${pot ? `✓ provider v${pot} at ${cfg.potUrl}` : `✗ provider NOT reachable at ${cfg.potUrl} — YouTube may serve bot-check 403s`}`);
    console.log(`  Limits  : ${cfg.maxConcurrent > 0 ? cfg.maxConcurrent : '∞'} concurrent · height cap ${cfg.heightCap || 'none'} · fallback run ≤ ${core.formatDuration(cfg.maxRuntimeMs / 1000)}`);
    console.log('');
  });
}

if (require.main === module) main();

module.exports = { createApp, configFromEnv, isJobTempFile, qualityCap };
