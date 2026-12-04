'use strict';

// Public tool-state routes of the API server (3001):
//
//   GET /api/tools/state         {tools: {id: {state, until}}} for the tools that are not
//                                live; the hub and sidebar badge or drop them. 30 s cache.
//   GET /internal/tool-page/:id  the state renderer. nginx calls it from its named location
//                                when the marker toolstate/<id> exists (lib/nginx_toolstate.sh)
//                                and adds X-OT-Internal; from outside, nginx answers 404 for
//                                /tools-api/internal/. Without the right header: 404.
//
// Renderer answers (the state is read without the 5 s cache, so a change shows at once):
//   maintenance  503 + Retry-After + the shell page   (Cache-Control: no-store)
//   paused       200 + the shell page                 (no-cache)
//   hidden       200 + the shell page + X-Robots-Tag: noindex
//   retired      301 Location: the live target or a hub anchor (max-age=3600: browsers keep a
//                301 without one indefinitely, and un-retiring must reach them)
//   live         the static page itself (a marker left over for a moment), or 404 when the
//                tool has no page, which nginx turns into a 503. That 404 says 'no_page', the
//                wrong-secret 404 says 'not_found': the admin probes the secret with it.
//                A page whose id is not in the registry yet is answered as hidden instead (a
//                draft the deploy marked before this process knew it).

const crypto = require('crypto');
const express = require('express');
const { makeShellRenderer } = require('../lib/tool-shell');

const ID_RE = /^[a-z0-9-]{1,60}$/;
const MIN_SECRET_BYTES = 32;
const MAINTENANCE_OVER_RETRY_S = 300;

function digest(s) { return crypto.createHash('sha256').update(String(s)).digest(); }

function makeToolStatePublicRoutes({ toolState, toolsDir, internalSecret, now = Date.now }) {
  const router = express.Router({ caseSensitive: true, strict: true });
  const shell = makeShellRenderer({ toolsDir });
  const secretOk = Buffer.byteLength(String(internalSecret || ''), 'utf8') >= MIN_SECRET_BYTES;
  const want = secretOk ? digest(internalSecret) : null;
  if (!secretOk) console.warn('[tool-state] OT_INTERNAL_SECRET is missing or short: the tool-state renderer answers 404');

  router.get('/api/tools/state', (_req, res) => {
    const tools = {};
    for (const [id, s] of toolState.nonLive()) tools[id] = { state: s.state, until: s.state === 'maintenance' ? s.until : null };
    res.set('Cache-Control', 'public, max-age=30');
    res.json({ tools });
  });

  router.get('/internal/tool-page/:id', (req, res) => {
    const got = req.get('x-ot-internal');
    if (!want || typeof got !== 'string' || !crypto.timingSafeEqual(digest(got), want) || !ID_RE.test(req.params.id)) {
      return res.status(404).json({ error: 'not_found' });
    }
    const id = req.params.id;
    let state = toolState.stateOf(id, { fresh: true });
    res.set('Content-Type', 'text/html; charset=utf-8');

    if (state.state === 'retired') {
      res.set('Cache-Control', 'public, max-age=3600');
      return res.redirect(301, toolState.redirectLocation(state));
    }
    if (state.state === 'live') {
      const page = shell.parts(id);
      if (!page.exists) return res.status(404).json({ error: 'no_page' });
      if (toolState.registry().has(id)) {
        res.set('Cache-Control', 'no-cache');
        return res.sendFile(page.file, { cacheControl: false, dotfiles: 'deny' });
      }
      // A marker for a page this process's registry does not list: a tool newer than the
      // registry it loaded (a deploy marks a draft before the API restarts). Never the
      // working page; the hidden shell until the registry catches up.
      state = { ...state, state: 'hidden' };
    }
    const tool = toolState.registry().get(id) || null;
    const html = shell.render({ id, tool, state, related: toolState.related(id) });
    if (state.state === 'maintenance') {
      const s = Math.ceil((state.until - now()) / 1000);
      res.set('Retry-After', String(s > 0 ? s : MAINTENANCE_OVER_RETRY_S));
      res.set('Cache-Control', 'no-store');
      return res.status(503).send(html);
    }
    if (state.state === 'hidden') res.set('X-Robots-Tag', 'noindex');
    res.set('Cache-Control', 'no-cache');
    return res.status(200).send(html);
  });

  return router;
}

module.exports = { makeToolStatePublicRoutes };
