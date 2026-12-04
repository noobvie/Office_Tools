'use strict';

// Runs one job on this PC: yt-dlp -j (metadata, refusal checks), then the download, both with
// argv from yt-server/ytdlp-core.js. install.ps1 copies ytdlp-core.js and url-guard.js to
// <app>\yt-server\ beside <app>\home-worker\, the same layout as the repository, so the
// require paths below work in both places.
//
// The job's URL is checked again here with url-guard, whatever the VPS sent: this process sits
// inside a home LAN, and a compromised VPS must not be able to make yt-dlp fetch anything but
// https://www.youtube.com/watch?v=<id>. ytdlp-core rebuilds that canonical URL itself too.
// Children are spawned with an argument array (no shell); a kill takes the whole tree, since
// yt-dlp starts ffmpeg.
//
// The VPS-sent limits are clamped to this PC's own ceilings (config.js): min(VPS, ceiling), and a
// VPS value of 0 or a missing one means the ceiling, never "no limit".
//
//   makeRunner({ tools, log, spawnImpl })   tools = the loaded config (tool paths + ceilings)
//     .run(job, { dir, signal, onProgress }) →
//         { ok: true, file, ext, size, title, durationS }
//       | { ok: false, code, message }       code = a worker error code (backend yt-jobs WORKER_CODES)
//       | { ok: false, aborted: true }       signal fired (cancelled, lease lost, shutdown)
//     .versions() → { ytdlp, ffmpeg, deno }  version strings ('' when a tool did not answer)

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const core = require('../../yt-server/ytdlp-core');
const { checkVideoUrl } = require('../../yt-server/url-guard');

const IS_WIN = process.platform === 'win32';
const INFO_MAX_BYTES = 4 * 1024 * 1024;
const INFO_TIMEOUT_MS = 120_000;
const ID_RE = /^[0-9a-f]{32}$/;

function killTree(proc) {
  if (!proc || !proc.pid || proc.exitCode !== null) return;
  if (IS_WIN) {
    try {
      spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    } catch { /* fall through to the direct kill */ }
  } else {
    try { process.kill(-proc.pid, 'SIGKILL'); return; } catch { /* not a group leader */ }
  }
  try { proc.kill('SIGKILL'); } catch { /* already gone */ }
}

function lastErrorLine(text) {
  return String(text).trim().split(/\r?\n/).map(l => l.trim())
    .filter(l => l && !l.startsWith('[download]')).pop() || '';
}

const cleanMsg = s => core.scrubPaths(String(s)).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 300);
const cleanVersion = s => String(s || '').replace(/[^\w.+-]/g, '').slice(0, 64);

const DEFAULT_CEILINGS = Object.freeze({ maxFilesize: 50 * 1024 ** 3, maxRuntimeMs: 240 * 60_000, maxDurationS: 1440 * 60 });

/** min(VPS value, ceiling); 0, a negative or a non-integer VPS value means the ceiling. */
function clampLimit(v, ceiling) {
  return Number.isSafeInteger(v) && v > 0 ? Math.min(v, ceiling) : ceiling;
}

function makeRunner({ tools, log, spawnImpl = spawn }) {
  const ceilings = { ...DEFAULT_CEILINGS, ...(tools.ceilings || {}) };
  const runtimeArgs = tools.deno ? core.jsRuntimeArgs(`deno:${tools.deno}`) : core.jsRuntimeArgs('', process.execPath);

  // One yt-dlp process. Resolves { code, err, timedOut, spawnError }.
  function runYtdlp(args, { signal, timeoutMs, onStdout }) {
    return new Promise(resolve => {
      let proc;
      try {
        proc = spawnImpl(tools.ytdlp.cmd, [...tools.ytdlp.args, ...args], { windowsHide: true, detached: !IS_WIN, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) { return resolve({ spawnError: e, err: '' }); }
      let err = '', done = false, timedOut = false, timer = null;
      const onAbort = () => killTree(proc);
      const finish = r => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve({ ...r, err, timedOut });
      };
      if (timeoutMs) timer = setTimeout(() => { timedOut = true; killTree(proc); }, timeoutMs);
      if (signal) {
        if (signal.aborted) killTree(proc);
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      proc.stdout.on('data', d => { if (onStdout && onStdout(d) === false) killTree(proc); });
      proc.stderr.on('data', d => { err = (err + d).slice(-8192); });
      proc.on('error', e => finish({ spawnError: e }));
      proc.on('close', code => finish({ code }));
    });
  }

  function toolFailure(r, fallback) {
    if (r.spawnError) return { ok: false, code: 'tool_missing', message: 'yt-dlp could not be started on the download computer.' };
    const line = lastErrorLine(r.err) || fallback;
    const code = core.classifyYtdlpError(line);
    if (code === 'youtube_blocked') return { ok: false, code, message: 'YouTube refused the download computer (bot check). Try again later.' };
    return { ok: false, code, message: cleanMsg(line) };
  }

  async function run(job, { dir, signal, onProgress = () => {} }) {
    if (!job || !ID_RE.test(String(job.id))) return { ok: false, code: 'ytdlp_error', message: 'Malformed job.' };
    const checked = checkVideoUrl(job.url);
    if (checked.error) {
      log.warn(`job ${job.id.slice(0, 8)}: refused the URL the VPS sent (${checked.error})`);
      return { ok: false, code: 'video_refused', message: 'The download computer refused this URL.' };
    }
    const v = core.validateSpec(job.spec);
    if (v.error) return { ok: false, code: 'ytdlp_error', message: `Unsupported download options (${v.field}).` };
    const spec = v.spec;
    const ext = core.specExt(spec);
    const limits = job.limits || {};
    const maxFilesize = clampLimit(limits.maxFilesize, ceilings.maxFilesize);
    const maxDurationS = clampLimit(limits.maxDurationS, ceilings.maxDurationS);
    const maxRuntimeMs = clampLimit(limits.maxRuntimeMs, ceilings.maxRuntimeMs);

    // One controller for the job: the caller's signal or the runtime limit stops it.
    const ac = new AbortController();
    let overtime = false;
    const onOuter = () => ac.abort();
    if (signal) { if (signal.aborted) ac.abort(); else signal.addEventListener('abort', onOuter, { once: true }); }
    const runTimer = maxRuntimeMs ? setTimeout(() => { overtime = true; ac.abort(); }, maxRuntimeMs) : null;
    const stopped = () => (overtime
      ? { ok: false, code: 'timeout', message: 'The download took too long and was stopped.' }
      : { ok: false, aborted: true });

    try {
      onProgress({ phase: 'info', progress: 0 });
      const chunks = [];
      let len = 0, overflow = false;
      const info = await runYtdlp(core.buildInfoArgs(checked.href, { runtimeArgs }), {
        signal: ac.signal, timeoutMs: INFO_TIMEOUT_MS,
        onStdout: d => { len += d.length; if (len > INFO_MAX_BYTES) { overflow = true; return false; } chunks.push(d); return true; },
      });
      if (ac.signal.aborted) return stopped();
      if (info.spawnError) return toolFailure(info);
      if (info.timedOut) return { ok: false, code: 'timeout', message: 'Reading the video information timed out.' };
      if (overflow) return { ok: false, code: 'ytdlp_error', message: 'yt-dlp returned more information than expected for one video.' };
      if (info.code !== 0) return toolFailure(info, `yt-dlp exited with code ${info.code}`);
      let meta;
      try { meta = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
        return { ok: false, code: 'ytdlp_error', message: 'Could not read the video information.' };
      }
      const refusal = core.infoRefusal(meta, maxDurationS);
      if (refusal) return { ok: false, code: 'video_refused', message: refusal };
      // Controls, C1, zero-width and bidi marks go (the VPS strips them again before a filename).
      const title = typeof meta.title === 'string'
        ? meta.title.replace(/[\x00-\x1f\x7f-\x9f\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
        : '';
      const durationS = typeof meta.duration === 'number' && Number.isFinite(meta.duration) ? meta.duration : undefined;

      onProgress({ phase: 'download', progress: 0 });
      const file = path.join(dir, `media.${ext}`);
      let outTail = '', partial = '';
      const dl = await runYtdlp(core.buildDownloadArgs(spec, file, { maxFilesize }, {
        url: checked.href, ffmpeg: tools.ffmpeg || undefined, runtimeArgs,
      }), {
        signal: ac.signal,
        onStdout: d => {
          const text = partial + d.toString('utf8');
          outTail = (outTail + d).slice(-4096);
          const lines = text.split(/[\r\n]/);
          partial = lines.pop();
          for (const line of lines) {
            const p = core.parseProgress(line);
            if (p) onProgress(p);
          }
          return true;
        },
      });
      if (ac.signal.aborted) return stopped();
      if (dl.spawnError) return toolFailure(dl);
      let st = null;
      if (dl.code === 0) { try { st = fs.statSync(file); } catch { /* not produced */ } }
      if (st && st.isFile() && st.size > 0) {
        if (maxFilesize && st.size > maxFilesize) return { ok: false, code: 'too_large', message: 'The file is larger than the server accepts.' };
        return { ok: true, file, ext, size: st.size, title, durationS };
      }
      if (/max-filesize/i.test(outTail + dl.err)) return { ok: false, code: 'too_large', message: 'The file is larger than the server accepts.' };
      return toolFailure(dl, `yt-dlp exited with code ${dl.code}`);
    } finally {
      clearTimeout(runTimer);
      signal?.removeEventListener('abort', onOuter);
    }
  }

  // First line of `<tool> <flag>` within 15 s, or ''.
  function firstLine(cmd, args) {
    return new Promise(resolve => {
      let proc, out = '', done = false;
      const end = s => { if (!done) { done = true; clearTimeout(t); resolve(s); } };
      try { proc = spawnImpl(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return resolve(''); }
      const t = setTimeout(() => { killTree(proc); end(''); }, 15_000);
      proc.stdout.on('data', d => { out = (out + d).slice(0, 4096); });
      proc.on('error', () => end(''));
      proc.on('close', () => end(out.split(/\r?\n/)[0].trim()));
    });
  }

  async function versions() {
    const [y, f, d] = await Promise.all([
      firstLine(tools.ytdlp.cmd, [...tools.ytdlp.args, '--version']),
      tools.ffmpeg ? firstLine(tools.ffmpeg, ['-version']) : '',
      tools.deno ? firstLine(tools.deno, ['--version']) : '',
    ]);
    return {
      ytdlp: cleanVersion(y),
      ffmpeg: cleanVersion((/version\s+(\S+)/.exec(f) || [])[1]),
      deno: cleanVersion((/^deno\s+(\S+)/.exec(d) || [])[1]),
    };
  }

  return { run, versions };
}

module.exports = { makeRunner, killTree, clampLimit, DEFAULT_CEILINGS };
