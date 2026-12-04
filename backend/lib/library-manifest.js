'use strict';

// The Offline library engine: sidecar validation, publishing uploaded files, and the
// manifest.json that the YouTube Downloader page reads. Node built-ins only, because
// deploy runs it from the repo copy (node "$REPO_DIR/backend/lib/library-manifest.js" …),
// which exists even on a box without the optional backend's node_modules, and
// scripts/library-fetch.js requires it on the operator's home PC so there is one validator.
//
// Layout under <root> (/opt/office-tools/library on the VPS):
//   incoming/<topic>/<name>.<ext> + <name>.<ext>.meta.json   uploads, never served
//   files/<topic>/…                                          served by nginx (extension allow-list)
//   files/<topic>/topic.meta.json                            {title, description, order}, optional
//   manifest.json                                            written atomically (tmp + rename)
//
// Everything read from disk is untrusted: every path is lstat-ed and a symlink is refused
// (nginx also runs disable_symlinks on), names must match NAME_RE / TOPIC_RE, every joined
// path is checked to sit exactly at <dir>/<topic>/<name>, and `bytes` always comes from
// stat, never from the sidecar. A file with more than one hard link is refused: publish
// chmods and chowns what it moves, and on a shared inode that would expose the other name.
// `--from` may be a folder the SSH user owns, so between the scan and the move that user can
// swap a file for a symlink or another file: the move re-checks the device + inode the scan
// recorded, and the cross-filesystem copy reads from a descriptor opened without following
// symlinks, never from the path.
//
// CLI (exit 0 ok, 1 refused or failed, 2 usage):
//   node library-manifest.js publish --root <dir> [--from <dir>] [--replace] [--base <base>]
//   node library-manifest.js build   --root <dir> --base <base> [--dry-run]
//   node library-manifest.js list    --root <dir>
// publish exits 1 when any upload was left behind, after still rebuilding the manifest.
// Without --base, publish keeps the base of the current manifest (else the main-domain path).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeAtomic } = require('./tool-state-files');

const EXTS = Object.freeze({ mp4: 'video', webm: 'video', m4a: 'audio', mp3: 'audio', opus: 'audio', ogg: 'audio', zim: 'zim', pdf: 'document', epub: 'document' });
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,150}\.(mp4|m4a|mp3|webm|opus|ogg|zim|pdf|epub)$/;
const TOPIC_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SIDECAR_SUFFIX = '.meta.json';
const TOPIC_META = 'topic.meta.json';
const MANIFEST = 'manifest.json';
const MAIN_BASE = '/offline-library/files/';
const HOST_BASE_RE = /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\/files\/$/;
const LIMITS = Object.freeze({ maxItems: 5000, maxTopics: 200, maxBytes: 2 * 1024 * 1024 });
const MAX_JSON_FILE = 64 * 1024;
const CONTROLS_RE = /[\u0000-\u001F\u007F-\u009F‪-‮⁦-⁩]/g;

const CC = 'https://creativecommons.org/';
const LICENCES = Object.freeze({
  'CC0-1.0':          { label: 'CC0 1.0',          url: `${CC}publicdomain/zero/1.0/` },
  'CC-BY-3.0':        { label: 'CC BY 3.0',        url: `${CC}licenses/by/3.0/` },
  'CC-BY-4.0':        { label: 'CC BY 4.0',        url: `${CC}licenses/by/4.0/` },
  'CC-BY-SA-3.0':     { label: 'CC BY-SA 3.0',     url: `${CC}licenses/by-sa/3.0/` },
  'CC-BY-SA-4.0':     { label: 'CC BY-SA 4.0',     url: `${CC}licenses/by-sa/4.0/` },
  'CC-BY-NC-4.0':     { label: 'CC BY-NC 4.0',     url: `${CC}licenses/by-nc/4.0/` },
  'CC-BY-NC-SA-4.0':  { label: 'CC BY-NC-SA 4.0',  url: `${CC}licenses/by-nc-sa/4.0/` },
  'CC-BY-ND-4.0':     { label: 'CC BY-ND 4.0',     url: `${CC}licenses/by-nd/4.0/` },
  'CC-BY-NC-ND-4.0':  { label: 'CC BY-NC-ND 4.0',  url: `${CC}licenses/by-nc-nd/4.0/` },
  'public-domain':    { label: 'Public domain',    url: '' },
  'permission':       { label: 'Used with permission', url: '' },
  'own-work':         { label: 'Own work',         url: '' },
});

const isValidName = n => typeof n === 'string' && NAME_RE.test(n) && !n.includes('..');
const isValidTopic = t => typeof t === 'string' && TOPIC_RE.test(t);
const clean = v => String(v).replace(CONTROLS_RE, '').trim();
const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const validateBase = b => b === MAIN_BASE || (typeof b === 'string' && HOST_BASE_RE.test(b));

/** <dir>/<topic>/<name>, or throws when the names are invalid or the join leaves that exact spot. */
function itemPath(dir, topic, name) {
  if (!isValidTopic(topic)) throw new Error(`bad topic name: ${JSON.stringify(topic)}`);
  const base = name.endsWith(SIDECAR_SUFFIX) ? name.slice(0, -SIDECAR_SUFFIX.length) : name;
  if (name !== TOPIC_META && !isValidName(base)) throw new Error(`bad file name: ${JSON.stringify(name)}`);
  const p = path.join(dir, topic, name);
  const rel = path.relative(path.resolve(dir), path.resolve(p));
  if (path.isAbsolute(rel) || rel !== `${topic}${path.sep}${name}`) throw new Error(`path escapes ${dir}: ${JSON.stringify(name)}`);
  return p;
}

function lstatOrNull(p) {
  try { return fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

/** lstat with bigint fields, so dev/ino compare exactly (Windows file ids exceed 2^53). */
function lstatBig(p) {
  try { return fs.lstatSync(p, { bigint: true }); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

/** The identity publish re-checks before it moves a file. */
const identOf = st => `${st.dev}:${st.ino}`;

/** Why a stat result may not be published as-is, or '' when it may. */
function fileProblem(st) {
  if (st.isSymbolicLink()) return 'symlink refused';
  if (!st.isFile()) return 'not a regular file';
  if (Number(st.nlink) !== 1) return 'hard-linked file refused (more than one link)';
  return '';
}

/** A JSON file → { value, st }; refuses a symlink, a non-regular or hard-linked file, or one over MAX_JSON_FILE. */
function readJsonEntry(p) {
  const st = lstatBig(p);
  if (!st) throw new Error('missing');
  const problem = fileProblem(st);
  if (problem) throw new Error(problem);
  if (Number(st.size) > MAX_JSON_FILE) throw new Error(`larger than ${MAX_JSON_FILE} bytes`);
  try { return { value: JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')), st }; } catch (e) { throw new Error(`not valid JSON (${e.message})`); }
}

const readJsonFile = p => readJsonEntry(p).value;

/** Optional string field: '' when absent, an error when present but not a string or too long. */
function optString(src, key, max, errors) {
  if (src[key] === undefined || src[key] === null) return '';
  if (typeof src[key] !== 'string') { errors.push(`${key} must be a string`); return ''; }
  const v = clean(src[key]);
  if (v.length > max) errors.push(`${key} longer than ${max} characters`);
  return v;
}

/** One sidecar object → { ok: true, value } or { ok: false, errors }. Unknown keys are ignored. */
function validateSidecar(obj) {
  if (!isPlainObject(obj)) return { ok: false, errors: ['sidecar must be a JSON object'] };
  const errors = [];
  const title = optString(obj, 'title', 200, errors);
  if (!title) errors.push('title is required');

  let source_url = optString(obj, 'source_url', 2048, errors);
  if (!source_url) errors.push('source_url is required');
  else {
    let u = null;
    try { u = new URL(source_url); } catch { /* reported below */ }
    if (!u || u.protocol !== 'https:' || !source_url.toLowerCase().startsWith('https://')) errors.push('source_url must be an https:// URL');
    else if (u.href.length > 2048) errors.push('source_url longer than 2048 characters');
    else source_url = u.href;
  }

  const licence = typeof obj.licence === 'string' ? clean(obj.licence) : '';
  if (!Object.hasOwn(LICENCES, licence)) errors.push(`licence must be one of ${Object.keys(LICENCES).join(', ')}`);
  const licence_note = optString(obj, 'licence_note', 500, errors);
  if (licence === 'permission' && !licence_note) errors.push('licence "permission" needs licence_note (who granted it)');

  const author = optString(obj, 'author', 200, errors);
  const source_name = optString(obj, 'source_name', 200, errors);
  const description = optString(obj, 'description', 1000, errors);
  const lang = optString(obj, 'lang', 3, errors).toLowerCase();
  if (lang && !/^[a-z]{2,3}$/.test(lang)) errors.push('lang must be a 2-3 letter code');

  let duration_s = null;
  if (obj.duration_s !== undefined && obj.duration_s !== null) {
    if (!Number.isInteger(obj.duration_s) || obj.duration_s < 0 || obj.duration_s > 86400) errors.push('duration_s must be an integer 0..86400');
    else duration_s = obj.duration_s;
  }

  const added = optString(obj, 'added', 10, errors);
  if (added && !(/^\d{4}-\d{2}-\d{2}$/.test(added) && new Date(`${added}T00:00:00Z`).toISOString().startsWith(added))) errors.push('added must be a date YYYY-MM-DD');

  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { title, source_url, source_name, author, licence, licence_note, description, lang, duration_s, added } };
}

/** topic.meta.json → { ok, value: {title, description, order} } (title '' = use the topic id). */
function validateTopicMeta(obj) {
  if (!isPlainObject(obj)) return { ok: false, errors: ['topic meta must be a JSON object'] };
  const errors = [];
  const title = optString(obj, 'title', 100, errors);
  const description = optString(obj, 'description', 1000, errors);
  let order = 0;
  if (obj.order !== undefined && obj.order !== null) {
    if (!Number.isInteger(obj.order) || Math.abs(obj.order) > 1000) errors.push('order must be an integer -1000..1000');
    else order = obj.order;
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: { title, description, order } };
}

/**
 * Read a <topic>/<file> tree. Returns { items, topics, rejects, idents }: items are valid
 * media + sidecar pairs, topics maps id → validated topic meta (or null), rejects lists every
 * entry that was refused with its reasons, idents maps "<topic>/<name>" of every accepted
 * file (media, sidecar, topic meta) to its "dev:ino". A missing directory reads as empty.
 */
function scanFiles(dir) {
  const items = [];
  const topics = new Map();
  const rejects = [];
  const idents = new Map();
  const reject = (rel, ...reasons) => rejects.push({ path: rel, reasons });
  const st = lstatOrNull(dir);
  if (!st) return { items, topics, rejects, idents };
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${dir} is not a plain directory`);

  for (const topic of fs.readdirSync(dir).sort()) {
    const tdir = path.join(dir, topic);
    const tst = fs.lstatSync(tdir);
    if (tst.isSymbolicLink()) { reject(topic, 'symlink refused'); continue; }
    if (!tst.isDirectory()) { reject(topic, 'not inside a topic folder'); continue; }
    if (!isValidTopic(topic)) { reject(topic, 'bad topic folder name (a-z 0-9 -, max 40)'); continue; }
    const names = fs.readdirSync(tdir).sort();
    const present = new Set(names);
    let meta = null;
    for (const name of names) {
      const rel = `${topic}/${name}`;
      if (name === TOPIC_META) {
        try {
          const entry = readJsonEntry(itemPath(dir, topic, name));
          const r = validateTopicMeta(entry.value);
          if (r.ok) { meta = r.value; idents.set(rel, identOf(entry.st)); } else reject(rel, ...r.errors);
        } catch (e) { reject(rel, e.message); }
        continue;
      }
      if (name.endsWith(SIDECAR_SUFFIX)) {
        if (!present.has(name.slice(0, -SIDECAR_SUFFIX.length))) reject(rel, 'sidecar without a media file');
        continue;
      }
      if (!isValidName(name)) { reject(rel, `bad file name (a-z 0-9 . _ -, one of .${Object.keys(EXTS).join(' .')})`); continue; }
      const p = itemPath(dir, topic, name);
      const fst = fs.lstatSync(p, { bigint: true });
      const problem = fileProblem(fst);
      if (problem) { reject(rel, problem); continue; }
      let sidecar;
      try { sidecar = readJsonEntry(itemPath(dir, topic, name + SIDECAR_SUFFIX)); } catch (e) { reject(rel, `sidecar ${name}${SIDECAR_SUFFIX}: ${e.message}`); continue; }
      const r = validateSidecar(sidecar.value);
      if (!r.ok) { reject(rel, ...r.errors); continue; }
      idents.set(rel, identOf(fst));
      idents.set(rel + SIDECAR_SUFFIX, identOf(sidecar.st));
      items.push({ topic, name, type: EXTS[name.slice(name.lastIndexOf('.') + 1)], bytes: Number(fst.size), meta: r.value });
    }
    topics.set(topic, meta);
  }
  return { items, topics, rejects, idents };
}

const FS_OPS = { renameSync: fs.renameSync, openSync: fs.openSync, fstatSync: fs.fstatSync, readSync: fs.readSync, writeSync: fs.writeSync, fsyncSync: fs.fsyncSync, closeSync: fs.closeSync, unlinkSync: fs.unlinkSync };
const CHANGED = 'changed since the scan; refused';

/**
 * Open src for the cross-filesystem copy without following a symlink. O_NOFOLLOW makes the
 * open itself fail on a link; where the platform has no O_NOFOLLOW (Windows) an lstat right
 * before the open stands in, and the fstat identity check in moveFile catches a later swap.
 */
function openNoFollow(src, ops) {
  const { O_RDONLY, O_NOFOLLOW } = fs.constants;
  if (O_NOFOLLOW !== undefined) {
    try { return ops.openSync(src, O_RDONLY | O_NOFOLLOW); } catch (e) { if (e.code === 'ELOOP') throw new Error('symlink refused'); throw e; }
  }
  const st = lstatBig(src);
  if (!st || st.isSymbolicLink()) throw new Error(st ? 'symlink refused' : CHANGED);
  return ops.openSync(src, 'r');
}

/**
 * Move src to dst; `ident` is the "dev:ino" the scan saw. The same-filesystem rename moves
 * the directory entry, so whatever sits at src at that moment is what arrives: dst is lstat-ed
 * after the rename and removed unless it is that same single-link regular file. Across
 * filesystems (EXDEV) the bytes come from a descriptor opened without following symlinks and
 * checked by fstat (regular, one link, same identity), into a dot-temp beside dst that is
 * fsynced and renamed; src is unlinked only after that.
 */
function moveFile(src, dst, ident, ops) {
  const pre = lstatBig(src);
  const preProblem = pre ? fileProblem(pre) : CHANGED;
  if (preProblem || identOf(pre) !== ident) throw new Error(preProblem || CHANGED);
  let renamed = true;
  try { ops.renameSync(src, dst); } catch (e) { if (e.code !== 'EXDEV') throw e; renamed = false; }
  if (renamed) {
    const st = lstatBig(dst);
    const problem = !st ? CHANGED : fileProblem(st) || (identOf(st) !== ident ? CHANGED : '');
    if (problem) {
      try { fs.unlinkSync(dst); } catch { /* already gone */ }
      throw new Error(`${problem} while moving; removed`);
    }
    return;
  }
  const tmp = path.join(path.dirname(dst), `.${path.basename(dst)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.part`);
  const input = openNoFollow(src, ops);
  let out = null;
  try {
    const st = ops.fstatSync(input, { bigint: true });
    const problem = fileProblem(st) || (identOf(st) !== ident ? CHANGED : '');
    if (problem) throw new Error(problem);
    out = ops.openSync(tmp, 'wx', 0o600);
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = ops.readSync(input, buf, 0, buf.length, null);
      if (n === 0) break;
      for (let off = 0; off < n;) off += ops.writeSync(out, buf, off, n - off);
    }
    ops.fsyncSync(out);
    ops.closeSync(out);
    out = null;
    ops.renameSync(tmp, dst);
  } catch (e) {
    if (out !== null) { try { ops.closeSync(out); } catch { /* already closed */ } }
    try { fs.unlinkSync(tmp); } catch { /* never created */ }
    throw e;
  } finally {
    ops.closeSync(input);
  }
  ops.unlinkSync(src);
}

/** Last check before a moved file is made public: still one regular file with a single link, else removed. */
function settle(p, mode) {
  const st = fs.lstatSync(p);
  const problem = fileProblem(st);
  if (problem) { fs.unlinkSync(p); throw new Error(`${problem} after moving; removed`); }
  fs.chmodSync(p, mode);
  if (typeof process.getuid === 'function' && process.getuid() === 0) fs.chownSync(p, 0, 0);
}

function ensureDir(p) {
  const st = lstatOrNull(p);
  if (st && (st.isSymbolicLink() || !st.isDirectory())) throw new Error(`${p} is not a plain directory`);
  if (!st) { fs.mkdirSync(p, { mode: 0o755 }); fs.chmodSync(p, 0o755); }
}

/**
 * Move every valid pair from `from` (default <root>/incoming) into <root>/files. Invalid
 * pairs stay where they are and come back in `skipped` with their reasons. An existing
 * published file is only overwritten with `replace`. `fsOps` overrides the move primitives.
 */
function publish({ root, from, replace = false, fsOps } = {}) {
  const ops = { ...FS_OPS, ...fsOps };
  const filesDir = path.join(root, 'files');
  const src = from ? path.resolve(from) : path.join(root, 'incoming');
  const rel = path.relative(path.resolve(filesDir), src);
  if (rel === '' || !(rel.startsWith('..') || path.isAbsolute(rel))) throw new Error('--from must not be the published files folder');
  ensureDir(filesDir);
  const scan = scanFiles(src);
  const published = [];
  const skipped = scan.rejects.map(r => ({ path: r.path, reasons: r.reasons }));

  const place = (topic, names) => {
    const tdir = path.join(filesDir, topic);
    ensureDir(tdir);
    const pairs = names.map(n => [itemPath(src, topic, n), itemPath(filesDir, topic, n), scan.idents.get(`${topic}/${n}`)]);
    for (const [, dst] of pairs) {
      const st = lstatOrNull(dst);
      if (st && (st.isSymbolicLink() || !st.isFile())) throw new Error(`${topic}/${path.basename(dst)} exists and is not a regular file`);
      if (st && !replace) throw new Error('already published (use --replace)');
    }
    // Sidecar first: a sidecar alone is never served, a media file alone would be.
    for (const [s, d, ident] of pairs.slice().reverse()) { moveFile(s, d, ident, ops); settle(d, 0o644); }
  };

  for (const it of scan.items) {
    try { place(it.topic, [it.name, it.name + SIDECAR_SUFFIX]); published.push(`${it.topic}/${it.name}`); }
    catch (e) { skipped.push({ path: `${it.topic}/${it.name}`, reasons: [e.message] }); }
  }
  for (const [topic, meta] of scan.topics) {
    if (meta) {
      try { place(topic, [TOPIC_META]); } catch (e) { skipped.push({ path: `${topic}/${TOPIC_META}`, reasons: [e.message] }); }
    }
    try { fs.rmdirSync(path.join(src, topic)); } catch { /* not empty: something was left behind */ }
  }
  return { published, skipped };
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Build the manifest object from <root>/files. Throws on a bad base or a cap. */
function build({ root, base, now = new Date(), limits = LIMITS }) {
  if (!validateBase(base)) throw new Error(`base must be ${MAIN_BASE} or https://<host>/files/`);
  const scan = scanFiles(path.join(root, 'files'));
  if (scan.items.length > limits.maxItems) throw new Error(`${scan.items.length} items, more than the cap of ${limits.maxItems}`);
  const topics = [];
  for (const [id, meta] of scan.topics) {
    const items = scan.items.filter(it => it.topic === id).map(({ topic, name, type, bytes, meta: m }) => {
      const lic = LICENCES[m.licence];
      return { file: `${topic}/${name}`, type, bytes, title: m.title, duration_s: m.duration_s,
        source_url: m.source_url, source_name: m.source_name, author: m.author,
        licence: m.licence, licence_label: lic.label, licence_url: lic.url, licence_note: m.licence_note,
        description: m.description, lang: m.lang, added: m.added };
    });
    if (!items.length) continue;
    items.sort((a, b) => byText(b.added, a.added) || byText(a.title, b.title) || byText(a.file, b.file));
    topics.push({ id, title: (meta && meta.title) || id, description: (meta && meta.description) || '', order: meta ? meta.order : 0, items });
  }
  if (topics.length > limits.maxTopics) throw new Error(`${topics.length} topics, more than the cap of ${limits.maxTopics}`);
  topics.sort((a, b) => a.order - b.order || byText(a.title, b.title) || byText(a.id, b.id));
  const manifest = {
    version: 1,
    generated: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    base,
    topics: topics.map(({ order, ...t }) => t),
  };
  const size = Buffer.byteLength(JSON.stringify(manifest));
  if (size > limits.maxBytes) throw new Error(`manifest is ${size} bytes, more than the cap of ${limits.maxBytes}`);
  const count = scan.items.length;
  return { manifest, count, warnings: scan.rejects.map(r => `${r.path}: ${r.reasons.join('; ')}`) };
}

/** Write <root>/manifest.json atomically (dot-temp + rename), mode 0644. */
function writeManifest(root, manifest, limits = LIMITS) {
  const text = `${JSON.stringify(manifest)}\n`;
  if (Buffer.byteLength(text) > limits.maxBytes) throw new Error(`manifest larger than ${limits.maxBytes} bytes`);
  writeAtomic(root, MANIFEST, text);
  fs.chmodSync(path.join(root, MANIFEST), 0o644);
}

/** Base of the current manifest when it is valid, else the main-domain path. */
function currentBase(root) {
  try {
    const m = readJsonFile(path.join(root, MANIFEST));
    if (m && validateBase(m.base)) return m.base;
  } catch { /* no manifest yet, or a broken one: fall back */ }
  return MAIN_BASE;
}

// ── CLI ──

const USAGE = [
  'usage: node library-manifest.js publish --root <dir> [--from <dir>] [--replace] [--base <base>]',
  '       node library-manifest.js build   --root <dir> --base <base> [--dry-run]',
  '       node library-manifest.js list    --root <dir>',
].join('\n');

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const flags = { publish: ['root', 'from', 'replace', 'base'], build: ['root', 'base', 'dry-run'], list: ['root'] }[cmd];
  if (!flags) throw new Error(cmd ? `unknown command "${cmd}"` : 'no command');
  const opt = {};
  for (let i = 0; i < rest.length; i++) {
    const m = /^--([a-z-]+)$/.exec(rest[i]);
    if (!m || !flags.includes(m[1])) throw new Error(`unknown option "${rest[i]}"`);
    if (m[1] === 'replace' || m[1] === 'dry-run') { opt[m[1]] = true; continue; }
    if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) throw new Error(`--${m[1]} needs a value`);
    opt[m[1]] = rest[++i];
  }
  if (!opt.root) throw new Error('--root is required');
  if (cmd === 'build' && !opt.base) throw new Error('--base is required');
  if (opt.base !== undefined && !validateBase(opt.base)) throw new Error(`--base must be ${MAIN_BASE} or https://<host>/files/`);
  return { cmd, opt };
}

const fmtSize = n => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);

function main(argv, out, err) {
  let args;
  try { args = parseArgs(argv); } catch (e) { err(`error: ${e.message}\n${USAGE}`); return 2; }
  const { cmd, opt } = args;
  const root = path.resolve(opt.root);
  try {
    const st = lstatOrNull(root);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${root} is not a plain directory`);
    if (cmd === 'list') {
      const scan = scanFiles(path.join(root, 'files'));
      for (const it of scan.items) out(`${it.topic}/${it.name}\t${fmtSize(it.bytes)}\t${it.meta.licence}\t${it.meta.title}`);
      for (const r of scan.rejects) err(`warning: ${r.path}: ${r.reasons.join('; ')}`);
      out(`${scan.items.length} item(s), ${fmtSize(scan.items.reduce((a, it) => a + it.bytes, 0))}`);
      return 0;
    }
    let skipped = [];
    if (cmd === 'publish') {
      const r = publish({ root, from: opt.from, replace: !!opt.replace });
      skipped = r.skipped;
      for (const p of r.published) out(`published ${p}`);
      for (const s of skipped) err(`skipped ${s.path}: ${s.reasons.join('; ')}`);
      out(`published ${r.published.length}, skipped ${skipped.length}`);
    }
    const b = build({ root, base: opt.base || currentBase(root) });
    for (const w of b.warnings) err(`warning: ${w}`);
    if (opt['dry-run']) { out(JSON.stringify(b.manifest, null, 2)); return 0; }
    writeManifest(root, b.manifest);
    out(`manifest: ${b.count} item(s) in ${b.manifest.topics.length} topic(s), base ${b.manifest.base}`);
    return skipped.length ? 1 : 0;
  } catch (e) {
    err(`error: ${e.message}`);
    return 1;
  }
}

if (require.main === module) {
  for (const s of [process.stdout, process.stderr]) s.on('error', e => { if (e.code !== 'EPIPE') throw e; });
  process.exitCode = main(process.argv.slice(2), s => process.stdout.write(`${s}\n`), s => process.stderr.write(`${s}\n`));
}

module.exports = {
  NAME_RE, TOPIC_RE, EXTS, LICENCES, LIMITS, MAIN_BASE,
  isValidName, isValidTopic, itemPath, validateBase,
  validateSidecar, validateTopicMeta, scanFiles, publish, build, writeManifest, main,
};
