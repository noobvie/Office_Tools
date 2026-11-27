'use strict';

// lib/tool-shell.js: the shell keeps the tool page's SEO content and drops its UI and
// scripts. Fixture: a real tool page (tools/dns-lookup/index.html, copied).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { extractParts, buildShell, element, makeShellRenderer } = require('../lib/tool-shell');

const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'tool-page-dns-lookup.html'), 'utf8');
const TOOL = { path: 'dns-lookup', name: 'DNS Lookup', icon: '📋', desc: 'Query DNS records', cat: '🌐 Network & Web' };
const RELATED = [{ path: 'reverse-dns', name: 'Reverse <DNS>', icon: '🔁', desc: 'PTR "lookup"' }];
const T = Date.UTC(2026, 10, 21, 18, 30);

const between = (s, a, b) => s.slice(s.indexOf(a), s.indexOf(b, s.indexOf(a)) + b.length);

test('extractParts finds every SEO part of the real page', () => {
  const p = extractParts(FIXTURE);
  assert.equal(p.lang, 'en');
  assert.match(p.title, /^<title>DNS Lookup — Query DNS Records for Any Domain \| Office Tools<\/title>$/);
  assert.ok(p.metas.some(m => m.includes('name="description"')));
  assert.ok(p.metas.some(m => m.includes('name="keywords"')));
  assert.ok(p.metas.some(m => m.includes('name="robots"')));
  assert.ok(p.metas.some(m => m.includes('property="og:url"')));
  assert.ok(p.metas.some(m => m.includes('name="twitter:card"')));
  assert.ok(!p.metas.some(m => m.includes('charset') || m.includes('viewport')), 'charset/viewport are written by the shell itself');
  assert.equal(p.canonical, '<link rel="canonical" href="https://tools.grin.money/tools/dns-lookup/">');
  assert.equal(p.ldjson.length, 2);
  for (const block of p.ldjson) JSON.parse(block.replace(/^<script[^>]*>/, '').replace(/<\/script>$/, ''));
  assert.match(p.themeInit, /ot-theme/);
  assert.equal(p.stylesheet, '<link rel="stylesheet" href="../../css/style.css">');
  assert.match(p.icon, /favicon\.svg/);
  assert.match(p.siteHeader, /^<header class="site-header">[\s\S]*<\/header>$/);
  assert.equal(p.toolHeader, between(FIXTURE, '<div class="tool-header">', '</div>'));
  assert.equal(p.toolAbout, between(FIXTURE, '<section class="tool-about">', '</section>'));
  assert.match(p.pageTags, /^<div class="page-tags">[\s\S]*nslookup online[\s\S]*<\/div>$/);
});

test('element() counts nesting and ignores a longer class name', () => {
  const html = '<div class="tool-header-icon">x</div><div class="a tool-header b"><div>in</div><p>t</p></div><div>after</div>';
  assert.equal(element(html, 'div', 'tool-header'), '<div class="a tool-header b"><div>in</div><p>t</p></div>');
  assert.equal(element('<div class="tool-header"><div>unclosed', 'div', 'tool-header'), '');
  assert.equal(element('<p>none</p>', 'div', 'tool-header'), '');
});

for (const state of ['maintenance', 'paused', 'hidden']) {
  test(`shell (${state}) keeps the SEO tags and drops the tool UI and scripts`, () => {
    const html = buildShell({ parts: extractParts(FIXTURE), tool: TOOL, id: 'dns-lookup', state: { state, until: state === 'maintenance' ? T : null, message: 'Back <script>alert(1)</script> soon\nSecond "line"' }, related: RELATED });
    const p = extractParts(FIXTURE);
    for (const part of [p.title, p.canonical, ...p.ldjson, p.toolHeader, p.toolAbout, p.pageTags, p.themeInit, p.stylesheet]) {
      assert.ok(html.includes(part), `keeps ${part.slice(0, 50)}`);
    }
    assert.ok(html.includes(p.metas.find(m => m.includes('name="description"'))));
    assert.ok(!html.includes('id="dnsHost"'), 'the tool UI is gone');
    assert.ok(!html.includes("const API = "), 'the page script is gone');
    assert.ok(!html.includes('<script>alert(1)'), 'the operator message is text');
    assert.ok(html.includes('Back &lt;script&gt;alert(1)&lt;/script&gt; soon'));
    assert.ok(html.includes('<p>Second &quot;line&quot;</p>'));
    assert.ok(html.includes('<section class="tool-related" id="related-tools">'), 'common.js leaves the related tools alone');
    assert.ok(html.includes('<div class="related-name">Reverse &lt;DNS&gt;</div>'));
    assert.ok(html.includes('href="../reverse-dns/"'));
    assert.ok(html.includes('<script src="../../js/common.js"></script>'));
    assert.ok(html.indexOf(p.themeInit) < html.indexOf(p.stylesheet), 'theme init before the stylesheet');
    if (state === 'maintenance') assert.ok(html.includes('2026-11-21 18:30 UTC'));
    if (state === 'hidden') {
      assert.ok(html.includes('<meta name="robots" content="noindex">'));
      assert.ok(!html.includes('content="index, follow"'));
    } else {
      assert.ok(html.includes('<meta name="robots" content="index, follow">'));
    }
  });
}

test('a tool whose page is gone still gets a shell from the registry', () => {
  const html = buildShell({ parts: {}, tool: TOOL, id: 'dns-lookup', state: { state: 'paused', until: null, message: '' }, related: [] });
  assert.ok(html.includes('<title>DNS Lookup | Office Tools</title>'));
  assert.ok(html.includes('<meta name="description" content="Query DNS records">'));
  assert.ok(html.includes('class="related-name">All tools<'));
  const bare = buildShell({ parts: {}, tool: null, id: 'x-y', state: { state: 'hidden' }, related: [] });
  assert.ok(bare.includes('<title>x-y | Office Tools</title>'));
});

test('every real tool page yields a title, canonical, tool header and description', () => {
  const tools = path.join(__dirname, '..', '..', 'tools');
  const r = makeShellRenderer({ toolsDir: tools });
  let n = 0;
  for (const id of fs.readdirSync(tools)) {
    const { parts, exists } = r.parts(id);
    if (!exists) continue;
    n++;
    assert.ok(parts.title, `${id}: title`);
    assert.ok(parts.canonical.includes(`/tools/${id}/`), `${id}: canonical`);
    assert.ok(parts.toolHeader, `${id}: .tool-header`);
    assert.ok(parts.metas.some(m => m.includes('name="description"')), `${id}: description`);
    assert.ok(parts.stylesheet, `${id}: site stylesheet`);
  }
  assert.ok(n > 100);
  assert.equal(r.parts('no-such-tool').exists, false);
});
