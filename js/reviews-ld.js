/* ============================================================
   Office Tools — structured data of the review widget (loaded by js/reviews.js)

   window.OTReviewsLd = { hasApp(), merge(summary) }

   A page is a tool of its own when its ld+json declares a SoftwareApplication or WebApplication: the
   ratings belong to that item, so a page without one (a list of other tools) gets no widget at all
   and no markup is ever invented for it.

   merge(summary) puts the numbers the page shows into that block as aggregateRating, only while the
   tool has 5 or more visible ratings; below that, or after moderation took it under 5 during the
   visit, the block it added is removed again. Everything is re-serialised with JSON.stringify and
   "<" escaped, so no value can close the <script> element.
   ============================================================ */
(function () {
  'use strict';

  const MIN_RATINGS = 5;
  const LD_TYPE = /^(?:SoftwareApplication|WebApplication)$/;
  let added = false;

  function findApp(node) {
    if (Array.isArray(node)) { for (let i = 0; i < node.length; i++) { const f = findApp(node[i]); if (f) return f; } return null; }
    if (!node || typeof node !== 'object') return null;
    if ([].concat(node['@type'] || []).some(function (x) { return LD_TYPE.test(x); })) return node;
    return node['@graph'] ? findApp(node['@graph']) : null;
  }

  /** The first ld+json script with an application block → { script, json, app }, or null. */
  function locate() {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (let i = 0; i < scripts.length; i++) {
      let json;
      try { json = JSON.parse(scripts[i].textContent); } catch (e) { continue; }
      const app = findApp(json);
      if (app) return { script: scripts[i], json: json, app: app };
    }
    return null;
  }

  function merge(s) {
    const hit = locate();
    if (!hit) return;
    if (s && s.count >= MIN_RATINGS) {
      hit.app.aggregateRating = { '@type': 'AggregateRating', ratingValue: s.avg, ratingCount: s.count, bestRating: 5, worstRating: 1 };
      added = true;
    } else if (added && hit.app.aggregateRating) {
      delete hit.app.aggregateRating;
      added = false;
    } else return;
    hit.script.textContent = JSON.stringify(hit.json).replace(/</g, '\\u003c');
  }

  window.OTReviewsLd = { hasApp: function () { return Boolean(locate()); }, merge: merge };
})();
