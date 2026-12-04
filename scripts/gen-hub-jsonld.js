#!/usr/bin/env node
/**
 * scripts/gen-hub-jsonld.js — rebuild the hub's ItemList ld+json (index.html) from OT_TOOLS.
 *
 *   node scripts/gen-hub-jsonld.js            report whether the block is current (exit 1 if stale)
 *   node scripts/gen-hub-jsonld.js --write    rewrite the block in index.html
 *
 * The list is every non-draft OT_TOOLS entry, in the order of its hub card (document order
 * of index.html), named by OT_TOOLS.name. `name` and `url` of the list itself, and every
 * other block, are left as they are. scripts/check-tools.js (rule `itemlist`) compares the
 * same builder's output, so a tool added without re-running this fails the sweep.
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const registry = require('../backend/lib/tool-registry');
const { parseHubCards } = require('./lib/hub-cards');

const ROOT = path.join(__dirname, '..');
const SITE = 'https://tools.grin.money';
const LD_RE = /(<script\b[^>]*type="application\/ld\+json"[^>]*>)([\s\S]*?)(<\/script>)/gi;

/** Non-draft tools in hub order → [{ name, url }]. A tool with no hub card (the registry
 *  rule reports that separately) goes last, in OT_TOOLS order, so the count stays honest. */
function expectedItems(otList, hubHtml) {
  const byPath = new Map(otList.filter(t => t.release !== 'draft').map(t => [t.path, t]));
  const items = [], seen = new Set();
  for (const c of parseHubCards(hubHtml)) {
    if (!c.name || !c.section || seen.has(c.name) || !byPath.has(c.name)) continue;
    seen.add(c.name);
    items.push(byPath.get(c.name));
  }
  for (const t of byPath.values()) if (!seen.has(t.path)) items.push(t);
  return items.map(t => ({ name: t.name, url: `${SITE}/tools/${t.path}/` }));
}

/** The hub's ItemList block: { match, open, body, close, data } or null. */
function findItemList(hubHtml) {
  LD_RE.lastIndex = 0;
  let m;
  while ((m = LD_RE.exec(hubHtml))) {
    let data;
    try { data = JSON.parse(m[2]); } catch { continue; }   // a broken block is the syntax rule's finding
    if (data && data['@type'] === 'ItemList') return { index: m.index, open: m[1], body: m[2], close: m[3], data };
  }
  return null;
}

/** The block's JSON with numberOfItems + itemListElement replaced. `<` is escaped so a
 *  name can never close the <script>. */
function renderBlock(existing, items) {
  const next = {
    ...existing,
    numberOfItems: items.length,
    itemListElement: items.map((it, i) => ({ '@type': 'ListItem', position: i + 1, name: it.name, url: it.url })),
  };
  return JSON.stringify(next).replace(/</g, '\\u003c');
}

/** Rewrite the ItemList block in hubHtml. Returns the new html, or null if there is no block. */
function rewrite(hubHtml, otList) {
  const blk = findItemList(hubHtml);
  if (!blk) return null;
  const body = renderBlock(blk.data, expectedItems(otList, hubHtml));
  return hubHtml.slice(0, blk.index) + blk.open + body + blk.close + hubHtml.slice(blk.index + blk.open.length + blk.body.length + blk.close.length);
}

module.exports = { SITE, expectedItems, findItemList, rewrite };

if (require.main === module) {
  const write = process.argv.includes('--write');
  const bad = process.argv.slice(2).filter(a => a !== '--write');
  if (bad.length) { console.error(`unknown option(s): ${bad.join(' ')}`); process.exit(2); }
  const hubFile = path.join(ROOT, 'index.html');
  const hub = fs.readFileSync(hubFile, 'utf8');
  const next = rewrite(hub, registry.loadFromFile(path.join(ROOT, 'js', 'common.js')));
  if (next === null) { console.error('index.html: no ItemList ld+json block found'); process.exit(2); }
  const blk = findItemList(next);
  if (next === hub) { console.log(`hub ItemList is current (${blk.data.numberOfItems} items)`); process.exit(0); }
  if (!write) { console.log(`hub ItemList is STALE — would list ${blk.data.numberOfItems} items. Run with --write.`); process.exit(1); }
  fs.writeFileSync(hubFile, next);
  console.log(`index.html: ItemList rewritten (${blk.data.numberOfItems} items)`);
}
