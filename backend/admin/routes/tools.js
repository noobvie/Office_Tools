'use strict';

// Admin routes for the per-tool public state (behind the session; see server.js).
//
//   GET /tools                    every registry tool with its state, views and the pickers'
//                                 data (hub anchors, limits, whether Cloudflare purge is set up,
//                                 whether the renderer answers, which tools' last purge failed)
//   PUT /tools/:id/state          {state, message, until, redirect_to} → stored, audited, the
//                                 marker files rebuilt, Cloudflare purged (and that audited)
//   POST /tools/:id/purge         purge Cloudflare again for one tool (audited)
//   GET /tools/:id/preview        the tool's own page as a static, script-free document, so
//                                 the operator can look at a hidden or draft tool
//
// PUT order: the row and its audit entry in ONE transaction (a change never lands without
// its audit row, nor the reverse); after the commit the marker files and sitemap are
// rebuilt and the Cloudflare cache purged. Those two can fail without undoing the change,
// so their results are returned for the operator to read: files.ok === false means nginx
// may still serve the old state, purge.ok === false (or skipped) means Cloudflare may, and
// renderer.ok === false means paused/hidden/retired pages answer 503 (renderer-health.js).
// Every purge outcome is written as a 'tool.purge' audit row of its own; the Tools page
// offers a retry for a tool whose latest purge failed.
// Errors are {error, detail}; detail is operator-facing text.

const fs = require('fs');
const path = require('path');
const express = require('express');
const audit = require('../lib/audit');
const { requireSession, withTx } = require('../lib/middleware');
const { asyncRoute } = require('../../lib/http-guards');
const { MAX_MAINTENANCE_MS, MESSAGE_MAX } = require('../../lib/tool-state');

const ID_RE = /^[a-z0-9-]{1,60}$/;
const PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
// A previewed page runs no script (an opaque origin with scripts off): a draft is the
// operator's own code, but it must never act with the admin's session.
const PREVIEW_CSP = "sandbox; default-src 'none'; style-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'";
const NO_PURGE = Object.freeze({ ok: false, skipped: true, files: [], status: null, message: 'Cloudflare purge is not available here; Cloudflare may serve the previous state until its cache expires.' });

/** Page-relative links (../../css/style.css) point under /tools-admin-api/ when the page is
 *  served from here; send them to the site root, where the shared files live. */
function absolutizeLinks(html) {
  return html.replace(/(\s(?:href|src)\s*=\s*["'])(?:\.\.\/)+(?=[^"'])/gi, '$1/');
}

function viewsMap(db) {
  const out = new Map();
  try {
    for (const r of db.prepare('SELECT tool_id, count FROM tool_views').all()) out.set(r.tool_id, Number(r.count) || 0);
  } catch { /* the table is made by the public server; none yet = no views */ }
  return out;
}

/** Tools whose latest recorded purge was refused or failed (not merely skipped). */
function failedPurges(db) {
  const out = new Set();
  try {
    const rows = db.prepare(`SELECT target, after_json FROM admin_audit WHERE action = 'tool.purge'
      AND id IN (SELECT MAX(id) FROM admin_audit WHERE action = 'tool.purge' GROUP BY target)`).all();
    for (const r of rows) {
      const a = r.after_json ? JSON.parse(r.after_json) : null;
      if (a && a.ok === false && a.skipped === false) out.add(r.target);
    }
  } catch { /* unreadable audit: no retry hints, nothing else is affected */ }
  return out;
}

const OK_RENDERER = Object.freeze({ ok: true, code: 'unchecked', message: '' });

function makeToolsRoutes({ db, toolState: ts, webRoot = null, purge = async () => NO_PURGE, purgeConfigured = false, health = null, now = Date.now }) {
  const router = express.Router({ caseSensitive: true, strict: true });
  const rowOf = db.prepare('SELECT * FROM tool_state');

  /** Purge Cloudflare for one tool and record the outcome. Never throws. */
  async function purgeAndAudit(id, ip, via) {
    let result;
    try { result = await purge(id); } catch (e) { result = { ...NO_PURGE, skipped: false, message: `Purge failed: ${String(e?.message || e).slice(0, 200)}` }; }
    try {
      audit.record(db, { action: 'tool.purge', target: id, after: { via, ok: result.ok, skipped: result.skipped, status: result.status, message: result.message }, ip }, now());
    } catch (e) { console.error('[admin] could not audit the purge:', e?.message || e); }
    return result;
  }
  const rendererState = async fresh => {
    try { return health ? await health.check({ fresh }) : OK_RENDERER; } catch { return OK_RENDERER; }
  };

  function describe(id, tool, rows, views, failed) {
    const eff = ts.stateOf(id, { fresh: true });
    const row = rows.get(id) || null;
    return {
      id,
      name: tool ? tool.name : id,
      cat: tool ? tool.cat : '',
      icon: tool ? tool.icon : '',
      isNew: Boolean(tool && tool.isNew),
      draft: eff.draft,
      inRegistry: Boolean(tool),
      views: views.get(id) || 0,
      state: eff.state,
      until: eff.until,
      message: eff.message,
      redirect_to: eff.redirectTo,
      expired: eff.expired,
      updated: row ? Number(row.updated) || null : null,
      updated_by: row ? row.updated_by || '' : '',
      maintenance_since: row && row.state === 'maintenance' && row.maintenance_since ? Number(row.maintenance_since) : null,
      purgeFailed: failed.has(id),
    };
  }

  router.get('/tools', requireSession, asyncRoute(async (req, res) => {
    const rows = new Map(rowOf.all().map(r => [r.tool_id, r]));
    const views = viewsMap(db);
    const failed = failedPurges(db);
    const reg = ts.registry();
    const tools = [];
    for (const [id, tool] of reg) tools.push(describe(id, tool, rows, views, failed));
    // A retired tool that left the registry still has a row (and a redirect) worth showing.
    for (const id of rows.keys()) if (!reg.has(id)) tools.push(describe(id, null, rows, views, failed));
    res.json({
      tools,
      anchors: [...ts.hubAnchors()].sort().map(a => `#${a}`),
      limits: { maintenanceMaxMs: MAX_MAINTENANCE_MS, messageMax: MESSAGE_MAX },
      purgeConfigured: Boolean(purgeConfigured),
      renderer: await rendererState(false),
      now: now(),
    });
  }));

  router.put('/tools/:id/state', requireSession, asyncRoute(async (req, res) => {
    const id = req.params.id;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'bad_id', detail: 'Tool ids are lowercase letters, digits and dashes.' });
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};

    const r = withTx(db, () => {
      const out = ts.set(id, body, { by: 'admin', syncFiles: false });
      if (out.ok) audit.record(db, { action: 'tool.state', target: id, before: out.before, after: out.after, ip: req.ot.ip }, now());
      return out;
    });
    if (!r.ok) return res.status(r.error === 'unknown_tool' ? 404 : 400).json({ error: r.error, detail: r.detail });

    const files = ts.syncFiles();
    const result = await purgeAndAudit(id, req.ot.ip, 'state');
    res.json({ ok: true, before: r.before, after: r.after, warnings: r.warnings, files, purge: result, renderer: await rendererState(true) });
  }));

  router.post('/tools/:id/purge', requireSession, asyncRoute(async (req, res) => {
    const id = req.params.id;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'bad_id', detail: 'Tool ids are lowercase letters, digits and dashes.' });
    if (!ts.registry().has(id) && !rowOf.all().some(r => r.tool_id === id)) return res.status(404).json({ error: 'unknown_tool', detail: `No tool "${id}" in the registry.` });
    res.json({ ok: true, purge: await purgeAndAudit(id, req.ot.ip, 'retry') });
  }));

  router.get('/tools/:id/preview', requireSession, asyncRoute(async (req, res) => {
    const id = req.params.id;
    if (!ID_RE.test(id) || !webRoot) return res.status(404).json({ error: 'not_found' });
    const file = path.join(webRoot, 'tools', id, 'index.html');
    let html;
    try {
      const st = await fs.promises.stat(file);
      if (!st.isFile() || st.size > PREVIEW_MAX_BYTES) return res.status(404).json({ error: 'not_found' });
      html = await fs.promises.readFile(file, 'utf8');
    } catch { return res.status(404).json({ error: 'not_found' }); }
    res.set({
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': PREVIEW_CSP,
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
      'Referrer-Policy': 'no-referrer',
    });
    res.send(absolutizeLinks(html));
  }));

  return router;
}

module.exports = { makeToolsRoutes, absolutizeLinks, NO_PURGE };
