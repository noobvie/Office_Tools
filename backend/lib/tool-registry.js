'use strict';

// The ONE parser of OT_TOOLS, the tool registry in js/common.js.
//
// common.js is browser code (it touches `window`/`document`), so it cannot be
// require()d. The array literal is cut out of the text and evaluated as data in an
// empty vm context: no globals, a 1 s timeout. A regex per field would break on a
// comma or quote inside a desc, and a JSON.parse would reject the JS object syntax.
//
// Used by scripts/check-tools.js (the sweep) and by the backend (the set of valid
// tool ids). Nothing else may keep its own copy of this parser.

const fs   = require('fs');
const path = require('path');
const vm   = require('vm');

const ARRAY_RE = /const OT_TOOLS\s*=\s*(\[[\s\S]*?\n\]);/;
const ID_RE    = /^[a-z0-9-]+$/;

/**
 * @param {string} jsText  contents of js/common.js
 * @returns {{list: Array<{name,path,cat,icon,desc,isNew:boolean,release:(string|null)}>, line:number}}
 *   `line` is where the array starts (1-based), for findings. String fields are passed
 *   through unchanged (a missing one stays undefined) so check-tools can report it;
 *   `isNew` is strictly `true` or false, `release` is the raw value or null.
 * @throws if the array is missing, is not an array, or holds a non-object entry.
 */
function parseWithLine(jsText) {
  const m = ARRAY_RE.exec(String(jsText));
  if (!m) throw new Error('js/common.js: could not find `const OT_TOOLS = [ … ];`');
  const raw = vm.runInNewContext('(' + m[1] + ')', {}, { timeout: 1000 });
  if (!Array.isArray(raw)) throw new Error('OT_TOOLS is not an array');
  // A plain loop, not raw.map(): map() on the sandbox's array would hand back a
  // foreign-realm array whose prototype is not this realm's Array.prototype.
  const list = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i];
    if (!t || typeof t !== 'object') throw new Error(`OT_TOOLS[${i}] is not an object`);
    list.push({
      name: t.name, path: t.path, cat: t.cat, icon: t.icon, desc: t.desc,
      isNew: t.isNew === true,
      release: t.release === undefined || t.release === null ? null : t.release,
    });
  }
  return { list, line: jsText.slice(0, m.index).split('\n').length };
}

/** OT_TOOLS entries from js/common.js text. */
function parse(jsText) { return parseWithLine(jsText).list; }

/** Read and parse a js/common.js file. Throws on a read or parse failure. */
function loadFromFile(file) { return parse(fs.readFileSync(file, 'utf8')); }

/**
 * The deployed registry for a list of candidate `tools/` directories (the dirs the
 * backend has always been pointed at): js/common.js sits next to each one. The first
 * candidate whose common.js parses to a non-empty list wins; null when none does.
 */
function loadFromToolsDirs(dirs) {
  for (const dir of dirs) {
    try {
      const list = loadFromFile(path.join(dir, '..', 'js', 'common.js'));
      if (list.length) return list;
    } catch { /* unreadable or unparsable: try the next candidate */ }
  }
  return null;
}

/**
 * Where the deployed tools/ directory may be, in order: TOOLS_DIR (env), deploy.sh's
 * WEB_ROOT, then the repo checkout next to this backend (local dev and tests).
 */
function defaultToolsDirs(env = process.env) {
  return [
    String(env.TOOLS_DIR || '').trim(),
    '/var/www/office-tools/tools',
    path.join(__dirname, '..', '..', 'tools'),
  ].filter(Boolean);
}

/** The first candidate tools/ directory with a js/common.js beside it (the deployed site
 *  root is its parent), as an absolute path; null when there is none. */
function findToolsDir(dirs) {
  for (const dir of dirs) {
    if (fs.existsSync(path.join(dir, '..', 'js', 'common.js'))) return path.resolve(dir);
  }
  return null;
}

/** Tool ids (well-formed only) as a Set; drafts are excluded unless `drafts` is true. */
function ids(list, { drafts = false } = {}) {
  return new Set(list
    .filter(t => typeof t.path === 'string' && ID_RE.test(t.path) && (drafts || t.release !== 'draft'))
    .map(t => t.path));
}

module.exports = { parse, parseWithLine, loadFromFile, loadFromToolsDirs, defaultToolsDirs, findToolsDir, ids, ID_RE };
