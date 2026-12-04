'use strict';

// Hub (index.html) tool-card parser, shared by scripts/check-tools.js (the registry rule)
// and scripts/gen-hub-jsonld.js (the ItemList order). Order = document order.

const decodeEntities = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const lineOf = (src, idx) => src.slice(0, idx).split('\n').length;

/** Hub cards: [{ name, href, section, dataName, dataKeywords, line }]. `name` is null for a
 *  card that is not tools/<name>/; `section` is null inside a dynamic section (Most Used / Recently Added). */
function parseHubCards(html) {
  const cards = [];
  html = html.replace(/<!--[\s\S]*?-->/g, m => m.replace(/[^\n]/g, ' '));   // a commented-out card is not a card (line numbers kept)
  const secRe = /<section\s+class="category-section"([^>]*)>([\s\S]*?)<\/section>/g;
  let s;
  while ((s = secRe.exec(html))) {
    const catAttr = /data-category="([^"]*)"/.exec(s[1]);
    const section = catAttr ? decodeEntities(catAttr[1]) : null;
    const cardRe = /<a\s+([^>]*class="tool-card"[^>]*)>/g;
    let c;
    while ((c = cardRe.exec(s[2]))) {
      const attrs = c[1];
      const href = /href="([^"]*)"/.exec(attrs);
      const m = href && /^tools\/([^/]+)\/(?:index\.html)?$/.exec(href[1]);
      cards.push({
        name: m ? m[1] : null, href: href ? href[1] : '(none)', section,
        dataName: /data-name="([^"]*)"/.test(attrs), dataKeywords: /data-keywords="([^"]*)"/.test(attrs),
        line: lineOf(html, s.index + c.index),
      });
    }
  }
  return cards;
}

module.exports = { parseHubCards, decodeEntities };
