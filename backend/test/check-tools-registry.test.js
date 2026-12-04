'use strict';

// scripts/check-tools.js rules `registry` (draft tools) and `itemlist`, and
// scripts/gen-hub-jsonld.js, run against a throwaway fixture site (--root=).
// Every spawned process is a one-shot CLI that exits on its own.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPTS = path.join(__dirname, '..', '..', 'scripts');
const SITE = 'https://tools.grin.money';
const CAT = '🧮 Calculators';

const entry = (p, extra = '') => `  { name: 'Tool ${p}', path: '${p}', cat: '${CAT}', icon: 'i', desc: 'Does ${p}, nicely'${extra} },`;
const page = p => `<!doctype html><html lang="en" data-theme="matrix"><head><title>${p}</title><link rel="canonical" href="${SITE}/tools/${p}/"></head><body></body></html>`;
const card = p => `<a href="tools/${p}/" class="tool-card" data-name="${p}" data-keywords="${p}"></a>`;

/** opts: tools [{id, draft}], cards [ids], sitemap [ids], itemList (object | null) */
function makeSite(opts) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-ct-'));
  for (const sub of ['tools', 'js', 'css']) fs.mkdirSync(path.join(root, sub));
  for (const t of opts.tools) {
    if (t.folder === false) continue;
    fs.mkdirSync(path.join(root, 'tools', t.id));
    fs.writeFileSync(path.join(root, 'tools', t.id, 'index.html'), page(t.id));
  }
  fs.writeFileSync(path.join(root, 'js', 'common.js'),
    `const OT_TOOLS = [\n${opts.tools.map(t => entry(t.id, t.release === undefined ? (t.draft ? `, release: 'draft'` : '') : `, release: ${JSON.stringify(t.release)}`)).join('\n')}\n];\n`);
  const ld = opts.itemList === null ? '' : `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'ItemList', name: 'Hub', url: `${SITE}/`, ...(opts.itemList || {}) })}</script>`;
  fs.writeFileSync(path.join(root, 'index.html'),
    `<html><head>${ld}</head><body><section class="category-section" data-category="Calculators">${opts.cards.map(card).join('')}</section></body></html>`);
  const urls = [`${SITE}/`, `${SITE}/pages/donate/`, `${SITE}/pages/privacy/`, ...opts.sitemap.map(i => `${SITE}/tools/${i}/`)];
  fs.writeFileSync(path.join(root, 'sitemap.xml'), `<urlset>${urls.map(u => `<url><loc>${u}</loc></url>`).join('')}</urlset>`);
  fs.writeFileSync(path.join(root, 'css', 'style.css'), ':root{}');
  return root;
}

function check(root, only) {
  const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'check-tools.js'), `--root=${root}`, `--only=${only}`, '--strict', '--json'], { encoding: 'utf8' });
  assert.ok(r.status === 0 || r.status === 1, `check-tools crashed (${r.status}): ${r.stderr}`);
  return JSON.parse(r.stdout).new.map(f => `${f.rule}: ${f.msg}`);
}

function withSite(opts, fn) {
  const root = makeSite(opts);
  try { return fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const urlsOf = ids => ids.map((id, i) => ({ '@type': 'ListItem', position: i + 1, name: `Tool ${id}`, url: `${SITE}/tools/${id}/` }));
const list = ids => ({ numberOfItems: ids.length, itemListElement: urlsOf(ids) });

describe('check-tools registry: draft tools', () => {
  test('a draft with a folder, no hub card and no sitemap URL is clean', () => withSite({
    tools: [{ id: 'a' }, { id: 'dr', draft: true }], cards: ['a'], sitemap: ['a'], itemList: list(['a']),
  }, root => assert.deepEqual(check(root, 'registry,itemlist'), [])));

  test('a draft without a folder is clean too', () => withSite({
    tools: [{ id: 'a' }, { id: 'dr', draft: true, folder: false }], cards: ['a'], sitemap: ['a'], itemList: list(['a']),
  }, root => assert.deepEqual(check(root, 'registry,itemlist'), [])));

  test('a draft with a hub card is a finding', () => withSite({
    tools: [{ id: 'a' }, { id: 'dr', draft: true }], cards: ['a', 'dr'], sitemap: ['a'], itemList: list(['a']),
  }, root => assert.deepEqual(check(root, 'registry'), ['registry: draft tool dr has a hub card'])));

  test('a draft in the sitemap is a finding', () => withSite({
    tools: [{ id: 'a' }, { id: 'dr', draft: true }], cards: ['a'], sitemap: ['a', 'dr'], itemList: list(['a']),
  }, root => assert.deepEqual(check(root, 'registry'), ['registry: draft tool dr is in the sitemap'])));

  test('a non-draft tool keeps today\'s rules: no card and no sitemap URL are findings', () => withSite({
    tools: [{ id: 'a' }, { id: 'b' }], cards: ['a'], sitemap: ['a'], itemList: list(['a']),
  }, root => assert.deepEqual(check(root, 'registry').sort(), [
    'registry: tools/b/ has no hub card',
    'registry: tools/b/ is missing from the sitemap',
  ])));

  test('a non-draft entry without a folder is still a finding', () => withSite({
    tools: [{ id: 'a' }, { id: 'ghost', folder: false }], cards: ['a'], sitemap: ['a'], itemList: list(['a']),
  }, root => assert.ok(check(root, 'registry').includes('registry: OT_TOOLS lists ghost but tools/ghost/ does not exist'))));

  test('a release value other than draft is a finding', () => withSite({
    tools: [{ id: 'a', release: 'beta' }], cards: ['a'], sitemap: ['a'], itemList: list(['a']),
  }, root => assert.ok(check(root, 'registry').some(m => /release must be 'draft' or absent, got "beta"/.test(m)))));
});

describe('check-tools itemlist', () => {
  const base = { tools: [{ id: 'a' }, { id: 'b' }, { id: 'dr', draft: true }], cards: ['b', 'a'], sitemap: ['a', 'b'] };

  test('matches: hub order, drafts left out', () => withSite({ ...base, itemList: list(['b', 'a']) },
    root => assert.deepEqual(check(root, 'itemlist'), [])));

  test('a wrong numberOfItems is a finding', () => withSite({ ...base, itemList: { ...list(['b', 'a']), numberOfItems: 114 } },
    root => assert.ok(check(root, 'itemlist').some(m => /numberOfItems is 114, expected 2/.test(m)))));

  test('a missing url is a finding', () => withSite({ ...base, itemList: list(['b']) },
    root => assert.ok(check(root, 'itemlist').some(m => /lists 1 urls, expected 2/.test(m)))));

  test('a draft listed in the ItemList is a finding', () => withSite({ ...base, itemList: list(['b', 'a', 'dr']) },
    root => assert.ok(check(root, 'itemlist').some(m => /numberOfItems is 3, expected 2/.test(m)))));

  test('the right urls in the wrong order are a finding', () => withSite({ ...base, itemList: list(['a', 'b']) },
    root => assert.ok(check(root, 'itemlist').some(m => /ItemList url #1 is .*\/a\/, expected .*\/b\//.test(m)))));

  test('no ItemList block is a finding', () => withSite({ ...base, itemList: null },
    root => assert.deepEqual(check(root, 'itemlist'), ['itemlist: no ItemList ld+json block'])));
});

describe('gen-hub-jsonld', () => {
  test('rewrite() builds the block from the registry and the hub order; a second pass changes nothing', () => {
    const gen = require(path.join(SCRIPTS, 'gen-hub-jsonld.js'));
    const registry = require('../lib/tool-registry');
    const root = makeSite({ tools: [{ id: 'a' }, { id: 'b' }, { id: 'dr', draft: true }], cards: ['b', 'a'], sitemap: ['a', 'b'], itemList: { numberOfItems: 114, itemListElement: [] } });
    try {
      const otList = registry.loadFromFile(path.join(root, 'js', 'common.js'));
      const hub = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
      const next = gen.rewrite(hub, otList);
      const blk = gen.findItemList(next);
      assert.equal(blk.data.numberOfItems, 2);
      assert.deepEqual(blk.data.itemListElement, urlsOf(['b', 'a']));
      assert.equal(blk.data.name, 'Hub', 'the list name is kept');
      assert.equal(gen.rewrite(next, otList), next);
      assert.equal(gen.rewrite('<html></html>', otList), null);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('a name can never close the script element', () => {
    const gen = require(path.join(SCRIPTS, 'gen-hub-jsonld.js'));
    const hub = `<script type="application/ld+json">${JSON.stringify({ '@type': 'ItemList' })}</script><section class="category-section" data-category="X"><a href="tools/a/" class="tool-card"></a></section>`;
    const next = gen.rewrite(hub, [{ name: 'x</script><b>', path: 'a', release: null }]);
    assert.equal((next.match(/<\/script>/g) || []).length, 1);
    assert.equal(gen.findItemList(next).data.itemListElement[0].name, 'x</script><b>');
  });

  test('the repo\'s own hub ItemList is current', () => {
    const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'gen-hub-jsonld.js')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
});
