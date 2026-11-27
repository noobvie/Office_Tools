'use strict';

// Per-tool public state: the rules, the reads the public API makes on every gated request,
// and the writes the admin makes.
//
//   live         the static page; its API open
//   maintenance  503 + Retry-After; needs `until`, at most 48 h ahead (a long 503 gets URLs
//                dropped from the index). From until + 1 h on it is served as paused. The 48 h
//                counts the whole stretch, not each save: re-saving maintenance keeps the
//                stretch's start (tool_state.maintenance_since), only another state ends it.
//   paused       200 page that keeps the tool's SEO content, with a notice instead of the UI
//   hidden       the same page + noindex; out of the sitemap
//   retired      301 to a live tool or a hub category anchor; out of the sitemap
//
// Storage: table tool_state (db/schema.js); a tool with no row is live. A draft tool
// (release:'draft' in OT_TOOLS) is served as hidden whatever its row says, except that a
// retired row still redirects.
//
// nginx learns the state from marker files (lib/tool-state-files.js): a marker exists
// exactly when the tool is not live. The marker set is a function of the rows and the
// registry only (maintenance turning into paused keeps a marker), so syncFiles() can always
// rebuild it from scratch; the deploy and every admin write call it.

const fs = require('fs');
const path = require('path');
const files = require('./tool-state-files');

const STATES = ['live', 'maintenance', 'paused', 'hidden', 'retired'];
const ID_RE = /^[a-z0-9-]{1,60}$/;
const HOUR = 3_600_000;
const MAX_MAINTENANCE_MS = 48 * HOUR;
const MAINTENANCE_GRACE_MS = HOUR;
const CACHE_MS = 5000;
const MESSAGE_MAX = 500;
const ANCHOR_RE = /^#[a-z0-9-]{1,60}$/;

/** "Network &amp; Security" → "network-security": the id of a hub category section. */
function categorySlug(name) {
  return String(name).replace(/&amp;/g, '&').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** The category anchors of the hub page: one per <section data-category="…">. */
function hubAnchors(indexHtml) {
  const out = new Set();
  for (const m of String(indexHtml).matchAll(/<section\b[^>]*\bdata-category="([^"]*)"/g)) {
    const slug = categorySlug(m[1]);
    if (slug) out.add(slug);
  }
  return out;
}

/** Operator text: control characters dropped (newlines kept), trimmed. HTML is escaped
 *  where it is shown; nothing here makes it markup. */
function cleanMessage(v) {
  // eslint-disable-next-line no-control-regex
  return String(v).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim();
}

function toRow(r) {
  if (!r) return null;
  return {
    tool_id: r.tool_id, state: r.state, message: r.message || '',
    until: r.until === null || r.until === undefined ? null : Number(r.until),
    redirect_to: r.redirect_to || null, updated: Number(r.updated) || 0, updated_by: r.updated_by || '',
    maintenance_since: r.maintenance_since === null || r.maintenance_since === undefined ? null : Number(r.maintenance_since),
  };
}

/** The state a row stands for at `now`, before the draft rule. */
function effectiveState(row, now) {
  const base = { state: 'live', until: null, message: '', redirectTo: null, expired: false };
  if (!row || row.state === 'live' || !STATES.includes(row.state)) return base;
  const out = { ...base, state: row.state, message: row.message || '' };
  if (row.state === 'maintenance') {
    if (Number.isFinite(row.until) && now <= row.until + MAINTENANCE_GRACE_MS) out.until = row.until;
    else { out.state = 'paused'; out.expired = true; }
  }
  if (row.state === 'retired') out.redirectTo = row.redirect_to;
  return out;
}

/**
 * @param {object} o
 * @param {DatabaseSync} o.db
 * @param {() => Array|null} o.getRegistry   current OT_TOOLS list (lib/tool-registry.js)
 * @param {string|null} [o.webRoot]          deployed site root (index.html, sitemap.xml, tools/)
 * @param {string|null} [o.stateDir]         marker directory; null = no file writes
 * @param {Iterable<string>} [o.anchors]     hub anchors (default: read from webRoot/index.html)
 */
function makeToolState({ db, getRegistry, webRoot = null, stateDir = null, anchors = null, now = Date.now, cacheMs = CACHE_MS }) {
  if (!db) throw new Error('tool-state: db is required');
  const selAll = db.prepare("SELECT * FROM tool_state WHERE state <> 'live'");
  const selOne = db.prepare('SELECT * FROM tool_state WHERE tool_id = ?');
  const del = db.prepare('DELETE FROM tool_state WHERE tool_id = ?');
  const upsert = db.prepare(`INSERT INTO tool_state (tool_id, state, message, until, redirect_to, updated, updated_by, maintenance_since)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tool_id) DO UPDATE SET state = excluded.state, message = excluded.message,
    until = excluded.until, redirect_to = excluded.redirect_to, updated = excluded.updated, updated_by = excluded.updated_by,
    maintenance_since = excluded.maintenance_since`);

  let cache = null;
  let cacheAt = 0;
  let regList = null;
  let regIndex = new Map();
  let anchorCache = { mtime: -1, set: new Set() };

  function registry() {
    const list = (typeof getRegistry === 'function' && getRegistry()) || [];
    if (list !== regList) { regList = list; regIndex = new Map(list.filter(t => ID_RE.test(t.path || '')).map(t => [t.path, t])); }
    return regIndex;
  }
  function loadRows() { return new Map(selAll.all().map(r => [r.tool_id, toRow(r)])); }
  function rows() {
    const t = now();
    if (!cache || t - cacheAt >= cacheMs || t < cacheAt) { cache = loadRows(); cacheAt = t; }
    return cache;
  }
  function invalidate() { cache = null; }

  function withDraftRule(row, id) {
    const eff = effectiveState(row, now());
    const tool = registry().get(id);
    eff.draft = Boolean(tool && tool.release === 'draft');
    if (eff.draft && eff.state !== 'retired') Object.assign(eff, { state: 'hidden', until: null });
    return eff;
  }
  /** Effective state of one tool. `fresh` skips the cache (the renderer, the admin). */
  function stateOf(id, { fresh = false } = {}) {
    return withDraftRule(fresh ? toRow(selOne.get(id)) : (rows().get(id) || null), id);
  }
  function isLive(id) { return stateOf(id).state === 'live'; }

  /** Map id → effective state for every tool that is not live. */
  function nonLive({ fresh = false } = {}) {
    const r = fresh ? loadRows() : rows();
    const ids = new Set(r.keys());
    for (const [id, t] of registry()) if (t.release === 'draft') ids.add(id);
    const out = new Map();
    for (const id of ids) {
      const s = withDraftRule(r.get(id) || null, id);
      if (s.state !== 'live') out.set(id, s);
    }
    return out;
  }

  function hubAnchorSet() {
    if (anchors) return new Set(anchors);
    if (!webRoot) return new Set();
    try {
      const file = path.join(webRoot, 'index.html');
      const mtime = fs.statSync(file).mtimeMs;
      if (mtime !== anchorCache.mtime) anchorCache = { mtime, set: hubAnchors(fs.readFileSync(file, 'utf8')) };
    } catch { anchorCache = { mtime: -1, set: new Set() }; }
    return anchorCache.set;
  }

  function retiredInto(id) {
    return [...loadRows().values()].filter(r => r.state === 'retired' && r.redirect_to === id && r.tool_id !== id).map(r => r.tool_id);
  }

  /** When the maintenance stretch that a new save of maintenance continues began: the stored
   *  start while the tool is already in maintenance, else now. Only a different stored state
   *  (live, paused, hidden, retired) ends a stretch; so does a row saved before the column
   *  existed, which falls back to its last update. */
  function maintenanceStart(id, t) {
    const prev = toRow(selOne.get(id));
    if (!prev || prev.state !== 'maintenance') return t;
    const start = prev.maintenance_since || prev.updated || t;
    return start > t ? t : start;
  }

  /** Check a requested change. → {ok:true, value, warnings} | {ok:false, error, detail} */
  function validate(id, input) {
    input = input && typeof input === 'object' ? input : {};
    const fail = (error, detail) => ({ ok: false, error, detail });
    if (typeof id !== 'string' || !ID_RE.test(id)) return fail('bad_id', 'Tool ids are lowercase letters, digits and dashes.');
    const known = registry().has(id);
    if (!known && !selOne.get(id)) return fail('unknown_tool', `No tool "${id}" in the registry.`);
    const state = input.state;
    if (!STATES.includes(state)) return fail('bad_state', `State must be one of ${STATES.join(', ')}.`);
    if (!known && state !== 'retired') return fail('not_in_registry', 'A tool that is no longer in the registry can only stay retired: its page is gone.');
    if (input.message !== undefined && input.message !== null && typeof input.message !== 'string') return fail('bad_message', 'The message must be text.');
    const message = cleanMessage(input.message ?? '');
    if ([...message].length > MESSAGE_MAX) return fail('message_too_long', `The message is limited to ${MESSAGE_MAX} characters.`);
    const value = { state, message: state === 'live' ? '' : message, until: null, redirect_to: null, maintenance_since: null };
    const warnings = [];
    const t = now();
    if (state === 'maintenance') {
      const u = input.until;
      if (!Number.isSafeInteger(u) || u <= t) return fail('bad_until', 'Maintenance needs an end time in the future.');
      if (u > t + MAX_MAINTENANCE_MS) return fail('until_too_far', 'Maintenance can last at most 48 hours; use paused for longer.');
      const stretch = maintenanceStart(id, t);
      if (u > stretch + MAX_MAINTENANCE_MS) {
        return fail('maintenance_cap', stretch + MAX_MAINTENANCE_MS <= t
          ? `This maintenance began ${new Date(stretch).toISOString().slice(0, 16)} UTC and has used its 48 hours. Set the tool to paused or live first; a longer 503 gets the page dropped from search results.`
          : `This maintenance began ${new Date(stretch).toISOString().slice(0, 16)} UTC; it can run until ${new Date(stretch + MAX_MAINTENANCE_MS).toISOString().slice(0, 16)} UTC at most (48 hours in one stretch). Use paused for longer.`);
      }
      value.until = u;
      value.maintenance_since = stretch;
    }
    if (state === 'retired') {
      const to = typeof input.redirect_to === 'string' ? input.redirect_to.trim() : '';
      if (ANCHOR_RE.test(to)) {
        if (!hubAnchorSet().has(to.slice(1))) return fail('bad_redirect', `The hub has no category "${to}".`);
      } else if (!ID_RE.test(to)) {
        return fail('bad_redirect', 'Retired needs a redirect: a live tool id or a hub category (#name).');
      } else if (to === id) {
        return fail('bad_redirect', 'A tool cannot redirect to itself.');
      } else if (!registry().has(to) || stateOf(to, { fresh: true }).state !== 'live') {
        return fail('bad_redirect', `"${to}" is not a live tool.`);
      }
      const into = retiredInto(id);
      if (into.length) return fail('redirect_chain', `Retired tools redirect here (${into.join(', ')}); point them elsewhere first.`);
      value.redirect_to = to;
    } else if (state !== 'live') {
      const into = retiredInto(id);
      if (into.length) warnings.push(`Retired tools redirect here (${into.join(', ')}).${state === 'hidden' ? ' While it is hidden they redirect to the hub instead.' : ''}`);
    }
    return { ok: true, value, warnings };
  }

  /**
   * Validate and store a change, then rebuild the files unless `syncFiles: false` (a caller
   * inside a transaction calls syncFiles() itself after the commit).
   * → {ok, before, after, warnings, files} | {ok:false, error, detail}
   */
  function set(id, input, { by = '', syncFiles: doSync = true } = {}) {
    const v = validate(id, input);
    if (!v.ok) return v;
    const before = toRow(selOne.get(id));
    const { state, message, until, redirect_to: to, maintenance_since: since } = v.value;
    if (state === 'live') del.run(id);
    else upsert.run(id, state, message, until, to, now(), String(by).slice(0, 64), since);
    invalidate();
    const after = toRow(selOne.get(id));
    return { ok: true, before, after, warnings: v.warnings, files: doSync ? syncFiles() : null };
  }

  /** Rebuild every marker and the sitemap from the rows and the registry. Never throws.
   *  Without a registry nothing is touched: the drafts cannot be told from the orphans, and
   *  deleting their markers would serve them as working pages. */
  function syncFiles() {
    if (!stateDir) return { ok: false, error: 'no_state_dir', detail: 'No toolstate directory is configured.' };
    if (registry().size === 0) {
      return { ok: false, error: 'no_registry', detail: 'The tool registry (js/common.js) could not be read, so no marker was changed.' };
    }
    try {
      const nl = nonLive({ fresh: true });
      const markers = files.syncMarkers(stateDir, new Map([...nl].map(([id, s]) => [id, s.state])));
      const out = new Set([...nl].filter(([, s]) => s.state === 'hidden' || s.state === 'retired').map(([id]) => id));
      const sitemap = files.writeSitemap(stateDir, path.join(webRoot || '', 'sitemap.xml'), out);
      return { ok: true, markers, sitemap };
    } catch (e) {
      return { ok: false, error: e.code || 'io', detail: String(e.message || e).slice(0, 300) };
    }
  }

  /** Where a retired tool sends visitors now. A target that has since gone hidden, retired
   *  or out of the registry sends them to the hub instead: never a chain, never a loop. */
  function redirectLocation(eff) {
    const to = eff.redirectTo || '';
    if (ANCHOR_RE.test(to)) return `/${to}`;
    if (ID_RE.test(to) && registry().has(to)) {
      const s = stateOf(to, { fresh: true }).state;
      if (s === 'live' || s === 'paused' || s === 'maintenance') return `/tools/${to}/`;
    }
    return '/';
  }

  /** Up to `max` live tools of the same category, in registry order. */
  function related(id, max = 6) {
    const reg = registry();
    const me = reg.get(id);
    if (!me) return [];
    const out = [];
    for (const [tid, t] of reg) {
      if (out.length >= max) break;
      if (tid !== id && t.cat === me.cat && t.release !== 'draft' && isLive(tid)) out.push(t);
    }
    return out;
  }

  return { stateOf, isLive, nonLive, validate, set, syncFiles, redirectLocation, related, registry, invalidate, hubAnchors: hubAnchorSet };
}

module.exports = {
  makeToolState, effectiveState, hubAnchors, categorySlug, cleanMessage,
  STATES, MAX_MAINTENANCE_MS, MAINTENANCE_GRACE_MS, CACHE_MS, MESSAGE_MAX, DEFAULT_STATE_DIR: files.DEFAULT_STATE_DIR,
};
