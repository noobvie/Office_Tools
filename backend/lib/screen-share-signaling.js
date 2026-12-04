'use strict';

// Screen Share (tools/screen-share) — WebRTC signaling relay at /share-ws.
//
// One host + one viewer per session. The host gets an 8-char code (lib/room-code.js); a
// viewer who presents it KNOCKS, and only after the host admits that viewer does the relay
// forward anything between them. Screen, audio and data travel browser to browser over
// WebRTC; this relay only carries the handshake (SDP/ICE JSON) and the session events.
//
// Frames (JSON objects; anything else is ignored):
//   client → server
//     {type:'host'}                      → {type:'hosted', code, id}    (once per socket)
//     {type:'join', code, name}          → viewer {type:'waiting'}; host {type:'knock', viewerId, name}
//                                          or {type:'error', code, message} — see "Join refusals"
//     host {type:'admit', viewerId}      → viewer {type:'admitted', hostId}; host {type:'viewer', viewerId, name}
//     host {type:'deny', viewerId}       → viewer {type:'denied'}
//     {type:'signal', data}              → the other member of the ADMITTED pair {type:'signal', data};
//                                          dropped before admit and for anyone else
//     host {type:'kick'}                 → viewer {type:'kicked'}; host {type:'peer-left', viewerId}
//     viewer {type:'leave'}              → host {type:'peer-left', viewerId}
//     host {type:'end'} or host closes   → viewer {type:'ended'}; the session is deleted
//   server → client also
//     {type:'peer-left', viewerId}       → host, whenever the viewer (or a pending knock) goes
//     {type:'denied', reason:'timeout'}  → a knock the host did not answer in knockTtlMs
//     {type:'ended', reason:'expired'}   → both sides, when a session reaches sessionMaxAgeMs
//
// Join refusals, {type:'error', code, message[, retryAfter]} (limit names are LIMITS keys):
//   not-found    no session with that code (counts as a miss)
//   too-many     too many misses (per socket, or per rateKey per window); the socket is closed
//   blocked      this visitor (rateKey) was denied / kicked / timed out strikesToBlock times
//                in this session, or knocked knocksPerKey times: refused until it ends
//   cooldown     this visitor was denied / kicked / timed out less than cooldownMs ago;
//                retryAfter = whole seconds left
//   knock-limit  this socket knocked knocksPerSocket times on this session
//   busy         a viewer is in, or another knock is pending
//
// A denied, kicked or departed viewer keeps its socket and may knock again, within those
// limits: without them a code holder could re-knock every time the knock timeout fires and
// keep the single slot from the real viewer forever, or answer every Deny with a new knock.
// The limits are per session and keyed by rateKey, so a fresh socket does not reset them;
// the per-session map is capped (strikeKeysMax, oldest entry evicted).
// Nothing is logged except handler errors: never a code or a name.
//
// createShareHub() is the socket-free state machine (unit-tested with an injected clock,
// which also drives its join-miss limiter);
// attachShareSignaling() wires it to a lib/ws-common.js router.

const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { makeRateLimiter } = require('./rate-limit');
const { clientIp, rateKey } = require('./client-ip');
const { str, stripCtl } = require('./sanitize');
const { roomCode } = require('./room-code');
const { wsParse, wsReject } = require('./ws-common');

const SHARE_MAX_VIEWERS = 1;

const LIMITS = Object.freeze({
  maxPayload: 64 * 1024,          // bytes per frame
  msgWindowMs: 10_000,
  msgMax: 300,                    // frames per socket per window
  connPerKey: 6,                  // open sockets per rateKey (an IPv6 visitor's /64)
  connTotal: 300,
  joinMissPerConn: 5,             // wrong codes before the socket is closed
  joinMissWindowMs: 600_000,
  joinMissPerKey: 20,             // wrong codes per rateKey per window
  knockTtlMs: 60_000,
  cooldownMs: 60_000,             // after a deny, kick or knock timeout, per rateKey
  strikesToBlock: 3,              // denials + kicks + timeouts per rateKey per session
  knocksPerSocket: 5,             // per session
  knocksPerKey: 15,               // per session
  strikeKeysMax: 64,              // rateKeys remembered per session
  sessionMaxAgeMs: 4 * 3_600_000,
  nameMax: 32,
  pingMs: 30_000,                 // Cloudflare idles silent WebSockets out at ~100 s
  sweepMs: 10_000,
});

const CODE_RE = /^[A-Z0-9]{8}$/;

function newId() { return crypto.randomBytes(9).toString('base64url'); }

/**
 * Socket-free session state. A client is created by connect({ key, send, close }) where
 * send(obj) delivers one frame and close(code, reason) closes the socket.
 */
function createShareHub({ now = Date.now, limits = {} } = {}) {
  const L = { ...LIMITS, ...limits };
  const clients = new Set();
  const keyCount = new Map();   // rateKey → open sockets
  const sessions = new Map();   // code → session
  const joinMissRL = makeRateLimiter({ windowMs: L.joinMissWindowMs, max: L.joinMissPerKey, now });

  function canAccept(key) {
    return clients.size < L.connTotal && (keyCount.get(key) || 0) < L.connPerKey;
  }

  function connect({ key, send, close }) {
    if (!canAccept(key)) return null;
    const c = {
      id: newId(), key, send, close,
      role: null,        // 'host' | 'viewer' | null
      session: null,
      admitted: false,
      hosted: false,
      name: '',
      msgs: 0, msgWindow: now(), joinMisses: 0,
      knockCode: '', knocks: 0,    // knocks this socket made on the session knockCode
    };
    clients.add(c);
    keyCount.set(key, (keyCount.get(key) || 0) + 1);
    return c;
  }

  function out(c, obj) { try { c.send(obj); } catch { /* closing */ } }

  function detachViewer(v) {
    v.role = null; v.session = null; v.admitted = false; v.name = '';
  }

  // Removes the session and tells whoever is still in it.
  function endSession(s, viewerFrame, hostFrame) {
    if (!sessions.has(s.code)) return;
    sessions.delete(s.code);
    const v = s.viewer || (s.knock && s.knock.viewer);
    s.viewer = null; s.knock = null;
    if (v) { out(v, viewerFrame); detachViewer(v); }
    if (hostFrame) out(s.host, hostFrame);
    s.host.role = null; s.host.session = null;
  }

  // The viewer side goes away (leave, kick, deny, knock timeout, disconnect).
  // tellHost: send the host peer-left (not for a deny, which the host itself sent).
  function dropViewer(v, viewerFrame, tellHost) {
    const s = v.session;
    if (!s) return;
    if (s.viewer === v) s.viewer = null;
    if (s.knock && s.knock.viewer === v) s.knock = null;
    if (viewerFrame) out(v, viewerFrame);
    detachViewer(v);
    if (tellHost) out(s.host, { type: 'peer-left', viewerId: v.id });
  }

  // The per-session record of a visitor; the map stays at most strikeKeysMax entries.
  function seenFor(s, key) {
    let e = s.seen.get(key);
    if (!e) {
      while (s.seen.size >= L.strikeKeysMax) s.seen.delete(s.seen.keys().next().value);
      e = { strikes: 0, knocks: 0, until: 0 };
      s.seen.set(key, e);
    }
    return e;
  }
  // A deny, kick or knock timeout: the visitor waits cooldownMs before knocking again.
  function strike(s, v) {
    const e = seenFor(s, v.key);
    e.strikes++;
    e.until = now() + L.cooldownMs;
  }
  function refuse(c, code, message, extra) {
    out(c, { type: 'error', code, message, ...extra });
  }

  function tooMany(c, message) {
    out(c, { type: 'error', code: 'too-many', message });
    try { c.close(1008, 'too many wrong codes'); } catch { /* closing */ }
  }

  function onHost(c) {
    if (c.role || c.hosted) return;
    const code = roomCode(k => sessions.has(k));
    // seen: rateKey → { strikes, knocks, until } for visitors who knocked on this session.
    const s = { code, host: c, viewer: null, knock: null, createdAt: now(), seen: new Map() };
    sessions.set(code, s);
    c.role = 'host'; c.session = s; c.hosted = true;
    out(c, { type: 'hosted', code, id: c.id });
  }

  function onJoin(c, msg) {
    if (c.role) return;
    if (joinMissRL.blocked(c.key)) {
      tooMany(c, 'Too many wrong codes from your network — wait 10 minutes and try again.');
      return;
    }
    const code = str(msg.code).trim().toUpperCase();
    const s = CODE_RE.test(code) ? sessions.get(code) : null;
    if (!s) {
      joinMissRL.allow(c.key);
      if (++c.joinMisses >= L.joinMissPerConn) {
        tooMany(c, 'Too many wrong codes — check the code with the person sharing and try again.');
      } else {
        out(c, { type: 'error', code: 'not-found', message: 'No session with that code — check it with the person sharing.' });
      }
      return;
    }
    const e = s.seen.get(c.key);
    if (e && (e.strikes >= L.strikesToBlock || e.knocks >= L.knocksPerKey)) {
      refuse(c, 'blocked', 'The person sharing has turned you away from this session.');
      return;
    }
    const t = now();
    if (e && t < e.until) {
      refuse(c, 'cooldown', 'Please wait before asking to view again.', { retryAfter: Math.ceil((e.until - t) / 1000) });
      return;
    }
    if (c.knockCode === code && c.knocks >= L.knocksPerSocket) {
      refuse(c, 'knock-limit', 'You have asked to view this session too many times.');
      return;
    }
    if ((s.viewer ? 1 : 0) + (s.knock ? 1 : 0) >= SHARE_MAX_VIEWERS) {
      refuse(c, 'busy', 'Someone is already viewing this session.');
      return;
    }
    if (c.knockCode !== code) { c.knockCode = code; c.knocks = 0; }
    c.knocks++;
    seenFor(s, c.key).knocks++;
    const name = stripCtl(msg.name).trim().slice(0, L.nameMax) || 'Viewer';
    c.role = 'viewer'; c.session = s; c.admitted = false; c.name = name;
    s.knock = { viewer: c, at: now() };
    out(c, { type: 'waiting' });
    out(s.host, { type: 'knock', viewerId: c.id, name });
  }

  function knockFor(c, msg) {
    const s = c.role === 'host' ? c.session : null;
    if (!s || !s.knock || s.knock.viewer.id !== str(msg.viewerId)) return null;
    return s;
  }

  function onAdmit(c, msg) {
    const s = knockFor(c, msg);
    if (!s) return;
    const v = s.knock.viewer;
    s.knock = null;
    s.viewer = v;
    v.admitted = true;
    out(v, { type: 'admitted', hostId: c.id });
    out(c, { type: 'viewer', viewerId: v.id, name: v.name });
  }

  function onDeny(c, msg) {
    const s = knockFor(c, msg);
    if (!s) return;
    strike(s, s.knock.viewer);
    dropViewer(s.knock.viewer, { type: 'denied' }, false);
  }

  function onSignal(c, msg) {
    const s = c.session;
    if (!s || !s.viewer) return;
    let to = null;
    if (c.role === 'host' && s.host === c) to = s.viewer;
    else if (c.role === 'viewer' && c.admitted && s.viewer === c) to = s.host;
    if (to) out(to, { type: 'signal', data: msg.data });
  }

  function onKick(c) {
    const s = c.role === 'host' ? c.session : null;
    if (!s || !s.viewer) return;
    strike(s, s.viewer);
    dropViewer(s.viewer, { type: 'kicked' }, true);
  }

  function onLeave(c) {
    if (c.role === 'viewer') dropViewer(c, null, true);
  }

  function onEnd(c) {
    if (c.role === 'host' && c.session) endSession(c.session, { type: 'ended' }, null);
  }

  /** One raw frame from client c. Returns false when the socket was told to close. */
  function message(c, raw) {
    if (!clients.has(c)) return false;
    const t = now();
    if (t - c.msgWindow > L.msgWindowMs) { c.msgWindow = t; c.msgs = 0; }
    if (++c.msgs > L.msgMax) { try { c.close(1008, 'rate limit'); } catch { /* closing */ } return false; }
    if (raw == null || raw.length > L.maxPayload) return true;
    const msg = wsParse(raw);
    if (!msg) return true;
    switch (msg.type) {
      case 'host':   onHost(c); break;
      case 'join':   onJoin(c, msg); break;
      case 'admit':  onAdmit(c, msg); break;
      case 'deny':   onDeny(c, msg); break;
      case 'signal': onSignal(c, msg); break;
      case 'kick':   onKick(c); break;
      case 'leave':  onLeave(c); break;
      case 'end':    onEnd(c); break;
    }
    return true;
  }

  /** The socket of client c closed: free everything it held. */
  function disconnect(c) {
    if (!clients.delete(c)) return;
    const n = (keyCount.get(c.key) || 1) - 1;
    if (n > 0) keyCount.set(c.key, n); else keyCount.delete(c.key);
    if (c.role === 'host' && c.session) endSession(c.session, { type: 'ended' }, null);
    else if (c.role === 'viewer') dropViewer(c, null, true);
    c.send = () => {}; c.close = () => {};
  }

  /** Expires unanswered knocks and sessions past their hard age. */
  function sweep() {
    const t = now();
    for (const s of [...sessions.values()]) {
      if (t - s.createdAt > L.sessionMaxAgeMs) {
        endSession(s, { type: 'ended', reason: 'expired' }, { type: 'ended', reason: 'expired' });
      } else if (s.knock && t - s.knock.at > L.knockTtlMs) {
        strike(s, s.knock.viewer);
        dropViewer(s.knock.viewer, { type: 'denied', reason: 'timeout' }, true);
      }
    }
  }

  function stats() {
    return { clients: clients.size, keys: keyCount.size, sessions: sessions.size };
  }

  return { canAccept, connect, message, disconnect, sweep, stats, limits: L };
}

/** Registers /share-ws on a lib/ws-common.js router. Returns the hub. */
function attachShareSignaling(wsRouter, { hub = createShareHub() } = {}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: hub.limits.maxPayload });

  wsRouter.register('/share-ws', (req, socket, head) => {
    if (!wsRouter.originAllowed(req)) { wsReject(socket, '403 Forbidden'); return; }
    if (!hub.canAccept(rateKey(clientIp(req)))) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });

  const live = new Map();   // ws → client
  wss.on('connection', (ws, req) => {
    const c = hub.connect({
      key: rateKey(clientIp(req)),
      send: obj => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); },
      close: (code, reason) => ws.close(code, reason),
    });
    if (!c) { try { ws.close(1013, 'busy'); } catch { /* closing */ } return; }
    live.set(ws, c);
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    // One bad frame must never throw out of this handler (it would reach the process).
    ws.on('message', raw => {
      try { hub.message(c, raw); }
      catch (e) {
        console.error('[share-ws] message handler:', e?.message);
        try { ws.close(1011, 'error'); } catch { /* closing */ }
      }
    });
    ws.on('close', () => { live.delete(ws); hub.disconnect(c); });
    ws.on('error', () => {});
  });

  // Keepalive ping + reap: a terminated socket fires 'close', which frees its session.
  setInterval(() => {
    for (const ws of live.keys()) {
      if (!ws.isAlive) { try { ws.terminate(); } catch { /* gone */ } continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* closing */ }
    }
  }, hub.limits.pingMs).unref();
  setInterval(() => hub.sweep(), hub.limits.sweepMs).unref();

  return hub;
}

module.exports = { createShareHub, attachShareSignaling, LIMITS, SHARE_MAX_VIEWERS };
