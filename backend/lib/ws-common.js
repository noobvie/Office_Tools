'use strict';

// Shared WebSocket plumbing for the site's sockets (/drop-ws, /chat-ws, /share-ws).
//
//   const ws = makeWsRouter({ server, gate, origins: CORS_ORIGINS });
//   ws.register('/x-ws', (req, socket, head) => { … wss.handleUpgrade(…) });
//   ws.originAllowed(req)   // Origin is one of `origins`
//
// One dispatcher owns the server's 'upgrade' event: Node fires EVERY 'upgrade' listener
// for each upgrade, so multiple ad-hoc listeners cannot each `socket.destroy()` the paths
// they don't own — that would kill another route's freshly-upgraded socket. Order per
// upgrade: an unknown path is destroyed; a path whose tools are all not live
// (`gate.blocksUpgrade`, lib/tool-state-gate.js) gets 503; otherwise the route's handler
// runs and does its own Origin and capacity checks.

/** Ends a raw upgrade socket with a bare HTTP status line, e.g. '403 Forbidden'. */
function wsReject(socket, status) {
  try { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* gone */ }
  try { socket.destroy(); } catch { /* gone */ }
}

/** A frame must parse to a plain JSON object; anything else is null (ignored). */
function wsParse(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return null; }
  return msg && typeof msg === 'object' && !Array.isArray(msg) ? msg : null;
}

function makeWsRouter({ server, gate, origins }) {
  // Browser WebSockets always send Origin and these sockets are used only by this site's
  // pages, so the Origin must be one of CORS_ORIGINS. A missing Origin is refused too —
  // there is no non-browser client of these sockets.
  const allowed = new Set((origins || []).map(o => String(o).replace(/\/+$/, '')).filter(Boolean));
  function originAllowed(req) {
    const o = req.headers.origin;
    return typeof o === 'string' && allowed.has(o);
  }

  const routes = new Map(); // pathname → (req, socket, head) => void
  let installed = false;
  function register(pathname, handler) {
    routes.set(pathname, handler);
    if (installed) return;
    installed = true;
    server.on('upgrade', (req, socket, head) => {
      const p = (req.url || '').split('?')[0];
      const h = routes.get(p);
      if (!h) { socket.destroy(); return; }
      if (gate && gate.blocksUpgrade(p)) { wsReject(socket, '503 Service Unavailable'); return; }
      h(req, socket, head);
    });
  }

  return { register, originAllowed, reject: wsReject, parseFrame: wsParse };
}

module.exports = { makeWsRouter, wsReject, wsParse };
