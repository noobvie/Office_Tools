'use strict';

// Express middleware: a backend endpoint whose tools are ALL not live answers instead of
// the route (lib/tool-state-routes.js maps endpoints to tools):
//
//   maintenance  503 {error:'tool_maintenance', until} + Retry-After
//   paused       503 {error:'tool_paused'}
//   hidden       503 {error:'tool_unavailable'}
//   retired      410 {error:'tool_retired'}
//
// When the tools of a shared endpoint are in different states, the answer is the one a
// client may soonest retry: maintenance (earliest end), then paused, hidden, retired.
//
// Matching uses an express.Router built from the same "METHOD path" strings the server
// registers, with Express's default (case-insensitive, non-strict) options, so the gate
// matches every spelling the server's own routes match. A route that is not blocked leaves
// the gate router with next('router'). A failure to read the states lets the request
// through: a database hiccup must not take every tool's API down.

const express = require('express');
const { ROUTES } = require('./tool-state-routes');

const PRIORITY = ['maintenance', 'paused', 'hidden', 'retired'];
const BODY = {
  maintenance: 'tool_maintenance',
  paused: 'tool_paused',
  hidden: 'tool_unavailable',
  retired: 'tool_retired',
};
const MAINTENANCE_OVER_RETRY_S = 300;

/** The answer for an endpoint used by `tools`, or null when it is open. */
function blockFor(toolState, tools, now = Date.now()) {
  let best = null;
  for (const id of tools) {
    const s = toolState.stateOf(id);
    if (s.state === 'live') return null;
    const rank = PRIORITY.indexOf(s.state);
    if (!best || rank < best.rank || (rank === best.rank && s.until !== null && (best.until === null || s.until < best.until))) {
      best = { rank, state: s.state, until: s.until };
    }
  }
  if (!best) return null;
  const out = { status: best.state === 'retired' ? 410 : 503, body: { error: BODY[best.state] }, retryAfter: null };
  if (best.state === 'maintenance') {
    out.body.until = best.until;
    const s = Math.ceil((best.until - now) / 1000);
    out.retryAfter = s > 0 ? s : MAINTENANCE_OVER_RETRY_S;
  }
  return out;
}

function send(res, block) {
  res.set('Cache-Control', 'no-store');
  if (block.retryAfter !== null) res.set('Retry-After', String(block.retryAfter));
  res.status(block.status).json(block.body);
}

function makeToolStateGate(toolState, { routes = ROUTES, now = Date.now, log = console.error } = {}) {
  const router = express.Router();
  const ws = new Map();
  const check = tools => {
    try { return blockFor(toolState, tools, now()); } catch (e) { log('[tool-state] gate read failed:', e?.message || e); return null; }
  };
  for (const [key, tools] of Object.entries(routes)) {
    const [method, p] = key.split(' ');
    if (method === 'WS') { ws.set(p, tools); continue; }
    const fn = router[method.toLowerCase()];
    if (typeof fn !== 'function') throw new Error(`tool-state-gate: unknown method in "${key}"`);
    fn.call(router, p, (req, res, next) => {
      const block = check(tools);
      if (!block) return next('router');
      send(res, block);
    });
  }
  /** For the WebSocket upgrade router: true when the path's tools are all not live. */
  router.blocksUpgrade = pathname => (ws.has(pathname) ? check(ws.get(pathname)) !== null : false);
  return router;
}

module.exports = { makeToolStateGate, blockFor };
