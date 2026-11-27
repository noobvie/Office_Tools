'use strict';

// The files the tool states leave for nginx in the toolstate directory
// (/var/lib/office-tools/toolstate, owned by the service user, 0755):
//
//   <tool id>     exists while the tool is not live. nginx only tests that it exists
//                 (lib/nginx_toolstate.sh) and then asks the backend's renderer for the
//                 status and body. The content (the state name) is for a person reading it.
//   sitemap.xml   the static sitemap minus the hidden and retired tools; nginx serves it in
//                 place of the static file while it exists. Removed when nothing is taken
//                 out, so a deploy that changes the static sitemap is never shadowed by a
//                 stale copy.
//
// Every write goes to a dot-prefixed temporary file in the same directory and is renamed
// over the target, so nginx never sees a half-written sitemap. A tool id cannot contain a
// dot, so neither the temporary files nor sitemap.xml can ever be taken for a marker.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ID_RE = /^[a-z0-9-]+$/;
const SITEMAP = 'sitemap.xml';
const DEFAULT_STATE_DIR = '/var/lib/office-tools/toolstate';
const URL_BLOCK_RE = /[ \t]*<url>[\s\S]*?<\/url>[ \t]*(?:\r?\n)?/g;
const LOC_RE = /<loc>\s*([^<\s]+)\s*<\/loc>/;
const TOOL_PATH_RE = /^\/tools\/([a-z0-9-]+)\/$/;

function writeAtomic(dir, name, content) {
  const tmp = path.join(dir, `.${name}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { mode: 0o644, flag: 'wx' });
    fs.renameSync(tmp, path.join(dir, name));
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* never created, or already renamed */ }
    throw e;
  }
}

function readOrNull(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

function unlinkIfPresent(file) {
  try { fs.unlinkSync(file); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

/** Tool ids that currently have a marker. */
function listMarkers(dir) {
  return fs.readdirSync(dir).filter(n => ID_RE.test(n));
}

/**
 * Make the markers match `wanted` (Map id → state): write the missing or changed ones,
 * remove every other marker. Throws on an I/O error (the caller reports it).
 */
function syncMarkers(dir, wanted) {
  const written = [];
  const removed = [];
  for (const [id, state] of wanted) {
    if (!ID_RE.test(id)) continue;
    const body = `${state}\n`;
    if (readOrNull(path.join(dir, id)) === body) continue;
    writeAtomic(dir, id, body);
    written.push(id);
  }
  for (const id of listMarkers(dir)) {
    if (wanted.has(id)) continue;
    if (unlinkIfPresent(path.join(dir, id))) removed.push(id);
  }
  return { written, removed, count: wanted.size };
}

/**
 * The sitemap text without the <url> entries of the given tool ids. An entry is a tool's
 * when its <loc> path is exactly /tools/<id>/; everything else is kept byte for byte.
 */
function filterSitemap(xml, removedIds) {
  return String(xml).replace(URL_BLOCK_RE, block => {
    const m = LOC_RE.exec(block);
    if (!m) return block;
    let p;
    try { p = new URL(m[1]).pathname; } catch { return block; }
    const t = TOOL_PATH_RE.exec(p);
    return t && removedIds.has(t[1]) ? '' : block;
  });
}

/**
 * Write toolstate/sitemap.xml from the static sitemap minus `removedIds`, or remove it when
 * the set is empty. Returns {written|removed|unchanged, entries}. Throws on an I/O error,
 * including a missing static sitemap while something has to be taken out of it.
 */
function writeSitemap(dir, staticFile, removedIds) {
  const target = path.join(dir, SITEMAP);
  if (!removedIds.size) return { action: unlinkIfPresent(target) ? 'removed' : 'unchanged', taken: [] };
  const xml = fs.readFileSync(staticFile, 'utf8');
  const out = filterSitemap(xml, removedIds);
  const taken = [...removedIds].filter(id => xml.includes(`/tools/${id}/</loc>`));
  if (readOrNull(target) === out) return { action: 'unchanged', taken };
  writeAtomic(dir, SITEMAP, out);
  return { action: 'written', taken };
}

module.exports = { DEFAULT_STATE_DIR, SITEMAP, writeAtomic, listMarkers, syncMarkers, filterSitemap, writeSitemap };
