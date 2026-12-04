'use strict';

// The page served at /tools/<id>/ while a tool is in maintenance, paused or hidden.
//
// It KEEPS the tool's own SEO content, cut from the deployed tools/<id>/index.html: the
// <title>, the description/keywords/robots/Open Graph/Twitter meta tags, the canonical
// link, every ld+json block, the favicon, the theme init and the site stylesheet, then
// the site header, .tool-header, .tool-about and .page-tags. The tool UI and the page's
// scripts are left out; a notice and links to related live tools take their place. A bare
// "unavailable" page would read as a soft 404 and cost the URL its ranking.
//
// The cut parts are the operator's own deployed files; the operator message and every
// registry value are escaped here. The parts are cached per (file, mtime).

const fs = require('fs');
const path = require('path');

const HEAD_RE = /<head\b[^>]*>([\s\S]*?)<\/head>/i;
const HTML_TAG_RE = /<html\b([^>]*)>/i;
const META_KEEP_RE = /\b(?:name|property)\s*=\s*["'](?:description|keywords|robots|og:[\w:]+|twitter:[\w:]+)["']/i;
const ROBOTS_RE = /\bname\s*=\s*["']robots["']/i;
const MAX_CACHE = 400;

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * The outer HTML of the first <tag class="… cls …"> element, nesting of the same tag
 * counted; '' when absent or unbalanced. Linear: one scan from the opening tag.
 */
function element(html, tag, cls) {
  const open = new RegExp(`<${tag}\\b[^>]*\\bclass\\s*=\\s*["'](?:[^"']*\\s)?${cls}(?:\\s[^"']*)?["'][^>]*>`, 'i').exec(html);
  if (!open) return '';
  const scan = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
  scan.lastIndex = open.index + open[0].length;
  let depth = 1;
  for (let m = scan.exec(html); m; m = scan.exec(html)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return html.slice(open.index, scan.lastIndex);
  }
  return '';
}

/** The SEO and layout parts of a tool page (see the header comment). */
function extractParts(html) {
  const head = (HEAD_RE.exec(html) || [])[1] || '';
  const attr = (HTML_TAG_RE.exec(html) || [])[1] || '';
  const pick = re => (re.exec(head) || [])[0] || '';
  return {
    lang: (/\blang\s*=\s*["']([A-Za-z-]{2,20})["']/.exec(attr) || [])[1] || 'en',
    title: pick(/<title\b[^>]*>[\s\S]*?<\/title>/i),
    metas: (head.match(/<meta\b[^>]*>/gi) || []).filter(m => META_KEEP_RE.test(m)),
    canonical: pick(/<link\b[^>]*\brel\s*=\s*["']canonical["'][^>]*>/i),
    icon: pick(/<link\b[^>]*\brel\s*=\s*["']icon["'][^>]*>/i),
    ldjson: head.match(/<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi) || [],
    themeInit: (head.match(/<script>[^<]*<\/script>/gi) || []).find(s => s.includes('ot-theme')) || '',
    stylesheet: pick(/<link\b[^>]*\brel\s*=\s*["']stylesheet["'][^>]*\bhref\s*=\s*["']\.\.\/\.\.\/css\/style\.css["'][^>]*>/i),
    siteHeader: element(html, 'header', 'site-header'),
    toolHeader: element(html, 'div', 'tool-header'),
    toolAbout: element(html, 'section', 'tool-about'),
    pageTags: element(html, 'div', 'page-tags'),
  };
}

const NOTICE = {
  maintenance: { h: 'Down for maintenance', p: 'This tool is being worked on and will be back shortly.' },
  paused: { h: 'Temporarily unavailable', p: 'This tool is paused for now.' },
  hidden: { h: 'Not available', p: 'This tool is not available at the moment.' },
};

function utc(ms) {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function noticeHtml(state) {
  const n = NOTICE[state.state] || NOTICE.paused;
  const lines = [`<h2>${esc(n.h)}</h2>`, `<p>${esc(n.p)}</p>`];
  if (state.state === 'maintenance' && Number.isFinite(state.until)) lines.push(`<p>Expected back by <strong>${esc(utc(state.until))}</strong>.</p>`);
  for (const para of String(state.message || '').split(/\n+/).map(s => s.trim()).filter(Boolean)) lines.push(`<p>${esc(para)}</p>`);
  lines.push('<p>Try one of the related tools below, or <a href="../../">browse all tools</a>.</p>');
  return `<section class="card tool-state-notice" role="status">\n    ${lines.join('\n    ')}\n  </section>`;
}

// The same markup as autoRelatedTools() in js/common.js; an element with this id makes
// common.js leave it alone.
function relatedHtml(related) {
  const cards = related.map(t => `<a href="../${esc(t.path)}/" class="related-card"><span class="related-icon">${esc(t.icon)}</span>`
    + `<div><div class="related-name">${esc(t.name)}</div>${t.desc ? `<div class="related-desc">${esc(t.desc)}</div>` : ''}</div></a>`);
  if (!cards.length) cards.push('<a href="../../" class="related-card"><span class="related-icon">🛠️</span><div><div class="related-name">All tools</div></div></a>');
  return `<section class="tool-related" id="related-tools"><h2>Related Tools</h2><div class="related-grid">${cards.join('')}</div></section>`;
}

/**
 * @param {object} parts   extractParts() of the tool page ({} when the page is gone)
 * @param {object} tool    the registry entry ({path, name, desc, …}) or null
 * @param {object} state   effective state {state, until, message}
 * @param {Array} related  registry entries to link to
 */
function buildShell({ parts = {}, tool = null, id, state, related = [] }) {
  const name = tool?.name || id;
  const noindex = state.state === 'hidden';
  const metas = (parts.metas || []).filter(m => !(noindex && ROBOTS_RE.test(m)));
  if (!metas.some(m => /\bname\s*=\s*["']description["']/i.test(m)) && tool?.desc) metas.unshift(`<meta name="description" content="${esc(tool.desc)}">`);
  if (noindex) metas.push('<meta name="robots" content="noindex">');
  const head = [
    '<meta charset="UTF-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
    parts.title || `<title>${esc(name)} | Office Tools</title>`,
    ...metas, parts.canonical, ...(parts.ldjson || []),
    parts.icon || '<link rel="icon" type="image/svg+xml" href="../../favicon.svg">',
    parts.themeInit, parts.stylesheet || '<link rel="stylesheet" href="../../css/style.css">',
  ].filter(Boolean);
  const header = parts.siteHeader || `<header class="site-header">\n  <a href="../../" class="header-logo"><span class="logo-icon">🛠️</span> Office Tools</a>\n  <span class="header-tool-name">${esc(name)}</span>\n  <div class="header-actions"><button class="theme-toggle" id="themeToggle"></button></div>\n</header>`;
  const main = [
    parts.toolHeader || `<div class="tool-header"><h1>${esc(name)}</h1>${tool?.desc ? `<p>${esc(tool.desc)}</p>` : ''}</div>`,
    noticeHtml(state), parts.toolAbout, relatedHtml(related), parts.pageTags,
  ].filter(Boolean);
  return `<!DOCTYPE html>
<html lang="${esc(parts.lang || 'en')}" data-theme="matrix">
<head>
  ${head.join('\n  ')}
</head>
<body>

${header}

<main class="tool-main">
  ${main.join('\n\n  ')}
</main>

<script src="../../js/config.js"></script>
<script src="../../js/common.js"></script>
</body>
</html>
`;
}

/** Reads tools/<id>/index.html under `toolsDir`, parts cached per mtime. */
function makeShellRenderer({ toolsDir }) {
  const cache = new Map();
  const root = toolsDir ? path.resolve(toolsDir) : null;
  function parts(id) {
    if (!root) return { parts: {}, exists: false };
    const file = path.join(root, id, 'index.html');
    let st;
    try { st = fs.statSync(file); } catch { cache.delete(id); return { parts: {}, exists: false }; }
    const hit = cache.get(id);
    if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return { parts: hit.parts, exists: true, file };
    const p = extractParts(fs.readFileSync(file, 'utf8'));
    if (cache.size >= MAX_CACHE) cache.clear();
    cache.set(id, { mtime: st.mtimeMs, size: st.size, parts: p });
    return { parts: p, exists: true, file };
  }
  return {
    parts,
    render: ({ id, tool, state, related }) => buildShell({ parts: parts(id).parts, tool, id, state, related }),
  };
}

module.exports = { extractParts, buildShell, makeShellRenderer, element, esc };
