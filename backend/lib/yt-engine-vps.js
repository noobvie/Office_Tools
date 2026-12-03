'use strict';

// The "vps" engine: while the operator selects it, this dispatcher claims queued jobs (worker id
// 'vps') and runs them on yt-server's internal API over loopback, then streams the finished file
// into the same finalize step a home-worker upload ends in (lib/yt-jobs.js ingestStream).
//
//   yt-server (127.0.0.1:YT_SERVER_PORT), every call with header X-OT-Engine: <YT_ENGINE_SECRET>
//     POST   /internal/jobs {id, url, spec, limits, proxy?}  → 202 | 503 server_busy
//     GET    /internal/jobs/:id                              → {state, phase, progress, size, ext, title, error?}
//     GET    /internal/jobs/:id/file                         → the file
//     DELETE /internal/jobs/:id
//     GET    /health                                         → {ok, ytdlp, ffmpeg, pot}
//
//   const vps = makeVpsEngine({ jobs, getSettings, isSwitchOn, base, secret, getProxy });
//   vps.start() / vps.stop() / vps.tick() / vps.healthy() → Promise<boolean> (cached 60 s)
//
// The proxy URL is decrypted only here, sent only to loopback in the request body, and scrubbed
// from every message before it is stored; nothing in this file logs it.

const { Readable } = require('stream');
const { WORKER_CODES } = require('./yt-jobs');
const { proxySecrets, scrubSecrets } = require('./yt-settings');

const CONTROL_TIMEOUT_MS = 10_000;
const MAX_POLL_ERRORS = 5;

function makeVpsEngine({
  jobs, getSettings, isSwitchOn = () => true, base = 'http://127.0.0.1:9000', secret, getProxy = () => null,
  fetchImpl = globalThis.fetch, pollMs = 2000, tickMs = 2000, healthTtlMs = 60_000, busyBackoffMs = 15_000,
  now = Date.now, log = console,
}) {
  const active = new Map();          // job id → lease
  let health = { at: 0, ok: null, pending: null };
  let busyUntil = 0;
  let timer = null;
  let stopped = true;
  const onQueued = () => { tick(); };

  const call = (method, path, { body, timeout = CONTROL_TIMEOUT_MS } = {}) => fetchImpl(base + path, {
    method,
    headers: { 'X-OT-Engine': secret, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: timeout ? AbortSignal.timeout(timeout) : undefined,
    redirect: 'manual',
  });

  async function healthy() {
    if (health.ok !== null && now() - health.at < healthTtlMs) return health.ok;
    if (!health.pending) {
      health.pending = (async () => {
        let ok = false;
        try {
          const r = await call('GET', '/health');
          ok = r.ok && (await r.json().catch(() => null))?.ok === true;
        } catch { ok = false; }
        health = { at: now(), ok, pending: null };
        return ok;
      })();
    }
    return health.pending;
  }
  const healthyCached = () => health.ok;

  const drop = id => call('DELETE', `/internal/jobs/${id}`).then(r => r.body?.cancel?.(), () => {});
  const sleep = ms => new Promise(r => { const t = setTimeout(r, ms); t.unref?.(); });

  async function run(claimed) {
    const { id, lease } = claimed;
    const proxy = getProxy();
    const secrets = proxySecrets(proxy);
    const scrub = s => scrubSecrets(s, secrets);
    try {
      let r;
      try {
        r = await call('POST', '/internal/jobs', { body: { id, url: claimed.url, spec: claimed.spec, limits: claimed.limits, ...(proxy ? { proxy } : {}) } });
      } catch { r = null; }
      if (r && r.status === 503) {
        busyUntil = now() + busyBackoffMs;
        jobs.release(id, lease);
        return;
      }
      if (!r || r.status !== 202) {
        health = { at: now(), ok: false, pending: null };
        jobs.endJob(id, 'failed', 'engine_down', '', { lease });
        return;
      }
      let errors = 0;
      let st = { phase: 'info', progress: 0 };
      for (;;) {
        await sleep(pollMs);
        if (stopped) return;
        const hb = jobs.heartbeat(id, lease, st);
        if (!hb.ok || hb.cancel) { await drop(id); return; }
        let s;
        try {
          const res = await call('GET', `/internal/jobs/${id}`);
          s = res.ok ? await res.json() : null;
        } catch { s = null; }
        if (!s) {
          if (++errors >= MAX_POLL_ERRORS) { jobs.endJob(id, 'failed', 'engine_down', '', { lease }); await drop(id); return; }
          continue;
        }
        errors = 0;
        if (s.state === 'running') { st = { phase: s.phase, progress: s.progress }; continue; }
        if (s.state === 'failed') {
          const code = WORKER_CODES.includes(s.error?.code) ? s.error.code : 'ytdlp_error';
          jobs.fail(id, lease, code, scrub(s.error?.message || ''));
          await drop(id);
          return;
        }
        if (s.state === 'ready') {
          let res;
          try { res = await call('GET', `/internal/jobs/${id}/file`, { timeout: 0 }); } catch { res = null; }
          if (!res || !res.ok || !res.body) { jobs.endJob(id, 'failed', 'engine_down', '', { lease }); await drop(id); return; }
          await jobs.ingestStream(id, lease, { ext: s.ext, title: scrub(s.title || ''), size: s.size }, Readable.fromWeb(res.body));
          await drop(id);
          return;
        }
        jobs.endJob(id, 'failed', 'engine_down', '', { lease });
        await drop(id);
        return;
      }
    } catch (e) {
      log.error('[yt-vps] job', id.slice(0, 8), 'stopped:', scrub(e?.message || String(e)));
      jobs.endJob(id, 'failed', 'engine_down', '', { lease });
    } finally {
      active.delete(id);
    }
  }

  function tick() {
    if (stopped) return;
    const s = getSettings();
    if (s.engine !== 'vps' || !isSwitchOn() || now() < busyUntil) return;
    while (active.size < s.vpsConcurrency) {
      const claimed = jobs.claim('vps');
      if (!claimed) break;
      active.set(claimed.id, claimed.lease);
      run(claimed);
    }
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    jobs.events.on('queued', onQueued);
    timer = setInterval(tick, tickMs);
    timer.unref?.();
    tick();
  }

  function stop() {
    stopped = true;
    jobs.events.off('queued', onQueued);
    clearInterval(timer);
  }

  return { start, stop, tick, healthy, healthyCached, active };
}

module.exports = { makeVpsEngine };
