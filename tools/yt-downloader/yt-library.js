/* YouTube Downloader — the Offline library tab (window.YtLibrary).

   The list comes from /offline-library/manifest.json, which backend/lib/library-manifest.js
   builds on the server from operator-uploaded sidecars. The page treats it as untrusted:
   validateManifest re-checks every field with the same rules the server uses before anything
   is rendered, and a download link is only ever built from a validated base plus a validated
   topic folder and file name. NAME_RE, TOPIC_RE, MAIN_BASE and HOST_BASE_RE are copies of the
   ones in library-manifest.js (the page cannot require a node module);
   backend/test/yt-library-page.test.js fails when the two drift apart.

   The manifest is fetched lazily, once, the first time the library tab is shown (the
   'yt-tab-change' event from yt-tabs.js, or YtTabs.current() when the page opened on
   #library). Loading this file does no fetch and touches no DOM until then, so the pure
   helpers run in a node vm sandbox for the tests. Everything is rendered with
   createElement/textContent: no innerHTML. */
(function () {
  'use strict';

  const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,150}\.(mp4|m4a|mp3|webm|opus|ogg|zim|pdf|epub)$/;
  const TOPIC_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
  const MAIN_BASE = '/offline-library/files/';
  const HOST_BASE_RE = /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\/files\/$/;
  const EXT_TYPE = { mp4: 'video', webm: 'video', m4a: 'audio', mp3: 'audio', opus: 'audio', ogg: 'audio', zim: 'zim', pdf: 'document', epub: 'document' };
  const MAX_TOPICS = 200;
  const MAX_ITEMS = 5000;
  const CONTROLS_RE = /[\u0000-\u001F\u007F-\u009F‪-‮⁦-⁩]/g;
  const MANIFEST_URL = '/offline-library/manifest.json';
  const KIWIX_URL = 'https://get.kiwix.org/en/solutions/applications/';

  const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const validBase = b => b === MAIN_BASE || (typeof b === 'string' && HOST_BASE_RE.test(b));
  const validName = n => typeof n === 'string' && NAME_RE.test(n) && !n.includes('..');
  const validTopic = t => typeof t === 'string' && TOPIC_RE.test(t);

  /** Optional text: '' when absent or not a string; controls and bidi overrides removed; capped. */
  function text(v, max) {
    if (typeof v !== 'string') return '';
    return v.replace(CONTROLS_RE, '').trim().slice(0, max);
  }

  /** An https:// URL as its normalised href, else '' (the field is then shown as plain text). */
  function httpsUrl(v) {
    if (typeof v !== 'string' || v.length > 2048 || !/^https:\/\//i.test(v)) return '';
    try {
      const u = new URL(v);
      return u.protocol === 'https:' && !u.username && !u.password ? u.href : '';
    } catch (e) { return ''; }
  }

  /** "<topic>/<name>" → { topic, name } when both parts pass the server's name rules, else null. */
  function splitFile(file) {
    if (typeof file !== 'string') return null;
    const parts = file.split('/');
    if (parts.length !== 2 || !validTopic(parts[0]) || !validName(parts[1])) return null;
    return { topic: parts[0], name: parts[1] };
  }

  /** The download URL for a validated base + file, or '' when either fails the rules. */
  function downloadHref(base, file) {
    const f = splitFile(file);
    if (!validBase(base) || !f) return '';
    return base + encodeURIComponent(f.topic) + '/' + encodeURIComponent(f.name);
  }

  function validItem(it, topicId) {
    if (!isObj(it)) return null;
    const f = splitFile(it.file);
    if (!f || f.topic !== topicId) return null;
    if (!Number.isSafeInteger(it.bytes) || it.bytes < 0) return null;
    const title = text(it.title, 200);
    const licenceId = text(it.licence, 40);
    const licenceLabel = text(it.licence_label, 60) || licenceId;
    if (!title || !licenceLabel) return null;
    const d = it.duration_s;
    return {
      file: f.topic + '/' + f.name,
      name: f.name,
      type: EXT_TYPE[f.name.slice(f.name.lastIndexOf('.') + 1)],
      bytes: it.bytes,
      title,
      duration_s: Number.isInteger(d) && d >= 0 && d <= 86400 ? d : null,
      source_url: httpsUrl(it.source_url),
      source_name: text(it.source_name, 200),
      author: text(it.author, 200),
      licence: licenceId,
      licence_label: licenceLabel,
      licence_url: httpsUrl(it.licence_url),
      licence_note: text(it.licence_note, 500),
      description: text(it.description, 1000),
      lang: /^[a-z]{2,3}$/.test(it.lang) ? it.lang : '',
      added: /^\d{4}-\d{2}-\d{2}$/.test(it.added) ? it.added : '',
    };
  }

  /** Untrusted manifest → { ok: true, base, topics, count, skipped, hasZim } or
      { ok: false, error } when the whole file is unusable. Bad topics and items are dropped and
      their items counted in `skipped`; at most 200 topics and 5,000 items are kept. A topic id
      seen before is dropped the same way: the id becomes an element id, which must be unique. */
  function validateManifest(m) {
    if (!isObj(m)) return { ok: false, error: 'not_object' };
    if (m.version !== 1) return { ok: false, error: 'bad_version' };
    if (!validBase(m.base)) return { ok: false, error: 'bad_base' };
    if (!Array.isArray(m.topics)) return { ok: false, error: 'bad_topics' };
    const topics = [];
    let count = 0;
    let skipped = 0;
    let hasZim = false;
    const seen = new Set();
    m.topics.forEach((t, ti) => {
      const raw = isObj(t) && Array.isArray(t.items) ? t.items : [];
      if (ti >= MAX_TOPICS || !isObj(t) || !validTopic(t.id) || seen.has(t.id)) { skipped += raw.length; return; }
      seen.add(t.id);
      const items = [];
      raw.forEach(it => {
        const v = count < MAX_ITEMS ? validItem(it, t.id) : null;
        if (!v) { skipped++; return; }
        count++;
        if (v.type === 'zim') hasZim = true;
        items.push(v);
      });
      if (items.length) topics.push({ id: t.id, title: text(t.title, 100) || t.id, description: text(t.description, 1000), items });
    });
    return { ok: true, base: m.base, topics, count, skipped, hasZim };
  }

  /** 1536 → "1.5 KB"; binary units like the server's list output. '' for a non-number. */
  function formatBytes(n) {
    if (!Number.isFinite(n) || n < 0) return '';
    if (n < 1024) return n + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return (v >= 100 ? Math.round(v) : v.toFixed(1)) + ' ' + units[i];
  }

  /** 754 → "12:34", 3725 → "1:02:05"; '' when unknown. */
  function formatDuration(s) {
    if (!Number.isInteger(s) || s < 0) return '';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, '0');
    return h ? h + ':' + String(m).padStart(2, '0') + ':' + sec : m + ':' + sec;
  }

  window.YtLibrary = Object.freeze({
    validateManifest, formatBytes, formatDuration, downloadHref,
    // Sources only, for the drift test against library-manifest.js.
    RULES: Object.freeze({ NAME_RE: NAME_RE.source, TOPIC_RE: TOPIC_RE.source, HOST_BASE_RE: HOST_BASE_RE.source, MAIN_BASE }),
  });

  /* ── Page wiring (browser only) ── */
  if (typeof document === 'undefined') return;
  const box = document.getElementById('libraryContent');
  const status = document.getElementById('libraryStatus');
  if (!box) return;

  const TYPE_LABEL = { video: 'Video', audio: 'Audio', zim: 'Offline website (.zim)', document: 'Document' };
  let state = 'idle';   // idle → loading → done; a failed load goes back to idle so Retry works

  function el(tag, cls, txt) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (txt != null) n.textContent = txt;
    return n;
  }
  function extLink(href, label) {
    const a = el('a', null, label);
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer nofollow';
    return a;
  }
  function tabLink(hash, label) {
    const a = el('a', null, label);
    a.href = hash;
    return a;
  }
  function say(msg) { if (status) status.textContent = msg; }

  /** A friendly message (in the status line) in place of the list, with a route elsewhere and an
      optional Retry. iPhone and iPad have no downloader app (the app tab sends them here), so
      they are pointed at the Download tab, which works in Safari while the server is up. */
  function showMessage(msg, retry) {
    box.textContent = '';
    const ios = !!window.YtTabs && window.YtTabs.platform === 'ios';
    const p = el('p', 'yt-lib-empty', 'Meanwhile, ');
    if (ios) {
      p.appendChild(tabLink('#download', 'try the Download tab'));
      p.appendChild(document.createTextNode(' — it works in Safari — or use a computer.'));
    } else {
      p.appendChild(tabLink('#app', 'get a downloader app for your device'));
      p.appendChild(document.createTextNode('.'));
    }
    box.appendChild(p);
    if (retry) {
      const b = el('button', 'btn btn-secondary yt-lib-retry', 'Try again');
      b.type = 'button';
      b.addEventListener('click', () => load());
      box.appendChild(b);
    }
    say(msg);
  }

  function renderItem(base, it) {
    const li = el('li', 'yt-lib-item');
    li.appendChild(el('h4', 'yt-lib-title', it.title));

    const meta = el('p', 'yt-lib-meta');
    meta.appendChild(el('span', 'yt-lib-type yt-lib-type-' + it.type, TYPE_LABEL[it.type]));
    [formatBytes(it.bytes), formatDuration(it.duration_s), it.lang ? it.lang.toUpperCase() : '']
      .filter(Boolean).forEach(s => meta.appendChild(el('span', null, s)));
    li.appendChild(meta);

    if (it.description) li.appendChild(el('p', 'yt-lib-desc', it.description));

    const facts = el('dl', 'yt-lib-facts');
    const fact = (term, node) => {
      facts.appendChild(el('dt', null, term));
      const dd = el('dd');
      dd.appendChild(node);
      facts.appendChild(dd);
    };
    let host = '';
    if (it.source_url) { try { host = new URL(it.source_url).hostname; } catch (e) { host = ''; } }
    const srcLabel = it.source_name || host || 'Original';
    fact('Source', it.source_url ? extLink(it.source_url, srcLabel) : document.createTextNode(it.source_name || 'Not given'));
    if (it.author) fact('By', document.createTextNode(it.author));
    const lic = document.createDocumentFragment();
    lic.appendChild(it.licence_url ? extLink(it.licence_url, it.licence_label) : document.createTextNode(it.licence_label));
    if (it.licence_note) lic.appendChild(document.createTextNode(' — ' + it.licence_note));
    fact('Licence', lic);
    li.appendChild(facts);

    const href = downloadHref(base, it.file);
    if (href) {
      const size = formatBytes(it.bytes);
      const a = el('a', 'btn btn-primary yt-lib-dl', '⬇ Download' + (size ? ' (' + size + ')' : ''));
      a.href = href;
      a.setAttribute('download', it.name);
      a.rel = 'nofollow';
      a.setAttribute('aria-label', 'Download ' + it.title + (size ? ', ' + size : ''));
      li.appendChild(a);
    }
    return li;
  }

  function render(v) {
    box.textContent = '';
    if (!v.topics.length) {
      showMessage(v.skipped ? 'The library has no items that can be shown right now.' : 'The library is being prepared — check back soon.', false);
      return;
    }
    const summary = v.count + (v.count === 1 ? ' item' : ' items') + ' in ' + v.topics.length + (v.topics.length === 1 ? ' topic.' : ' topics.');
    if (v.skipped) box.appendChild(el('p', 'yt-muted', v.skipped + (v.skipped === 1 ? ' item' : ' items') + ' could not be shown.'));
    if (v.hasZim) {
      const k = el('p', 'yt-lib-kiwix', 'Files ending in .zim open in ');
      k.appendChild(extLink(KIWIX_URL, 'Kiwix'));
      k.appendChild(document.createTextNode(', a free reader for Windows, macOS, Linux, Android and iPhone that works without an internet connection.'));
      box.appendChild(k);
    }
    v.topics.forEach(t => {
      const sec = el('section', 'yt-lib-topic');
      const hid = 'lib-topic-' + t.id;
      const h = el('h3', null, t.title);
      h.id = hid;
      sec.setAttribute('aria-labelledby', hid);
      sec.appendChild(h);
      if (t.description) sec.appendChild(el('p', 'yt-muted', t.description));
      const ul = el('ul', 'yt-lib-items');
      t.items.forEach(it => ul.appendChild(renderItem(v.base, it)));
      sec.appendChild(ul);
      box.appendChild(sec);
    });
    say(summary);
  }

  async function load() {
    if (state !== 'idle') return;
    state = 'loading';
    box.setAttribute('aria-busy', 'true');
    box.textContent = '';
    say('Loading the library…');
    let outcome;
    try {
      const res = await fetch(MANIFEST_URL, { signal: AbortSignal.timeout(8000), cache: 'no-cache', credentials: 'same-origin' });
      if (res.status === 404) outcome = { empty: true };
      else if (!res.ok) outcome = { failed: true };
      else {
        let json = null;
        try { json = await res.json(); } catch (e) { json = null; }
        outcome = { v: validateManifest(json) };
      }
    } catch (e) {
      outcome = { failed: true };
    }
    box.removeAttribute('aria-busy');
    if (outcome.empty) { state = 'done'; showMessage('The library is being prepared — check back soon.', false); return; }
    if (outcome.failed) { state = 'idle'; showMessage('The library could not be loaded right now.', true); return; }
    if (!outcome.v.ok) { state = 'idle'; showMessage('The library list could not be read right now.', true); return; }
    state = 'done';
    render(outcome.v);
  }

  document.addEventListener('yt-tab-change', e => { if (e.detail && e.detail.tab === 'library') load(); });
  // yt-tabs.js announces the starting tab before this file loads, so check it once here too.
  if (window.YtTabs && window.YtTabs.current() === 'library') load();
})();
