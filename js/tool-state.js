/* ============================================================
   Office Tools — tool states on the public pages (lazy-loaded by common.js)

   The operator can turn a tool off (admin → Tools). The server enforces it: this file only
   keeps the page honest about it.
     maintenance, paused   the card, sidebar row and related-tool card get a small badge
     hidden, retired       the tool disappears from the hub, the sidebar, the header search
                           and "Related tools" (OT_TOOLS loses the entry, and any link to
                           it already on the page is removed)
   GET /api/tools/state is fetched once per minute per browser session (sessionStorage).
   If it fails the pages stay exactly as they are: this is decoration, never a gate.
   ============================================================ */
(function () {
  'use strict';

  var CACHE_KEY = 'ot-tool-state';
  var CACHE_MS = 60 * 1000;
  var LABEL = { maintenance: 'Maintenance', paused: 'Paused' };
  // Where a tool shows up as a link, and where its name sits (for the badge).
  var ITEMS = '.tool-card, .ot-sidebar-item, .related-card, .hsd-item';
  var NAMES = '.tool-card-name, .si-name, .related-name, .hsd-name';
  var states = {};
  var scheduled = false;

  function toolIdOf(a) {
    // hub: tools/<id>/index.html · sidebar: ../<id>/index.html · related: ../<id>/ · search: <root>tools/<id>/
    var m = /(?:tools\/|\.\.\/)([a-z0-9-]+)\/(?:index\.html)?(?:[?#].*)?$/.exec(a.getAttribute('href') || '');
    return m ? m[1] : null;
  }

  function stateOf(id) {
    return Object.prototype.hasOwnProperty.call(states, id) ? states[id] : null;
  }

  function badge(state, until) {
    var b = document.createElement('span');
    b.className = 'ot-state-badge ot-state-' + state;
    b.textContent = LABEL[state];
    if (state === 'maintenance' && until) b.title = 'Back by ' + new Date(until).toLocaleString();
    return b;
  }

  function apply() {
    scheduled = false;
    var ids = Object.keys(states);
    if (!ids.length) return;
    // OT_TOOLS feeds the sidebar, header search and related tools when they are (re)drawn.
    if (typeof OT_TOOLS !== 'undefined') {
      for (var i = OT_TOOLS.length - 1; i >= 0; i--) {
        var s = stateOf(OT_TOOLS[i].path);
        if (s && (s.state === 'hidden' || s.state === 'retired')) OT_TOOLS.splice(i, 1);
      }
    }
    var links = document.querySelectorAll(ITEMS);
    for (var j = 0; j < links.length; j++) {
      var el = links[j];
      var id = toolIdOf(el);
      var st = id ? stateOf(id) : null;
      if (!st) continue;
      if (st.state === 'hidden' || st.state === 'retired') { el.remove(); continue; }
      var name = el.querySelector(NAMES);
      if (name && !name.querySelector('.ot-state-badge') && LABEL[st.state]) name.appendChild(badge(st.state, st.until));
    }
    // A hub section whose cards all went away is not worth showing.
    var sections = document.querySelectorAll('.category-section');
    for (var k = 0; k < sections.length; k++) {
      if (!sections[k].querySelector('.tool-card')) sections[k].hidden = true;
    }
  }

  // The sidebar and the search dropdown redraw themselves as the visitor types; watch for
  // new nodes and re-apply (one pass per frame, and it changes nothing the second time).
  function watch() {
    new MutationObserver(function (muts) {
      if (scheduled) return;
      for (var i = 0; i < muts.length; i++) {
        if (muts[i].addedNodes.length) { scheduled = true; requestAnimationFrame(apply); return; }
      }
    }).observe(document.body, { childList: true, subtree: true });
  }

  function use(tools) {
    states = tools && typeof tools === 'object' ? tools : {};
    if (!Object.keys(states).length) return;
    apply();
    watch();
  }

  function cached() {
    try {
      var c = JSON.parse(sessionStorage.getItem(CACHE_KEY) || 'null');
      if (c && typeof c.t === 'number' && Date.now() - c.t < CACHE_MS && c.tools) return c.tools;
    } catch (e) { /* storage blocked or garbled: fetch again */ }
    return null;
  }

  function run() {
    var hit = cached();
    if (hit) { use(hit); return; }
    fetch(otApiBase() + '/api/tools/state', { headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        if (!j || !j.tools) return;
        try { sessionStorage.setItem(CACHE_KEY, JSON.stringify({ t: Date.now(), tools: j.tools })); } catch (e) { /* not cached */ }
        use(j.tools);
      })
      .catch(function () { /* offline or blocked: pages stay as they are */ });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else run();
})();
