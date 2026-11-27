/* ============================================================
   Office Tools — ratings and reviews widget (lazy-loaded by common.js on tool pages)

   Reads GET /api/reviews/<tool>; draws a star summary with distribution bars (once the tool has
   5 visible ratings), the reviews with paging, an owner reply under a comment and a report
   button. Everything that comes from the server or the visitor is inserted with textContent; no
   HTML is ever built from a string. Its parts, each a file next to this one:
     reviews-form.js   the form          reviews-guard.js  the bot check a post or a report needs
     reviews-ld.js     aggregateRating   css/reviews.css, pow-worker.js

   The visitor's own review is remembered in localStorage (the list is cached for 60 s and there
   is no "my review" endpoint), with its id, next to a browser token of 128 random bits that the
   server keys "one review per visitor" on. It is drawn above the list and left out of the list by
   id. Once the list has had time to show it and does not, a moderator has hidden or removed it
   and the widget stops drawing it as "Your review".

   Search engines: at 5 or more visible ratings the numbers shown on the page are merged into the
   page's own SoftwareApplication/WebApplication ld+json (reviews-ld.js). A page without such a
   block is not a tool to rate and gets no widget.

   If the backend is down, the tool is not reviewable (paused, draft, hidden) or storage is
   blocked, the widget degrades: nothing is drawn, or it works without remembering.
   ============================================================ */
(function () {
  'use strict';

  const SELF = (document.currentScript && document.currentScript.src) || '';
  const m = /\/tools\/([a-z0-9-]+)\/?(?:index\.html)?$/.exec(location.pathname);
  if (!m || !SELF) return;
  const TOOL = m[1];
  if (typeof OT_TOOLS !== 'undefined' && !OT_TOOLS.some(function (t) { return t.path === TOOL; })) return;

  const TOKEN_RE = /^[A-Za-z0-9_-]{22,64}$/;
  const MIN_RATINGS = 5;
  const LIST_CACHE_MS = 60 * 1000;
  const REPORT_MSG = {
    own_review: 'This is your own review.', banned: 'Reports from this connection are not accepted.', not_found: 'This review is no longer listed.',
    rate_limited: 'Too many reports. Please try again later.', bot_check: 'The security check expired. Please press Report again.',
    check: 'The security check could not run. Please try again.',
  };
  const sibling = function (name) { return SELF.replace(/js\/reviews\.js(?=[?#]|$)/, name); };

  const store = {
    get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) { /* storage blocked: the page works without memory */ } },
  };
  const readJson = function (k, fallback) { try { const v = JSON.parse(store.get(k) || 'null'); return v === null ? fallback : v; } catch (e) { return fallback; } };

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  let memoToken = null;
  /** 128 random bits as base64url, kept in localStorage; null when the browser has no CSPRNG. */
  function browserToken() {
    const saved = store.get('ot-review-token');
    if (saved && TOKEN_RE.test(saved)) return saved;
    if (memoToken) return memoToken;
    if (!window.crypto || !window.crypto.getRandomValues) return null;
    const bytes = window.crypto.getRandomValues(new Uint8Array(24));
    memoToken = btoa(String.fromCharCode.apply(null, bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    store.set('ot-review-token', memoToken);
    return memoToken;
  }

  /** → { ok, status, data, retry }; never rejects (status 0 = no answer). */
  async function call(method, path, body) {
    const out = { ok: false, status: 0, data: {}, retry: 0 };
    try {
      const init = { method: method, headers: { Accept: 'application/json' } };
      if (body) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
      const r = await fetch(otApiBase() + path, init);
      out.ok = r.ok; out.status = r.status; out.retry = Number(r.headers.get('Retry-After')) || 0;
      try { const j = await r.json(); if (j && typeof j === 'object') out.data = j; } catch (e) { /* not JSON */ }
    } catch (e) { /* offline or blocked: status 0 */ }
    return out;
  }

  let summaryBox, ownBox, listBox, pagerBox, form, guard;
  let own = readJson('ot-review:' + TOOL, null);
  const reported = new Set(readJson('ot-review-reported:' + TOOL, []));

  function starsEl(n) {
    const k = Math.max(0, Math.min(5, Math.round(n)));
    const s = el('span', 'otr-stars-static', '★'.repeat(k) + '☆'.repeat(5 - k));
    s.setAttribute('role', 'img');
    s.setAttribute('aria-label', n + ' out of 5 stars');
    return s;
  }

  function paintSummary(d) {
    summaryBox.replaceChildren();
    const s = d.summary;
    if (!s) {
      summaryBox.append(el('p', 'otr-note', d.total
        ? d.total + (d.total === 1 ? ' rating' : ' ratings') + ' so far. The average is shown once a tool has ' + MIN_RATINGS + ' ratings.'
        : 'No ratings yet. Be the first to rate this tool.'));
      return;
    }
    const side = el('div', 'otr-headside');
    side.append(starsEl(s.avg), el('div', 'otr-count', s.count + ' ratings'));
    const head = el('div', 'otr-head');
    head.append(el('div', 'otr-avg', s.avg.toFixed(1)), side);
    const bars = el('div', 'otr-bars');
    for (let n = 5; n >= 1; n--) {
      const c = s.dist[n] || 0;
      const fill = el('span', 'otr-fill');
      fill.style.width = (s.count ? Math.round((c / s.count) * 100) : 0) + '%';
      const track = el('span', 'otr-track');
      track.append(fill);
      const row = el('div', 'otr-bar');
      row.append(el('span', 'otr-bar-l', n + ' ★'), track, el('span', 'otr-bar-n', String(c)));
      bars.append(row);
    }
    summaryBox.append(head, bars);
  }

  function paintOwn() {
    ownBox.replaceChildren();
    if (!own) return;
    const box = el('div', 'otr-item otr-mine');
    const top = el('div', 'otr-top');
    top.append(starsEl(own.stars), el('strong', 'otr-nick', own.nickname), el('span', 'otr-badge', 'Your review'));
    box.append(top);
    if (own.comment) box.append(el('p', 'otr-comment', own.comment));
    if (form) {
      const edit = el('button', 'otr-link', 'Edit your review');
      edit.type = 'button';
      edit.addEventListener('click', function () { form.fill(); form.el.scrollIntoView({ block: 'nearest' }); form.focus(); });
      box.append(edit);
    }
    ownBox.append(box);
  }

  /** A report is one more write: it carries the same bot check as a review, so it takes a few seconds. */
  function reportBtn(id) {
    if (!guard) return null;
    const b = el('button', 'otr-link', reported.has(id) ? 'Reported' : 'Report');
    b.type = 'button';
    b.disabled = reported.has(id);
    b.addEventListener('click', async function () {
      b.disabled = true;
      b.textContent = 'Checking…';
      let g;
      try { g = await guard.take(function (t) { b.textContent = t; }); } catch (e) {
        b.textContent = REPORT_MSG[e.message === 'expired' ? 'bot_check' : 'check'];
        b.disabled = false;
        return;
      }
      const body = Object.assign({}, g.fields);
      body[g.honeypot] = '';
      const token = browserToken();
      if (token) body.browserToken = token;
      const r = await call('POST', '/api/reviews/' + TOOL + '/' + id + '/report', body);
      if (r.ok || r.data.error === 'not_found') {
        reported.add(id);
        store.set('ot-review-reported:' + TOOL, JSON.stringify(Array.from(reported).slice(-200)));
        b.textContent = r.ok ? 'Reported. Thank you.' : REPORT_MSG.not_found;
      } else {
        b.textContent = REPORT_MSG[r.data.error] || 'Could not send the report.';
        b.disabled = r.data.error === 'own_review' || r.data.error === 'banned';
      }
    });
    return b;
  }

  function paintItem(r) {
    const li = el('li', 'otr-item');
    const top = el('div', 'otr-top');
    top.append(starsEl(r.stars), el('strong', 'otr-nick', r.nickname), el('span', 'otr-date', Number.isFinite(r.created) ? new Date(r.created).toLocaleDateString() : ''));
    li.append(top);
    if (r.comment) li.append(el('p', 'otr-comment', r.comment));
    if (r.owner_reply) {
      const reply = el('div', 'otr-reply');
      reply.append(el('strong', null, 'Reply from the site owner'), el('p', 'otr-comment', r.owner_reply));
      li.append(reply);
    }
    const rb = reportBtn(r.id);
    if (rb) li.append(rb);
    return li;
  }

  /** In list order (newest first, then highest id) does a row rank above b? */
  const outranks = function (a, b) { return a.created > b.created || (a.created === b.created && a.id > b.id); };

  /** Forget the visitor's own review once page 1 should show it, the browser's 60 s copy of the list is long gone, and it is not there. */
  function pruneOwn(d) {
    if (!own || d.page !== 1 || Date.now() - (own.savedAt || 0) < 2 * LIST_CACHE_MS) return;
    const last = d.items[d.items.length - 1];
    const belongsHere = d.pages <= 1 || (last && outranks(own, last));
    if (d.items.some(function (r) { return r.id === own.id; }) || !belongsHere) return;
    own = null;
    store.set('ot-review:' + TOOL, '');
    paintOwn();
  }

  function paintList(d) {
    listBox.replaceChildren();
    d.items.forEach(function (r) { if (!(own && r.id === own.id)) listBox.append(paintItem(r)); });
    pagerBox.replaceChildren();
    pagerBox.hidden = d.pages <= 1;
    if (d.pages <= 1) return;
    const prev = el('button', 'btn btn-secondary btn-sm', 'Previous');
    const next = el('button', 'btn btn-secondary btn-sm', 'Next');
    prev.type = next.type = 'button';
    prev.disabled = d.page <= 1;
    next.disabled = d.page >= d.pages;
    prev.addEventListener('click', function () { load(d.page - 1); });
    next.addEventListener('click', function () { load(d.page + 1); });
    pagerBox.append(prev, el('span', 'otr-pageno', 'Page ' + d.page + ' of ' + d.pages), next);
  }

  function paint(d) {
    pruneOwn(d);
    paintSummary(d);
    paintList(d);
    window.OTReviewsLd.merge(d.summary);
  }

  /** `fresh` skips the browser's 60 s copy (the visitor has just changed the list). */
  async function load(n, fresh) {
    const r = await call('GET', '/api/reviews/' + TOOL + '?page=' + n + (fresh ? '&t=' + Date.now() : ''));
    if (r.ok && Array.isArray(r.data.items)) paint(r.data);
  }

  // ---- start ----
  /** Resolves when the file has loaded or failed, so the widget never waits on it for long. */
  function loadFile(tag, attrs, ms) {
    return new Promise(function (resolve) {
      const e = document.createElement(tag);
      Object.keys(attrs).forEach(function (k) { e[k] = attrs[k]; });
      e.onload = e.onerror = resolve;
      document.head.appendChild(e);
      setTimeout(resolve, ms);
    });
  }

  function mount() {
    const root = el('section', 'otr');
    root.id = 'ot-reviews';
    root.setAttribute('aria-labelledby', 'otr-title');
    const title = el('h2', null, 'Ratings & reviews');
    title.id = 'otr-title';
    summaryBox = el('div', 'otr-summary');
    ownBox = el('div', 'otr-own');
    listBox = el('ul', 'otr-list');
    pagerBox = el('nav', 'otr-pager');
    pagerBox.setAttribute('aria-label', 'Review pages');
    const box = el('div', 'otr-ts');                     // where a Turnstile check may draw itself
    root.append(title, summaryBox, ownBox, listBox, pagerBox, box);
    if (window.OTReviewsGuard) guard = window.OTReviewsGuard.create({ call: call, self: SELF, box: box });
    if (window.OTReviewsForm && guard) {
      form = window.OTReviewsForm.build({
        tool: TOOL, el: el, call: call, token: browserToken, guard: guard,
        own: function () { return own; },
        saved: function (o) { own = Object.assign({ savedAt: Date.now() }, o); store.set('ot-review:' + TOOL, JSON.stringify(own)); paintOwn(); load(1, true); },
      });
      root.insertBefore(form.el, box);
    }
    // After the tool itself: the pages put the tool UI below .tool-about, and the visitor came for
    // the tool. "Related tools" is added before the keyword footer, so the reviews sit above it.
    const anchor = document.getElementById('related-tools') || document.querySelector('.page-tags');
    const about = document.querySelector('.tool-about');
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(root, anchor);
    else if (about && about.parentNode) about.parentNode.insertBefore(root, about.nextSibling);
    else (document.querySelector('main') || document.body).appendChild(root);
    paintOwn();
  }

  async function start() {
    const r = await call('GET', '/api/reviews/' + TOOL + '?page=1');
    if (!r.ok || !Array.isArray(r.data.items)) return;       // backend down or tool not reviewable: draw nothing
    // Style, form and helpers first, so nothing flashes unstyled and the form is there with the list.
    await Promise.all([
      loadFile('link', { rel: 'stylesheet', href: sibling('css/reviews.css') }, 1500),
      loadFile('script', { src: sibling('js/reviews-ld.js'), async: true }, 3000),
      loadFile('script', { src: sibling('js/reviews-guard.js'), async: true }, 3000),
      loadFile('script', { src: sibling('js/reviews-form.js'), async: true }, 3000),
    ]);
    if (!window.OTReviewsLd || !window.OTReviewsLd.hasApp()) return;   // not a tool of its own: nothing to rate
    mount();
    paint(r.data);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
