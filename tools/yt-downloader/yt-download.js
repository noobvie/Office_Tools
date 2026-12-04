/* YouTube Downloader — the Download tab's server client (window.YtDownload).

   The page never holds a request open while a file is prepared (Cloudflare drops an origin
   answer after 100 s). It submits a job, polls it, and offers the finished file as a link:
     GET  status            → {available, reason?, engine, codesRequired, queue, limits}
     POST code   {code}     → {remaining, expiresAt}             ("check code")
     POST jobs   {url, code?, downloadMode, videoQuality, audioFormat, audioBitrate}
                            → 202 queued | 200 ready (cache hit) — both carry {job, remaining}
     GET  job?id=           → {job, remaining?}                   (polled with backoff)
     POST job/cancel {id}   → {job, refunded}                     (queued jobs only)
   The base is the page's /yt-api/ prefix; nginx maps it to the backend's /api/yt/ routes and
   answers every path with 503 server_off while the operator has switched downloads off.
   Errors are {status:'error', error:{code}}; errorText() turns every code into a sentence.

   The download code is sent only in POST bodies to this site. It is kept in sessionStorage
   (this tab) unless the visitor ticks "Remember on this device", which keeps it in
   localStorage instead; both reads and writes are wrapped, so blocked storage only means the
   code is not remembered. A running job's id is kept in sessionStorage so a reload resumes it.

   Loading this file touches neither the DOM nor the network: the pure helpers are testable in
   a bare vm sandbox, and the DOM controller starts only when createPage() is called. Every
   element it renders is built with createElement/textContent. */
(function () {
  'use strict';

  const TERMINAL = new Set(['ready', 'failed', 'cancelled', 'expired']);
  const JOB_ID_RE = /^[0-9a-f]{32}$/;
  const FILE_URL_RE = /^file\?id=[0-9a-f]{32}$/;
  const LS_CODE = 'yt-code';
  const SS_JOB = 'yt-job';

  /* Every error code the server, the engine or the network can produce, as plain text. */
  const ERR_TEXT = Object.freeze({
    // download code
    missing_code:     'Enter your download code first.',
    code_required:    'Downloads from this server need a download code — ask the site owner for one.',
    invalid_code:     'That download code is not valid. Check it for typos, or ask the site owner for a new one.',
    code_disabled:    'This download code has been switched off by the site owner.',
    code_expired:     'This download code has expired. Ask the site owner for a new one.',
    code_exhausted:   'This download code has no downloads left. Ask the site owner for more.',
    code_locked:      'Too many wrong codes were tried from your connection. Wait an hour, then try again.',
    // the request
    missing_url:      'Please enter a YouTube URL.',
    invalid_url:      'That does not look like a valid YouTube link.',
    unsupported_host: 'Only YouTube links are supported.',
    unsupported_url:  'Only single YouTube video links are supported (not channels or searches).',
    invalid_option:   'That quality or format option is not supported — reload the page and try again.',
    rate_limit:       'Too many downloads from your connection — wait a few minutes and try again.',
    too_many_active:  'You already have downloads waiting. Let them finish (or cancel one), then try again.',
    // the server
    worker_offline:   'The site owner\'s download computer is offline right now, so new downloads cannot start. Try again later.',
    engine_down:      'The download engine is not working right now. Try again later.',
    queue_full:       'The download queue is full right now. Try again in a few minutes.',
    not_configured:   'Server downloads are not set up on this site.',
    server_off:       'Downloads from this server are switched off right now.',
    server_busy:      'The server is busy right now — try again in a moment.',
    not_found:        'This download is no longer known to the server. Start it again.',
    not_cancellable:  'This download has already started and can no longer be cancelled.',
    not_ready:        'This file is not ready yet.',
    expired:          'The download link has expired. Start the download again.',
    gone:             'This file is no longer on the server. Start the download again.',
    // preparing the file (engine)
    video_refused:    'This video cannot be downloaded here — for example a live stream, or longer or bigger than this server allows.',
    youtube_blocked:  'YouTube refused the download. Try again later, or use an app on your own device.',
    video_unavailable:'This video is unavailable — it may be private, deleted, age-restricted or blocked in the downloader\'s country.',
    too_large:        'The file is bigger than this server allows. Try a lower quality or the audio format.',
    timeout:          'Preparing this file took too long and was stopped. Try a lower quality or try again later.',
    tool_missing:     'The download computer is missing a tool it needs. The site owner has to fix this.',
    ytdlp_error:      'The downloader could not get this video. Try again later.',
    worker_timeout:   'The download computer stopped answering while preparing this file. Try again later.',
    incomplete:       'The file did not arrive completely. Try again.',
    size_mismatch:    'The file arrived damaged (wrong size). Try again.',
    hash_mismatch:    'The file arrived damaged (checksum mismatch). Try again.',
    bad_type:         'The prepared file was not a valid video or audio file. Try again or pick another format.',
    disk_full:        'The server has no room for this file right now. Try again later.',
    cancelled:        'This download was cancelled.',
    // the page itself
    network:          'The download server could not be reached. Check your connection and try again.',
    bad_response:     'The download server sent an answer this page does not understand. Reload the page and try again.',
  });

  // Failures an app on the visitor's own device or the offline library can route around.
  const FALLBACK_CODES = new Set(['rate_limit', 'server_busy', 'server_off', 'worker_offline', 'engine_down',
    'queue_full', 'not_configured', 'youtube_blocked', 'ytdlp_error', 'worker_timeout', 'tool_missing', 'network']);
  const CODE_ERRORS = new Set(['missing_code', 'code_required', 'invalid_code', 'code_disabled', 'code_expired',
    'code_exhausted', 'code_locked']);

  function errorText(code) {
    if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(ERR_TEXT, code)) return ERR_TEXT[code];
    if (typeof code === 'string' && /^http_\d{3}$/.test(code)) {
      return 'The download server is having trouble (HTTP ' + code.slice(5) + '). Try again later.';
    }
    return 'Something went wrong with this download. Try again later.';
  }

  /* Poll every 2 s for the first 30 s, every 5 s up to 2 minutes, then every 10 s; 30 s while
     the tab is in the background. */
  function pollDelay(elapsedMs, hidden) {
    if (hidden) return 30000;
    if (elapsedMs < 30000) return 2000;
    if (elapsedMs < 120000) return 5000;
    return 10000;
  }

  function formatBytes(n) {
    if (!Number.isFinite(n) || n < 0) return '';
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0, v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return (i === 0 ? String(v) : v.toFixed(v < 10 ? 1 : 0)) + ' ' + u[i];
  }

  function formatWhen(ms) {
    if (!Number.isFinite(ms)) return '';
    try { return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); }
    catch (e) { return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'; }
  }

  function remainingText(remaining, expiresAt) {
    if (!Number.isInteger(remaining)) return '';
    const n = remaining === 1 ? '1 download left' : remaining + ' downloads left';
    return n + (Number.isFinite(expiresAt) ? ' · code expires ' + formatWhen(expiresAt) : ' · code does not expire');
  }

  /* The request body for POST jobs, from the page's format controls. */
  function buildBody(url, o) {
    const opts = o || {};
    const body = { url: String(url || '').trim() };
    if (opts.mode === 'audio') {
      body.downloadMode = 'audio';
      body.audioFormat = 'mp3';
      body.audioBitrate = String(opts.bitrate || '128');
    } else {
      body.downloadMode = 'auto';
      body.videoQuality = String(opts.quality || '1080');
    }
    if (opts.code) body.code = String(opts.code).trim();
    return body;
  }

  /* What a job card shows for one job state. `engine` words where the file is prepared. */
  function describeJob(job, engine) {
    const where = engine === 'vps' ? 'on this site\'s server' : 'on the site owner\'s home computer';
    const PHASE = {
      info: 'Reading the video details',
      download: 'Downloading from YouTube',
      convert: 'Converting the file',
      upload: 'Sending the file to this site',
    };
    const j = job && typeof job === 'object' ? job : {};
    const pct = Number.isFinite(j.progress) ? Math.max(0, Math.min(100, Math.round(j.progress))) : null;
    switch (j.state) {
      case 'queued':
        return { tone: 'info', icon: '⏳', title: 'Queued',
          detail: Number.isInteger(j.position) && j.position > 1
            ? 'Number ' + j.position + ' in the queue. It starts by itself — keep this page open.'
            : 'Next in line. It starts by itself — keep this page open.',
          percent: null, terminal: false, cancellable: true };
      case 'running':
        return { tone: 'info', icon: '⚙️', title: 'Preparing ' + where,
          detail: (PHASE[j.phase] || 'Working on it') + (pct !== null ? ' — ' + pct + '%' : '') + '. This can take a few minutes.',
          percent: pct, terminal: false, cancellable: false };
      case 'uploading':
        return { tone: 'info', icon: '📤', title: 'Almost ready',
          detail: 'Sending the file to this site' + (pct !== null ? ' — ' + pct + '%' : '') + '.',
          percent: pct, terminal: false, cancellable: false };
      case 'ready':
        return { tone: 'success', icon: '✅', title: 'Ready to download',
          detail: Number.isFinite(j.expiresAt) ? 'Link valid until ' + formatWhen(j.expiresAt) + '.' : '',
          percent: 100, terminal: true, cancellable: false };
      case 'cancelled':
        return { tone: 'warning', icon: '⏹', title: 'Cancelled', detail: 'This download was cancelled.',
          percent: null, terminal: true, cancellable: false };
      case 'expired':
        return { tone: 'warning', icon: '⌛', title: 'Link expired', detail: ERR_TEXT.expired,
          percent: null, terminal: true, cancellable: false };
      case 'failed':
        return { tone: 'error', icon: '❌', title: 'Download failed',
          detail: errorText(j.error && j.error.code), percent: null, terminal: true, cancellable: false };
      default:
        return { tone: 'error', icon: '❌', title: 'Download failed', detail: ERR_TEXT.bad_response,
          percent: null, terminal: true, cancellable: false };
    }
  }

  /* ── HTTP client. Every call resolves (never rejects) to {ok, http, data?, code?}. ── */
  function makeApi(base, fetchFn, opts) {
    const o = opts || {};
    const root = String(base || '').replace(/\/+$/, '') + '/';
    const timeoutMs = o.timeoutMs || 15000;
    const signal = () => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined);
    async function call(path, init) {
      let res;
      try { res = await fetchFn(root + path, Object.assign({ cache: 'no-store', signal: signal() }, init)); }
      catch (e) { return { ok: false, http: 0, code: 'network' }; }
      let data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      const errCode = data && data.status === 'error' && data.error && typeof data.error.code === 'string' ? data.error.code : '';
      if (res.ok && data && typeof data === 'object' && !errCode) return { ok: true, http: res.status, data };
      return { ok: false, http: res.status, code: errCode || (res.ok ? 'bad_response' : 'http_' + res.status), data };
    }
    const get = p => call(p, { headers: { Accept: 'application/json' } });
    const post = (p, body) => call(p, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return Object.freeze({
      root,
      status: () => get('status'),
      checkCode: code => post('code', { code: String(code || '').trim() }),
      submit: body => post('jobs', body),
      job: id => get('job?id=' + encodeURIComponent(id)),
      cancel: id => post('job/cancel', { id }),
      // Only the server's own relative file link is followed; anything else is refused.
      fileHref: rel => (typeof rel === 'string' && FILE_URL_RE.test(rel) ? root + rel : null),
    });
  }

  function validJob(job) {
    return !!job && typeof job === 'object' && typeof job.id === 'string' && JOB_ID_RE.test(job.id) && typeof job.state === 'string';
  }

  /* Poll one job until it reaches a terminal state, an error, or shouldStop() turns true.
     Network trouble and 5xx answers are retried with a growing pause for up to maxRetryMs;
     a 4xx (the job is unknown) ends at once. Resolves {job, remaining} | {error} | {stopped}. */
  async function pollJob(p) {
    const now = p.now || Date.now;
    const isHidden = p.isHidden || (() => false);
    const shouldStop = p.shouldStop || (() => false);
    const onUpdate = p.onUpdate || (() => {});
    const maxRetryMs = p.maxRetryMs || 25 * 60000;
    const t0 = now();
    let fails = 0, failSince = 0;
    for (;;) {
      if (shouldStop()) return { stopped: true };
      const r = await p.api.job(p.id);
      if (shouldStop()) return { stopped: true };
      let delay = pollDelay(now() - t0, isHidden());
      if (r.ok) {
        const job = r.data.job;
        if (!validJob(job)) return { error: 'bad_response' };
        fails = 0;
        onUpdate(job, r.data.remaining, false);
        if (TERMINAL.has(job.state)) return { job, remaining: r.data.remaining };
      } else if (r.http >= 400 && r.http < 500 && r.http !== 429) {
        return { error: r.code };
      } else {
        if (!fails) failSince = now();
        fails++;
        if (now() - failSince >= maxRetryMs) return { error: r.code };
        delay = Math.min(30000, delay * Math.pow(2, Math.min(fails, 4)));
        onUpdate(null, undefined, true);
      }
      await p.sleep(delay);
    }
  }

  /* Submit one download and follow it to the end. onSubmitted(job, remaining) fires once the
     server accepted it. Resolves like pollJob, plus {error, http} when the submit is refused. */
  async function runJob(p) {
    const r = await p.api.submit(p.body);
    if (!r.ok) return { error: r.code, http: r.http };
    const job = r.data.job;
    if (!validJob(job)) return { error: 'bad_response' };
    if (p.onSubmitted) p.onSubmitted(job, r.data.remaining);
    if (p.onUpdate) p.onUpdate(job, r.data.remaining, false);
    if (TERMINAL.has(job.state)) return { job, remaining: r.data.remaining };
    return pollJob(Object.assign({}, p, { id: job.id }));
  }

  /* The code and its "remember" choice. local/session are Storage-like objects (or null). */
  function codeStore(local, session) {
    const safe = (fn, d) => { try { return fn(); } catch (e) { return d; } };
    return Object.freeze({
      get: () => safe(() => (local && local.getItem(LS_CODE)) || (session && session.getItem(LS_CODE)) || '', ''),
      remembered: () => safe(() => !!(local && local.getItem(LS_CODE)), false),
      set(code, remember) {
        const c = String(code || '').trim();
        safe(() => {
          if (!c) { if (local) local.removeItem(LS_CODE); if (session) session.removeItem(LS_CODE); return; }
          if (remember) { if (local) local.setItem(LS_CODE, c); if (session) session.removeItem(LS_CODE); }
          else { if (session) session.setItem(LS_CODE, c); if (local) local.removeItem(LS_CODE); }
        });
      },
    });
  }

  /* ════════════ DOM controller (createPage) ════════════ */

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function storageOf(name) {
    try { return window[name] || null; } catch (e) { return null; }
  }

  /* cfg = { base, fetchFn (default window.fetch), els: {codeBox, codeInput, codeReveal, codeCheck, codeRemember,
     codeInfo, codeNotice}, onFallback(anchor) } */
  function createPage(cfg) {
    const els = cfg.els || {};
    const fetchFn = cfg.fetchFn || window.fetch.bind(window);
    let api = makeApi(cfg.base, fetchFn);
    const store = codeStore(storageOf('localStorage'), storageOf('sessionStorage'));
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const isHidden = () => document.hidden === true;
    let status = { codesRequired: false, engine: 'home', available: true };
    let activeToken = 0;      // bumping it stops whichever single-video card is polling

    /* ── code box ── */
    function code() { return els.codeInput ? els.codeInput.value.trim() : ''; }
    function needCode() { return !!status.codesRequired; }

    function setCodeInfo(text, tone) {
      if (!els.codeInfo) return;
      els.codeInfo.textContent = text || '';
      els.codeInfo.className = 'yt-code-info' + (tone ? ' ' + tone : '');
    }
    function refreshCodeNotice() {
      if (els.codeNotice) els.codeNotice.hidden = !(needCode() && !code());
    }
    function showRemaining(remaining, expiresAt) {
      if (needCode() && Number.isInteger(remaining)) setCodeInfo(remainingText(remaining, expiresAt), remaining > 0 ? 'ok' : 'warn');
    }
    let lastExpiry = null;

    async function checkCode() {
      const c = code();
      if (!c) { setCodeInfo(ERR_TEXT.missing_code, 'warn'); refreshCodeNotice(); return false; }
      setCodeInfo('Checking…', '');
      const r = await api.checkCode(c);
      if (!r.ok) { setCodeInfo(errorText(r.code), 'err'); return false; }
      lastExpiry = Number.isFinite(r.data.expiresAt) ? r.data.expiresAt : null;
      showRemaining(r.data.remaining, lastExpiry);
      store.set(c, els.codeRemember && els.codeRemember.checked);
      return true;
    }

    if (els.codeInput) {
      els.codeInput.value = store.get();
      if (els.codeRemember) els.codeRemember.checked = store.remembered();
      els.codeInput.addEventListener('input', () => { setCodeInfo('', ''); refreshCodeNotice(); });
      els.codeInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); checkCode(); } });
      els.codeInput.addEventListener('change', () => { if (code()) checkCode(); });
    }
    if (els.codeCheck) els.codeCheck.addEventListener('click', () => { checkCode(); });
    if (els.codeRemember) els.codeRemember.addEventListener('change', () => store.set(code(), els.codeRemember.checked));
    if (els.codeReveal && els.codeInput) {
      els.codeReveal.addEventListener('click', () => {
        const show = els.codeInput.type === 'password';
        els.codeInput.type = show ? 'text' : 'password';
        els.codeReveal.setAttribute('aria-pressed', show ? 'true' : 'false');
        els.codeReveal.textContent = show ? 'Hide' : 'Show';
      });
    }

    function applyStatus(d) {
      status = d;
      if (els.codeBox) els.codeBox.hidden = !needCode();
      refreshCodeNotice();
      if (needCode() && code() && els.codeInfo && !els.codeInfo.textContent) checkCode();
    }

    /* GET status → one page state: ok | worker_offline | engine_down | off | down. */
    async function probe() {
      const r = await api.status();
      if (r.ok) {
        const d = r.data;
        applyStatus({ codesRequired: d.codesRequired === true, engine: d.engine === 'vps' ? 'vps' : 'home',
          available: d.available !== false, queue: d.queue, limits: d.limits });
        const state = d.available === false ? (d.reason === 'engine_down' ? 'engine_down' : 'worker_offline') : 'ok';
        return { state, data: d };
      }
      applyStatus({ codesRequired: false, engine: 'home', available: false });
      return { state: r.code === 'server_off' ? 'off' : 'down', code: r.code };
    }

    /* ── job card ── */
    function buildCard() {
      const box = el('div', 'yt-job');
      const head = el('p', 'yt-job-head');
      head.setAttribute('role', 'status');
      const badge = el('span', 'status-badge info');
      const detail = el('span', 'yt-job-detail');
      head.appendChild(badge);
      head.appendChild(detail);
      const bar = el('div', 'progress-wrap');
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-label', 'Download progress');
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      const fill = el('div', 'progress-bar');
      bar.appendChild(fill);
      bar.hidden = true;
      const actions = el('div', 'yt-job-actions');
      const note = el('p', 'yt-job-note');
      note.hidden = true;
      box.appendChild(head);
      box.appendChild(bar);
      box.appendChild(actions);
      box.appendChild(note);
      return { box, badge, detail, bar, fill, actions, note, shown: '' };
    }

    function renderJob(card, job, ctx) {
      const v = describeJob(job, status.engine);
      card.badge.className = 'status-badge ' + v.tone;
      card.badge.textContent = v.icon + ' ' + v.title;
      card.detail.textContent = v.detail ? ' ' + v.detail : '';
      card.bar.hidden = v.percent === null || v.terminal;
      if (v.percent !== null) { card.fill.style.width = v.percent + '%'; card.bar.setAttribute('aria-valuenow', String(v.percent)); }
      // Rebuild the buttons only when the state changes, so focus on Cancel survives a poll.
      const key = job.state;
      if (card.shown !== key) {
        card.shown = key;
        card.actions.textContent = '';
        card.note.hidden = true;
        card.note.textContent = '';
        if (v.cancellable) {
          const b = el('button', 'btn btn-secondary yt-job-cancel', 'Cancel');
          b.type = 'button';
          b.addEventListener('click', () => ctx.cancel(b));
          card.actions.appendChild(b);
        }
        if (job.state === 'ready') {
          const href = api.fileHref(job.fileUrl);
          if (href) {
            const a = el('a', 'btn btn-primary yt-job-dl');
            a.href = href;
            a.setAttribute('download', typeof job.filename === 'string' ? job.filename : '');
            a.rel = 'noopener';
            a.textContent = '⬇️ Download ' + (/\.mp3$|\.m4a$/i.test(job.filename || '') ? 'audio' : 'video') +
              (Number.isFinite(job.size) ? ' (' + formatBytes(job.size) + ')' : '');
            card.actions.appendChild(a);
            if (typeof job.filename === 'string' && job.filename) {
              card.note.textContent = job.filename + '. Files are kept on this site for a limited time only.';
              card.note.hidden = false;
            }
          } else {
            card.badge.className = 'status-badge error';
            card.badge.textContent = '❌ Download failed';
            card.detail.textContent = ' ' + ERR_TEXT.bad_response;
          }
        }
        if (job.state === 'failed' || job.state === 'cancelled') {
          if (job.refunded) {
            card.note.textContent = 'Your download was refunded — it does not count against your code.';
            card.note.hidden = false;
          }
          if (job.state === 'failed' && cfg.onFallback && FALLBACK_CODES.has(job.error && job.error.code)) cfg.onFallback(card.box);
        }
      }
    }

    function renderError(card, codeStr) {
      card.shown = 'error:' + codeStr;
      card.badge.className = 'status-badge error';
      card.badge.textContent = '❌ Download failed';
      card.detail.textContent = ' ' + errorText(codeStr);
      card.bar.hidden = true;
      card.actions.textContent = '';
      card.note.hidden = true;
      if (CODE_ERRORS.has(codeStr)) {
        setCodeInfo(errorText(codeStr), 'err');
        refreshCodeNotice();
        if (els.codeInput) els.codeInput.focus();
      }
      if (cfg.onFallback && FALLBACK_CODES.has(codeStr)) cfg.onFallback(card.box);
    }

    function rememberJob(id) { try { sessionStorage.setItem(SS_JOB, id); } catch (e) { /* not resumable */ } }
    function forgetJob() { try { sessionStorage.removeItem(SS_JOB); } catch (e) { /* nothing kept */ } }

    /* Follow one job on a card placed in `container`. Either body (submit) or id (resume). */
    async function follow(container, card, p) {
      const token = ++activeToken;
      let jobId = p.id || '';
      let stopped = false;
      let lastRemaining = null;
      const shouldStop = () => stopped || token !== activeToken;
      const ctx = {
        async cancel(btn) {
          if (!jobId) return;
          btn.disabled = true;
          const r = await api.cancel(jobId);
          if (r.ok && validJob(r.data.job)) {
            stopped = true;
            renderJob(card, Object.assign({}, r.data.job, { refunded: r.data.refunded === true }), ctx);
            forgetJob();
            if (r.data.refunded && lastRemaining !== null) showRemaining(lastRemaining + 1, lastExpiry);
          } else {
            btn.disabled = false;
            card.note.textContent = errorText(r.code);
            card.note.hidden = false;
          }
        },
      };
      const onUpdate = (job, remaining, retrying) => {
        if (token !== activeToken) return;
        if (Number.isInteger(remaining)) { lastRemaining = remaining; showRemaining(remaining, lastExpiry); }
        if (retrying) { card.note.textContent = 'Connection trouble — still trying…'; card.note.hidden = false; return; }
        if (job) renderJob(card, job, ctx);
      };
      container.appendChild(card.box);
      const common = { api, sleep, isHidden, shouldStop, onUpdate };
      const res = p.body
        ? await runJob(Object.assign({ body: p.body, onSubmitted: job => { jobId = job.id; rememberJob(job.id); } }, common))
        : await pollJob(Object.assign({ id: jobId }, common));
      if (res.stopped) return res;
      if (res.error) { forgetJob(); renderError(card, res.error); return res; }
      if (res.job.state !== 'ready') forgetJob();
      return res;
    }

    /* Single video: a job card under `container` (the video's card). */
    function startSingle(container, url, options) {
      const old = container.querySelector('.yt-job');
      if (old) old.remove();
      const card = buildCard();
      if (needCode() && !code()) {
        activeToken++;
        container.appendChild(card.box);
        renderError(card, 'code_required');
        return Promise.resolve({ error: 'code_required' });
      }
      card.badge.textContent = '⏳ Sending…';
      return follow(container, card, { body: buildBody(url, Object.assign({}, options, { code: needCode() ? code() : '' })) });
    }

    /* After a reload: the job this tab started, if any, gets its card back. */
    function resume(container) {
      let id = '';
      try { id = sessionStorage.getItem(SS_JOB) || ''; } catch (e) { id = ''; }
      if (!JOB_ID_RE.test(id)) return null;
      const wrap = el('div', 'card');
      wrap.appendChild(el('p', 'yt-muted', 'Your last download on this tab:'));
      container.appendChild(wrap);
      const card = buildCard();
      card.badge.textContent = '⏳ Checking…';
      return follow(wrap, card, { id });
    }

    /* Playlist items: no card, just updates — onUpdate(text, kind) with kind pending|fetching|done|err.
       Resolves {ok, job?, error?, remaining?}. */
    async function runQuiet(url, options, onItem) {
      if (needCode() && !code()) return { ok: false, error: 'code_required' };
      const res = await runJob({
        api, sleep, isHidden,
        body: buildBody(url, Object.assign({}, options, { code: needCode() ? code() : '' })),
        onUpdate: (job, remaining) => {
          if (Number.isInteger(remaining)) showRemaining(remaining, lastExpiry);
          if (!job) return;
          const v = describeJob(job, status.engine);
          onItem(job.state === 'queued' ? (Number.isInteger(job.position) ? '⏳ #' + job.position : '⏳')
            : job.state === 'ready' ? '✅' : v.terminal ? '❌' : '⚙️' + (v.percent !== null ? ' ' + v.percent + '%' : ''),
          job.state === 'ready' ? 'done' : v.terminal ? 'err' : 'fetching');
        },
      });
      if (res.error) {
        if (CODE_ERRORS.has(res.error)) { setCodeInfo(errorText(res.error), 'err'); refreshCodeNotice(); }
        return { ok: false, error: res.error };
      }
      if (res.job.state !== 'ready') return { ok: false, error: (res.job.error && res.job.error.code) || res.job.state, job: res.job };
      const href = api.fileHref(res.job.fileUrl);
      if (!href) return { ok: false, error: 'bad_response' };
      return { ok: true, job: res.job, href, remaining: res.remaining };
    }

    return Object.freeze({
      probe, startSingle, resume, runQuiet, checkCode,
      setBase: b => { activeToken++; api = makeApi(b, fetchFn); },
      needsCode: () => needCode() && !code(),
      status: () => status,
    });
  }

  window.YtDownload = Object.freeze({
    ERR_TEXT, FALLBACK_CODES, TERMINAL,
    errorText, pollDelay, formatBytes, formatWhen, remainingText, buildBody, describeJob,
    makeApi, pollJob, runJob, codeStore, createPage,
  });
})();
