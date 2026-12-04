// YouTube page: the YouTube Downloader's server downloads.
//   Engine & worker   home (the operator's home download computer pulls jobs over HTTPS) or vps
//                     (yt-server on this box); the worker's last call-in, versions and current job;
//                     "Rotate worker key" shows a new key once.
//   Download codes    pages/youtube-codes.js
//   Limits & cache    every engine setting; the server refuses an out-of-range value and the page
//                     shows its message. Cache usage and Purge (pinned files are kept).
//   Proxy             write-only: the page learns only whether one is set. Used by yt-server only.
//   Recent jobs       the last 50; no visitor address exists to show.
// The on/off switch of server downloads stays in Settings. The status refreshes every 15 s
// with X-OT-Poll, so an open page never keeps the session alive by itself.

import { api, errorText } from '../api.js';
import { h, fill, fmtTime, fmtNum, fmtBytes, fmtSpan } from '../ui.js';
import { confirmDialog } from './review-dialogs.js';
import { codesCard, onceDialog } from './youtube-codes.js';

const POLL_MS = 15_000;
// Engine settings in the order shown: [key, label, hint].
const FIELDS = [
  ['maxHeight', 'Highest video quality (pixels tall)', 'Requests above it get this height.'],
  ['maxDurationMin', 'Longest video (minutes)', ''],
  ['maxFileGB', 'Largest file (GiB)', ''],
  ['queueTimeoutMin', 'Queue timeout (minutes)', 'A waiting job fails (refunded) after this long with no engine working: the clock stops while the home worker is online or any job is running.'],
  ['maxRuntimeMin', 'Longest job (minutes)', 'From pick-up to finished upload.'],
  ['jobTtlHours', 'Download link valid for (hours)', ''],
  ['cacheMaxGB', 'Cache size cap (GiB)', 'Least recently used files go first.'],
  ['cacheMaxAgeDays', 'Keep cached files for (days)', ''],
  ['chunkMiB', 'Upload chunk size (MiB)', 'Each chunk is one request through Cloudflare (limit 100 MB).'],
  ['vpsConcurrency', 'yt-server jobs at once', 'Engine vps only.'],
  ['maxQueued', 'Jobs waiting at most', 'More are refused with "queue full".'],
  ['maxActivePerCode', 'Jobs at once per code', ''],
  ['maxActivePerVisitor', 'Jobs at once per visitor', ''],
];
const JOB_PILL = { queued: 'pill pill-paused', running: 'pill pill-maintenance', uploading: 'pill pill-maintenance', ready: 'pill pill-live', failed: 'pill pill-retired', cancelled: 'pill pill-hidden', expired: 'pill pill-hidden' };

const card = (title, id, ...kids) => h('section', { class: 'ota-card ota-wide', id }, h('h2', null, title), kids);
const stat = (label, value) => h('div', { class: 'ota-stat' }, h('b', null, value), h('span', null, label));
const cell = (label, ...kids) => h('td', { 'data-label': label }, h('div', null, ...kids));
const messages = (kind, items) => ((items || []).length ? h('div', { class: `ota-msg ${kind}` }, items.map(t => h('div', null, t))) : null);
const failText = r => (Array.isArray(r.data.errors) && r.data.errors.length ? r.data.errors : [errorText(r)]);

export async function render(root) {
  let data = null;
  let loadedAt = 0;
  const serverNow = () => data.now + (Date.now() - loadedAt);
  const top = h('div');

  // ---- engine & worker ----
  const workerBox = h('div');
  const engineOut = h('div');
  const engineRadios = ['home', 'vps'].map(v => h('input', { type: 'radio', name: 'yt-engine', value: v }));
  const codesBox = h('input', { type: 'checkbox' });
  const engineSave = h('button', { type: 'button', class: 'btn btn-primary', onclick: () => saveSettings(engineFields(), engineOut, engineSave) }, 'Save engine');
  const rotate = h('button', { type: 'button', class: 'btn btn-secondary', onclick: rotateKey }, 'Rotate worker key');
  const engineFields = () => ({ engine: engineRadios.find(r => r.checked)?.value || 'home', codesRequired: codesBox.checked });

  function paintWorker() {
    const w = data.worker;
    const seen = w.lastSeen ? `${fmtTime(w.lastSeen)} (${fmtSpan(serverNow() - w.lastSeen)} ago)` : 'never';
    const online = w.lastSeen && serverNow() - w.lastSeen <= 90_000;
    const job = w.currentJob;
    fill(workerBox, h('dl', { class: 'ota-dl' },
      h('dt', null, 'Home worker'), h('dd', null, !w.keySet
        ? h('span', { class: 'pill pill-hidden' }, 'No key yet')
        : h('span', { class: online ? 'pill pill-live' : 'pill pill-retired' }, online ? 'Online' : 'Offline')),
      h('dt', null, 'Last seen'), h('dd', null, seen),
      h('dt', null, 'Last address'), h('dd', null, w.lastIp
        ? [h('code', null, w.lastIp), h('span', { class: 'ota-sub' }, 'Not your home connection? The key has leaked: rotate it and purge the cache.')]
        : '—'),
      h('dt', null, 'Versions'), h('dd', null, [w.version && `worker ${w.version}`, w.ytdlp && `yt-dlp ${w.ytdlp}`, w.ffmpeg && `ffmpeg ${w.ffmpeg}`, w.deno && `deno ${w.deno}`].filter(Boolean).join(' · ') || '—'),
      h('dt', null, 'Worker key'), h('dd', null, w.keySet ? `set${w.rotated ? `, created ${fmtTime(w.rotated)}` : ''}` : 'not set'),
      h('dt', null, 'Current job'), h('dd', null, job
        ? [h('code', null, job.id8), ` ${job.state}${job.phase ? ` · ${job.phase}` : ''}${job.progress !== null && job.progress !== undefined ? ` ${job.progress}%` : ''} · video ${job.videoId}`, job.started ? h('span', { class: 'ota-sub' }, `started ${fmtTime(job.started)}`) : null]
        : 'none'),
      h('dt', null, 'Queue'), h('dd', null, `${fmtNum(data.queue.queued)} waiting, ${fmtNum(data.queue.running + data.queue.uploading)} running, ${fmtNum(data.queue.ready)} ready`)));
  }

  function rotateKey() {
    confirmDialog({
      title: 'Rotate the worker key',
      lines: [data.worker.keySet
        ? 'A new key is made and the current one stops working at once: the home worker is refused until you put the new key into it (re-run install.ps1 with -Reconfigure, or edit worker.json).'
        : 'A key lets the home download computer pick up jobs. You enter it when you run install.ps1.',
      'The key is shown once, in the next window.'],
      confirmLabel: data.worker.keySet ? 'Rotate key' : 'Create key', danger: data.worker.keySet,
      onYes: async () => {
        rotate.disabled = true;
        const r = await api('/youtube/worker/rotate', { method: 'POST' });
        rotate.disabled = false;
        if (!r.ok) { fill(engineOut, messages('err', [errorText(r)])); return; }
        onceDialog({ title: 'Worker key', secret: r.data.key, lines: ['Paste it into the installer when it asks for the worker key. Anyone holding it can pick up download jobs; treat it like a password.'] });
        data.worker = r.data.worker;
        paintWorker();
      },
    });
  }

  // ---- limits & cache ----
  const inputs = new Map();
  const limitsOut = h('div');
  const limitsSave = h('button', { type: 'button', class: 'btn btn-primary', onclick: () => saveSettings(Object.fromEntries([...inputs].map(([k, i]) => [k, i.value === '' ? null : Number(i.value)])), limitsOut, limitsSave) }, 'Save limits');
  const limitRows = h('div', { class: 'ota-fields' });
  const cacheStats = h('div', { class: 'ota-stats' });
  const cacheOut = h('div');
  const purge = h('button', { type: 'button', class: 'btn btn-danger', onclick: purgeCache }, 'Purge cache');

  function paintLimits() {
    inputs.clear();
    fill(limitRows, FIELDS.map(([k, label, hint]) => {
      const [min, max] = data.ranges[k];
      const i = h('input', { type: 'number', min, max, step: 1, value: data.settings[k], 'aria-label': label });
      inputs.set(k, i);
      return h('div', { class: 'row' }, h('label', null, label), i,
        h('div', { class: 'hint' }, `${min}–${max}, default ${data.defaults[k]}${hint ? `. ${hint}` : ''}`));
    }));
  }

  function paintCache() {
    const c = data.cache;
    fill(cacheStats, stat('Cached files', fmtNum(c.files)), stat('Cache used', fmtBytes(c.bytes)), stat('Cache cap', fmtBytes(c.capBytes)));
  }

  function purgeCache() {
    confirmDialog({
      title: 'Purge the download cache',
      lines: ['Every finished file is deleted from the server, except files whose download link is still valid. The next request for one of those videos is downloaded again (and costs a download).'],
      confirmLabel: 'Purge', danger: true,
      onYes: async () => {
        purge.disabled = true;
        const r = await api('/youtube/cache/purge', { method: 'POST' });
        purge.disabled = false;
        if (!r.ok) { fill(cacheOut, messages('err', [errorText(r)])); return; }
        data.cache = r.data.cache;
        paintCache();
        fill(cacheOut, h('div', { class: 'ota-msg ok' }, `Removed ${fmtNum(r.data.removed)} file${r.data.removed === 1 ? '' : 's'} (${fmtBytes(r.data.bytes)}).`));
      },
    });
  }

  async function saveSettings(body, out, btn) {
    btn.disabled = true;
    const r = await api('/youtube/settings', { method: 'PUT', body });
    btn.disabled = false;
    if (!r.ok) { fill(out, messages('err', failText(r))); return; }
    data.settings = r.data.settings;
    paintEngine();
    paintLimits();
    fill(out, h('div', { class: 'ota-msg ok' }, 'Saved. New jobs use it at once.'));
  }

  function paintEngine() {
    for (const r of engineRadios) r.checked = r.value === data.settings.engine;
    codesBox.checked = data.settings.codesRequired;
  }

  // ---- proxy ----
  const proxyState = h('div', { class: 'ota-msg' });
  const proxyUrl = h('input', { type: 'password', placeholder: 'socks5h://user:password@host:1080', autocomplete: 'off', spellcheck: 'false', maxlength: 512, 'aria-label': 'Proxy URL' });
  const proxyOut = h('div');
  const proxySave = h('button', { type: 'button', class: 'btn btn-primary', onclick: saveProxy }, 'Set proxy');
  const proxyClear = h('button', { type: 'button', class: 'btn btn-secondary', onclick: clearProxy }, 'Clear proxy');

  function paintProxy() {
    const set = data.proxy === 'set';
    fill(proxyState, 'Proxy: ', h('b', null, set ? 'set' : 'not set'), set ? '. It is never shown again; enter a new URL to replace it.' : '.');
    proxyClear.disabled = !set;
    proxySave.disabled = !data.configured.secret;
  }

  async function saveProxy() {
    proxySave.disabled = true;
    const r = await api('/youtube/proxy', { method: 'PUT', body: { url: proxyUrl.value } });
    proxySave.disabled = false;
    if (!r.ok) { fill(proxyOut, messages('err', [errorText(r)])); return; }
    proxyUrl.value = '';
    data.proxy = r.data.proxy;
    paintProxy();
    fill(proxyOut, h('div', { class: 'ota-msg ok' }, 'Proxy set. yt-server uses it from its next job.'));
  }

  function clearProxy() {
    confirmDialog({
      title: 'Clear the proxy', lines: ['yt-server then reaches YouTube straight from this server\'s address.'], confirmLabel: 'Clear',
      onYes: async () => {
        const r = await api('/youtube/proxy', { method: 'DELETE' });
        if (!r.ok) { fill(proxyOut, messages('err', [errorText(r)])); return; }
        data.proxy = r.data.proxy;
        paintProxy();
        fill(proxyOut, h('div', { class: 'ota-msg ok' }, 'Proxy cleared.'));
      },
    });
  }

  // ---- recent jobs ----
  const jobsBody = h('tbody');
  const jobsEmpty = h('div', { class: 'ota-empty', hidden: true }, 'No jobs in the last 7 days.');
  const jobsTable = h('table', { class: 'ota-table' },
    h('thead', null, h('tr', null, ['Job', 'State', 'Engine', 'Video', 'Code', 'Size', 'Created'].map(c => h('th', null, c)))), jobsBody);

  async function loadJobs(poll) {
    const r = await api('/youtube/jobs?limit=50', { poll });
    if (!r.ok) return;
    fill(jobsBody, r.data.jobs.map(j => h('tr', null,
      cell('Job', h('code', null, j.id8)),
      cell('State', h('span', { class: JOB_PILL[j.state] || 'pill' }, j.state), j.errorCode ? h('span', { class: 'ota-sub' }, j.errorCode) : null),
      cell('Engine', j.engine || '—'),
      cell('Video', h('code', null, j.videoId)),
      cell('Code', j.codeHint ? h('code', null, `…${j.codeHint}`) : '—'),
      cell('Size', j.size ? fmtBytes(j.size) : '—'),
      cell('Created', fmtTime(j.created)))));
    jobsEmpty.hidden = r.data.jobs.length > 0;
  }

  const codes = codesCard();

  root.append(h('h1', null, 'YouTube downloader'), top,
    card('Engine & worker', 'yt-engine',
      h('p', { class: 'hint ota-pad' }, 'Home: your home download computer picks up jobs over HTTPS (it needs a worker key). vps: yt-server on this box downloads them. Switching moves waiting jobs to the new engine. Turn server downloads on or off in ', h('a', { href: '#/settings' }, 'Settings'), '.'),
      h('div', { class: 'row' }, h('label', null, 'Engine'), h('div', { class: 'ota-radios' },
        h('label', null, engineRadios[0], 'Home download computer'), h('label', null, engineRadios[1], 'yt-server on this box (vps)'))),
      h('div', { class: 'row' }, h('label', { class: 'ota-check' }, codesBox, 'Require a download code')),
      workerBox, engineOut, h('div', { class: 'foot ota-acts' }, rotate, engineSave)),
    codes.el,
    card('Limits & cache', 'yt-limits',
      h('p', { class: 'hint ota-pad' }, 'A value outside its range is refused, not adjusted.'),
      limitRows, limitsOut, h('div', { class: 'foot' }, limitsSave),
      h('h2', null, 'Cache'), cacheStats, cacheOut, h('div', { class: 'foot' }, purge)),
    card('Proxy (yt-server only)', 'yt-proxy',
      h('p', { class: 'hint ota-pad' }, 'Optional exit for yt-server when YouTube blocks this server\'s address: http, https, socks5 or socks5h, with user:password if needed. It is stored encrypted and never sent to the home worker, which uses its own home connection.'),
      proxyState,
      h('div', { class: 'row' }, h('label', null, 'New proxy URL'), proxyUrl),
      proxyOut, h('div', { class: 'foot ota-acts' }, proxyClear, proxySave)),
    card('Recent jobs', 'yt-jobs',
      h('p', { class: 'hint ota-pad' }, 'The last 50 jobs. Jobs are deleted 7 days after they end; no visitor address is stored with them.'),
      h('div', { class: 'ota-table-wrap' }, jobsTable, jobsEmpty)));

  async function load(poll) {
    const r = await api('/youtube', { poll });
    if (!r.ok) { fill(top, h('div', { class: 'ota-msg err' }, errorText(r))); return false; }
    const first = !data;
    data = r.data;
    loadedAt = Date.now();
    fill(top, data.configured.secret ? null : h('div', { class: 'ota-msg warn' }, 'YT_SECRET is missing or shorter than 32 bytes in the backend .env, so download codes and the proxy cannot be managed. Run deploy.sh Option 5, then restart the admin.'));
    paintWorker();
    paintCache();
    if (first) { paintEngine(); paintLimits(); paintProxy(); }
    return true;
  }

  if (!(await load(false))) return undefined;
  await Promise.all([codes.load(), loadJobs(false)]);
  const timer = setInterval(async () => { if (await load(true)) loadJobs(true); }, POLL_MS);
  return () => clearInterval(timer);
}
