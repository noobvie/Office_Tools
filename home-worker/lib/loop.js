'use strict';

// The worker's main loop: claim a job (long-poll) → run it → upload it, one job at a time,
// forever. Nothing a job does ends the loop; only stop() does.
//
// While a job runs, a heartbeat goes to the VPS every heartbeatMs with the phase and progress.
// An answer of cancel: true or 409 lease_lost stops the job at once (the child tree is killed)
// and drops it without reporting anything: the VPS has already moved on.
//
// A finished file is recorded in <workDir>/pending.json (id, lease, file, size, sha256, …)
// before its upload starts. If the upload cannot reach the VPS, or the worker is restarted,
// the loop resumes that upload before claiming anything new; upload/init answers which chunks
// the VPS already has. The VPS requeues a job whose heartbeat stopped for 90 s, so a resume
// after a long outage simply gets lease_lost and the file is deleted.
//
// Backoff: network errors 2 s doubling to 60 s; 503 (switch off, not configured) 60 s; an
// immediate 204 (engine is not "home") 30 s; 401 (key rotated) 5 min; 426 (worker too old) 1 h.
//
//   makeWorkerLoop({ config, client, runner, uploader, log, version, sleep })
//     .start() → Promise, resolves after stop()
//     .stop()

const fs = require('fs');
const path = require('path');
const { sha256File, defaultSleep } = require('./uploader');
const { errorCode } = require('./vps-client');

const ID_RE = /^[0-9a-f]{32}$/;
const VERSIONS_EVERY_MS = 6 * 3_600_000;
const CLAIM_TIMEOUT_MS = 40_000;

function makeWorkerLoop({ config, client, runner, uploader, log, version, sleep = defaultSleep, timing = {} }) {
  const T = {
    netMin: 2000, netMax: 60_000, off: 60_000, idle: 30_000, badKey: 300_000, upgrade: 3_600_000, ...timing,
  };
  const jobsDir = config.workDir;
  const pendingFile = path.join(config.workDir, 'pending.json');
  const stopAc = new AbortController();
  let versions = { ytdlp: '', ffmpeg: '', deno: '' }, versionsAt = 0;
  let netWait = 0;

  const tag = id => String(id).slice(0, 8);
  const wait = ms => sleep(ms, stopAc.signal);

  function removeDir(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (e) {
      log.warn(`could not delete a job folder (${e.code || e.message})`);
    }
  }

  function readPending() {
    let p;
    try { p = JSON.parse(fs.readFileSync(pendingFile, 'utf8')); } catch { return null; }
    if (!p || !ID_RE.test(p.id) || !ID_RE.test(p.lease) || typeof p.file !== 'string' || !/^[0-9a-f]{64}$/.test(p.sha256)) return null;
    if (path.dirname(path.resolve(p.file)) !== path.join(jobsDir, p.id)) return null;
    return p;
  }

  function writePending(p) {
    const tmp = `${pendingFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(p));
    fs.renameSync(tmp, pendingFile);
  }

  function clearPending(id) {
    try { fs.unlinkSync(pendingFile); } catch { /* none */ }
    if (id) removeDir(path.join(jobsDir, id));
  }

  // Every job folder but the one a pending upload still needs (pending.json itself stays).
  function sweepJobs(keep) {
    fs.mkdirSync(jobsDir, { recursive: true });
    for (const name of fs.readdirSync(jobsDir)) {
      if (name !== keep && name !== 'pending.json') removeDir(path.join(jobsDir, name));
    }
  }

  async function refreshVersions() {
    if (Date.now() - versionsAt < VERSIONS_EVERY_MS) return;
    versions = await runner.versions();
    versionsAt = Date.now();
    log.info(`tools: yt-dlp ${versions.ytdlp || '?'}, ffmpeg ${versions.ffmpeg || '-'}, deno ${versions.deno || '-'}`);
  }

  // Heartbeats for one job until the returned stop() is called. `state` holds phase/progress.
  function startHeartbeat(job, state, ac) {
    let warned = false;
    const beat = async () => {
      try {
        const r = await client.post('heartbeat', { id: job.id, lease: job.lease, phase: state.phase, progress: state.progress }, { timeout: 15_000 });
        if (r.status === 200 && r.body?.cancel) { log.info(`job ${tag(job.id)}: cancelled on the server`); state.dropped = true; ac.abort(); }
        else if (r.status === 409) { log.info(`job ${tag(job.id)}: the server no longer holds this job (lease lost)`); state.dropped = true; ac.abort(); }
        warned = false;
      } catch (e) {
        if (!warned) log.warn(`heartbeat failed: ${e.message}`);
        warned = true;
      }
    };
    const timer = setInterval(beat, config.heartbeatMs);
    return () => clearInterval(timer);
  }

  async function report(job, code, message) {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const r = await client.post('fail', { id: job.id, lease: job.lease, code, message: String(message || '').slice(0, 300) });
        if (r.status < 500) return;
      } catch (e) {
        if (!e.network) { log.warn(`could not report the failure: ${e.message}`); return; }
      }
      await wait(2000 * (attempt + 1));
    }
    log.warn(`job ${tag(job.id)}: the failure could not be reported; the server will time the job out`);
  }

  // → 'done' | 'retry' (keep pending.json, try again later)
  async function upload(p, state, ac) {
    state.phase = 'upload';
    state.progress = 0;
    try {
      const r = await uploader.upload({ ...p, signal: ac.signal, onProgress: n => { state.progress = n; } });
      if (r.ok) log.info(`job ${tag(p.id)}: uploaded, ready on the server`);
      else if (r.lost) log.info(`job ${tag(p.id)}: dropped (the server no longer holds it)`);
      else if (r.ended) log.warn(`job ${tag(p.id)}: the server ended the job (${r.code})`);
      else { log.warn(`job ${tag(p.id)}: ${r.message}`); await report(p, r.report, r.message); }
      clearPending(p.id);
      return 'done';
    } catch (e) {
      if (state.dropped) { clearPending(p.id); return 'done'; }
      if (e.aborted || stopAc.signal.aborted) return 'retry';
      if (e.network || e.code === 'bad_key' || e.code === 'upgrade_required') {
        log.warn(`job ${tag(p.id)}: upload interrupted (${e.message}); it resumes when the server is reachable`);
        return 'retry';
      }
      log.error(`job ${tag(p.id)}: upload failed: ${e.message}`);
      await report(p, 'ytdlp_error', 'The upload failed on the download computer.');
      clearPending(p.id);
      return 'done';
    }
  }

  function linkAbort(ac) {
    const onStop = () => ac.abort();
    stopAc.signal.addEventListener('abort', onStop, { once: true });
    return () => stopAc.signal.removeEventListener('abort', onStop);
  }

  async function resumePending(p) {
    let st = null;
    try { st = fs.statSync(p.file); } catch { /* gone */ }
    if (!st || !st.isFile() || st.size !== p.size) { log.warn(`job ${tag(p.id)}: the finished file is missing; dropping it`); clearPending(p.id); return 'done'; }
    const state = { phase: 'upload', progress: 0 };
    const ac = new AbortController();
    const unlink = linkAbort(ac);
    const stopBeat = startHeartbeat(p, state, ac);
    try { return await upload(p, state, ac); } finally { stopBeat(); unlink(); }
  }

  async function runJob(job) {
    if (!ID_RE.test(String(job?.id)) || !ID_RE.test(String(job?.lease))) { log.error('the server sent a malformed job; ignored'); return 'done'; }
    log.info(`job ${tag(job.id)}: claimed (${job.spec?.mode || '?'})`);
    const dir = path.join(jobsDir, job.id);
    removeDir(dir);
    fs.mkdirSync(dir, { recursive: true });
    const state = { phase: 'info', progress: 0 };
    const ac = new AbortController();
    const unlink = linkAbort(ac);
    const stopBeat = startHeartbeat(job, state, ac);
    try {
      const r = await runner.run(job, {
        dir, signal: ac.signal,
        onProgress: p => { state.phase = p.phase; if (p.progress !== undefined) state.progress = p.progress; },
      });
      if (r.aborted) { removeDir(dir); return 'done'; }
      if (!r.ok) {
        log.warn(`job ${tag(job.id)}: failed (${r.code})`);
        await report(job, r.code, r.message);
        removeDir(dir);
        return 'done';
      }
      state.phase = 'upload';
      state.progress = 0;
      const p = {
        id: job.id, lease: job.lease, file: r.file, size: r.size, sha256: await sha256File(r.file),
        ext: r.ext, title: r.title, durationS: r.durationS,
      };
      writePending(p);
      log.info(`job ${tag(job.id)}: downloaded ${Math.round(r.size / 1024)} KiB, uploading`);
      return await upload(p, state, ac);
    } catch (e) {
      log.error(`job ${tag(job.id)}: ${e.message}`);
      await report(job, 'ytdlp_error', 'The download computer hit an unexpected error.');
      clearPending(job.id);
      return 'done';
    } finally {
      stopBeat();
      unlink();
    }
  }

  async function networkBackoff(e) {
    netWait = netWait ? Math.min(netWait * 2, T.netMax) : T.netMin;
    log.warn(`${e.message} - retrying in ${Math.round(netWait / 1000)} s`);
    await wait(Math.round(netWait * (0.75 + Math.random() * 0.5)));
  }

  async function claimOnce() {
    const started = Date.now();
    const r = await client.post('claim', { version, ...versions }, { timeout: CLAIM_TIMEOUT_MS, signal: stopAc.signal });
    netWait = 0;
    if (r.status === 200 && r.body?.job) return runJob(r.body.job);
    if (r.status === 204) {
      if (Date.now() - started < 2000) await wait(T.idle);
      return 'done';
    }
    if (r.status === 503) {
      log.info(`the server is not taking jobs (${errorCode(r.body) || 503}); waiting`);
      await wait(T.off);
      return 'done';
    }
    log.warn(`claim answered HTTP ${r.status}${errorCode(r.body) ? ` ${errorCode(r.body)}` : ''}; waiting`);
    await wait(T.off);
    return 'done';
  }

  async function step() {
    try {
      const p = readPending();
      if (p) {
        if ((await resumePending(p)) === 'retry' && !stopAc.signal.aborted) await networkBackoff(new Error('the upload is waiting for the server'));
        return;
      }
      await refreshVersions();
      await claimOnce();
    } catch (e) {
      if (stopAc.signal.aborted) return;
      if (e.code === 'bad_key') { log.error(e.message); await wait(T.badKey); return; }
      if (e.code === 'upgrade_required') { log.error(e.message); await wait(T.upgrade); return; }
      if (e.network) { await networkBackoff(e); return; }
      log.error(`unexpected: ${e.message}`);
      await wait(T.netMax);
    }
  }

  async function start() {
    const p = readPending();
    if (!p) { try { fs.unlinkSync(pendingFile); } catch { /* none */ } }
    sweepJobs(p ? p.id : null);
    log.info(`worker ${version} started; VPS ${new URL(config.vpsUrl).host}`);
    while (!stopAc.signal.aborted) await step();
    log.info('worker stopped');
  }

  return { start, stop: () => stopAc.abort() };
}

module.exports = { makeWorkerLoop };
