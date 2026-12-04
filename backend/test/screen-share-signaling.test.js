'use strict';

// lib/screen-share-signaling.js state machine (createShareHub) with fake sockets and an
// injected clock, plus the shared WebSocket helpers (lib/ws-common.js) and the room-code
// generator (lib/room-code.js) it is built on.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');

const { createShareHub, LIMITS, SHARE_MAX_VIEWERS } = require('../lib/screen-share-signaling');
const { makeWsRouter, wsParse } = require('../lib/ws-common');
const { roomCode, ROOM_CODE_ALPHABET } = require('../lib/room-code');

function setup(limits) {
  const clock = { t: 1_800_000_000_000 };
  const hub = createShareHub({ now: () => clock.t, limits });
  let n = 0;
  function sock(key = `k${++n}`) {
    const s = { frames: [], closed: null };
    s.c = hub.connect({ key, send: obj => s.frames.push(obj), close: (code, reason) => { s.closed = { code, reason }; } });
    s.say = obj => hub.message(s.c, typeof obj === 'string' ? obj : JSON.stringify(obj));
    s.last = () => s.frames[s.frames.length - 1];
    s.types = () => s.frames.map(f => f.type);
    s.bye = () => hub.disconnect(s.c);
    return s;
  }
  // A hosted session with an admitted viewer.
  function pair() {
    const host = sock(); host.say({ type: 'host' });
    const { code } = host.last();
    const viewer = sock(); viewer.say({ type: 'join', code, name: 'Sam' });
    const { viewerId } = host.last();
    host.say({ type: 'admit', viewerId });
    return { host, viewer, code, viewerId };
  }
  return { hub, clock, sock, pair };
}

describe('share hub: session flow', () => {
  test('host gets a code and its id; a socket hosts once', () => {
    const { hub, sock } = setup();
    const h = sock();
    h.say({ type: 'host' });
    const f = h.last();
    assert.equal(f.type, 'hosted');
    assert.match(f.code, /^[A-Z0-9]{8}$/);
    assert.equal(f.id, h.c.id);
    h.say({ type: 'host' });
    assert.equal(h.frames.length, 1, 'second host ignored');
    assert.equal(hub.stats().sessions, 1);
  });

  test('join knocks; admit pairs them', () => {
    const { sock } = setup();
    const h = sock(); h.say({ type: 'host' });
    const v = sock();
    v.say({ type: 'join', code: h.last().code.toLowerCase(), name: '  Sam\u0007\n ' });
    assert.deepEqual(v.last(), { type: 'waiting' });
    assert.deepEqual(h.last(), { type: 'knock', viewerId: v.c.id, name: 'Sam' });
    h.say({ type: 'admit', viewerId: v.c.id });
    assert.deepEqual(v.last(), { type: 'admitted', hostId: h.c.id });
    assert.deepEqual(h.last(), { type: 'viewer', viewerId: v.c.id, name: 'Sam' });
  });

  test('name is capped at 32 chars and defaults when empty', () => {
    const { sock } = setup();
    const h = sock(); h.say({ type: 'host' });
    const code = h.last().code;
    const v = sock(); v.say({ type: 'join', code, name: 'x'.repeat(100) });
    assert.equal(h.last().name.length, 32);
    v.say({ type: 'leave' });
    const w = sock(); w.say({ type: 'join', code, name: '\u0001\u0002' });
    assert.equal(h.last().name, 'Viewer');
  });

  test('deny tells the viewer, and the session is free again', () => {
    const { sock } = setup();
    const h = sock(); h.say({ type: 'host' });
    const code = h.last().code;
    const v = sock(); v.say({ type: 'join', code, name: 'Sam' });
    h.say({ type: 'deny', viewerId: 'not-the-viewer' });
    assert.equal(v.last().type, 'waiting', 'deny for another id is ignored');
    h.say({ type: 'deny', viewerId: v.c.id });
    assert.deepEqual(v.last(), { type: 'denied' });
    assert.equal(h.last().type, 'knock', 'the host gets nothing back for its own deny');
    const w = sock(); w.say({ type: 'join', code, name: 'Kim' });
    assert.equal(w.last().type, 'waiting', 'another visitor can knock at once');
    v.say({ type: 'join', code, name: 'Sam' });
    assert.equal(v.last().code, 'cooldown', 'the denied visitor waits first');
  });

  test('busy while a knock is pending or a viewer is in', () => {
    assert.equal(SHARE_MAX_VIEWERS, 1);
    const { sock, pair } = setup();
    const h = sock(); h.say({ type: 'host' });
    const code1 = h.last().code;
    sock().say({ type: 'join', code: code1, name: 'A' });
    const b = sock(); b.say({ type: 'join', code: code1, name: 'B' });
    assert.equal(b.last().type, 'error');
    assert.equal(b.last().code, 'busy');
    assert.equal(h.frames.filter(f => f.type === 'knock').length, 1);

    const { code } = pair();
    const c = sock(); c.say({ type: 'join', code, name: 'C' });
    assert.equal(c.last().code, 'busy');
  });

  test('unknown or malformed code → not-found', () => {
    const { sock } = setup();
    const v = sock();
    v.say({ type: 'join', code: 'ZZZZZZZZ', name: 'x' });
    assert.equal(v.last().type, 'error');
    assert.equal(v.last().code, 'not-found');
    v.say({ type: 'join', code: '<script>', name: 'x' });
    assert.equal(v.last().code, 'not-found');
    v.say({ type: 'join', code: 12345678 });
    assert.equal(v.last().code, 'not-found');
  });

  test('a host cannot join and a waiting viewer cannot host', () => {
    const { sock } = setup();
    const h = sock(); h.say({ type: 'host' });
    const code = h.last().code;
    h.say({ type: 'join', code, name: 'me' });
    assert.equal(h.frames.length, 1);
    const v = sock(); v.say({ type: 'join', code, name: 'Sam' });
    v.say({ type: 'host' });
    assert.deepEqual(v.types(), ['waiting']);
  });
});

describe('share hub: join-miss limits', () => {
  test('5 misses on one socket close it', () => {
    const { sock } = setup();
    const v = sock('same');
    for (let i = 0; i < LIMITS.joinMissPerConn - 1; i++) v.say({ type: 'join', code: 'AAAAAAAA' });
    assert.equal(v.closed, null);
    v.say({ type: 'join', code: 'AAAAAAAA' });
    assert.equal(v.last().code, 'too-many');
    assert.equal(v.closed.code, 1008);
  });

  test('20 misses per rateKey block even a correct code', () => {
    const { sock } = setup({ connPerKey: 100 });
    const h = sock('host'); h.say({ type: 'host' });
    const code = h.last().code;
    for (let i = 0; i < LIMITS.joinMissPerKey / 4; i++) {
      const v = sock('net');
      for (let j = 0; j < 4; j++) v.say({ type: 'join', code: 'AAAAAAAA' });
      assert.equal(v.closed, null);
    }
    const late = sock('net');
    late.say({ type: 'join', code, name: 'x' });
    assert.equal(late.last().code, 'too-many');
    assert.equal(late.closed.code, 1008);
    assert.ok(!h.types().includes('knock'));
    const other = sock('other-net');
    other.say({ type: 'join', code, name: 'x' });
    assert.equal(other.last().type, 'waiting', 'another visitor is not affected');
  });

  test('a correct code is not a miss', () => {
    const { sock } = setup();
    const h = sock(); h.say({ type: 'host' });
    const code = h.last().code;
    const v = sock();
    for (let i = 0; i < LIMITS.knocksPerSocket; i++) { v.say({ type: 'join', code, name: 'x' }); v.say({ type: 'leave' }); }
    assert.equal(v.closed, null);
    assert.equal(v.c.joinMisses, 0);
  });

  test('the per-socket miss counter survives a deny and a kick', () => {
    const { clock, sock } = setup();
    const h = sock(); h.say({ type: 'host' });
    const code = h.last().code;
    const v = sock();
    v.say({ type: 'join', code: 'AAAAAAAA' }); v.say({ type: 'join', code: 'AAAAAAAA' });
    v.say({ type: 'join', code, name: 'x' });
    h.say({ type: 'deny', viewerId: v.c.id });
    v.say({ type: 'join', code: 'AAAAAAAA' });
    clock.t += LIMITS.cooldownMs + 1;
    v.say({ type: 'join', code, name: 'x' });
    h.say({ type: 'admit', viewerId: v.c.id });
    h.say({ type: 'kick' });
    assert.equal(v.c.joinMisses, 3);
    v.say({ type: 'join', code: 'AAAAAAAA' });
    assert.equal(v.closed, null);
    v.say({ type: 'join', code: 'AAAAAAAA' });
    assert.equal(v.last().code, 'too-many');
    assert.equal(v.closed.code, 1008);
  });

  test('the per-rateKey miss window follows the injected clock', () => {
    const { clock, sock } = setup({ connPerKey: 100 });
    for (let i = 0; i < LIMITS.joinMissPerKey / 4; i++) {
      const v = sock('net');
      for (let j = 0; j < 4; j++) v.say({ type: 'join', code: 'AAAAAAAA' });
    }
    const a = sock('net'); a.say({ type: 'join', code: 'AAAAAAAA' });
    assert.equal(a.last().code, 'too-many');
    clock.t += LIMITS.joinMissWindowMs + 1;
    const b = sock('net'); b.say({ type: 'join', code: 'AAAAAAAA' });
    assert.equal(b.last().code, 'not-found', 'window over');
  });
});

describe('share hub: signal relay', () => {
  test('signal is dropped before admit, in both directions', () => {
    const { sock } = setup();
    const h = sock(); h.say({ type: 'host' });
    const v = sock(); v.say({ type: 'join', code: h.last().code, name: 'Sam' });
    v.say({ type: 'signal', data: { sdp: 'offer' } });
    h.say({ type: 'signal', data: { sdp: 'offer' } });
    assert.ok(!h.types().includes('signal'));
    assert.ok(!v.types().includes('signal'));
  });

  test('signal flows only within the admitted pair', () => {
    const { sock, pair } = setup();
    const a = pair();
    const b = pair();
    const stranger = sock();
    a.viewer.say({ type: 'signal', data: { ice: 1 } });
    assert.deepEqual(a.host.last(), { type: 'signal', data: { ice: 1 } });
    a.host.say({ type: 'signal', data: { sdp: 'x' } });
    assert.deepEqual(a.viewer.last(), { type: 'signal', data: { sdp: 'x' } });
    stranger.say({ type: 'signal', data: 'evil' });
    for (const s of [a.host, a.viewer, b.host, b.viewer]) assert.ok(!s.frames.some(f => f.data === 'evil'));
    assert.ok(!b.host.types().includes('signal') && !b.viewer.types().includes('signal'), 'no cross-session leak');
  });

  test('a host without a viewer relays nothing', () => {
    const { sock } = setup();
    const h = sock(); h.say({ type: 'host' });
    h.say({ type: 'signal', data: 1 });
    assert.deepEqual(h.types(), ['hosted']);
  });

  test('oversized, non-object and junk frames are ignored', () => {
    const { pair } = setup();
    const { host, viewer } = pair();
    const before = host.frames.length;
    viewer.say(JSON.stringify({ type: 'signal', data: 'x'.repeat(LIMITS.maxPayload) }));
    viewer.say('not json');
    viewer.say('[1,2]');
    viewer.say('null');
    viewer.say({ type: 'nope' });
    assert.equal(host.frames.length, before);
  });

  test('more than 300 frames in 10 s closes the socket; the window resets', () => {
    const { clock, sock } = setup();
    const s = sock();
    for (let i = 0; i < LIMITS.msgMax; i++) s.say({ type: 'x' });
    assert.equal(s.closed, null);
    clock.t += LIMITS.msgWindowMs + 1;
    s.say({ type: 'x' });
    assert.equal(s.closed, null, 'new window');
    for (let i = 0; i < LIMITS.msgMax; i++) s.say({ type: 'x' });
    assert.equal(s.closed.code, 1008);
  });
});

describe('share hub: ending', () => {
  test('kick removes the viewer, who may knock again after the cooldown', () => {
    const { clock, pair } = setup();
    const { host, viewer, code, viewerId } = pair();
    host.say({ type: 'kick' });
    assert.deepEqual(viewer.last(), { type: 'kicked' });
    assert.deepEqual(host.last(), { type: 'peer-left', viewerId });
    viewer.say({ type: 'signal', data: 1 });
    assert.ok(!host.types().includes('signal'));
    viewer.say({ type: 'join', code, name: 'Sam' });
    assert.equal(viewer.last().code, 'cooldown');
    assert.equal(viewer.last().retryAfter, 60);
    assert.equal(host.last().type, 'peer-left', 'the host hears nothing of a refused knock');
    clock.t += LIMITS.cooldownMs;
    viewer.say({ type: 'join', code, name: 'Sam' });
    assert.equal(viewer.last().type, 'waiting');
    assert.equal(host.last().type, 'knock');
  });

  test('admit / deny / kick from a non-host, or with a wrong or stale viewerId, are ignored', () => {
    const { sock } = setup();
    const h = sock(); h.say({ type: 'host' });
    const code = h.last().code;
    const v = sock(); v.say({ type: 'join', code, name: 'Sam' });
    const outsider = sock();
    const other = sock(); other.say({ type: 'host' });
    const snap = () => [h, v, outsider, other].map(s => s.frames.length);
    const before = snap();
    for (const s of [v, outsider, other]) {
      s.say({ type: 'admit', viewerId: v.c.id });
      s.say({ type: 'deny', viewerId: v.c.id });
      s.say({ type: 'kick' });
    }
    h.say({ type: 'admit', viewerId: 'wrong' });
    h.say({ type: 'admit', viewerId: { $ne: 1 } });
    h.say({ type: 'deny' });
    h.say({ type: 'kick' });
    assert.deepEqual(snap(), before);
    assert.equal(v.last().type, 'waiting');

    // A stale id: the viewer left and another visitor knocks; the old id does nothing.
    const oldId = v.c.id;
    v.say({ type: 'leave' });
    const w = sock(); w.say({ type: 'join', code, name: 'Kim' });
    h.say({ type: 'admit', viewerId: oldId });
    h.say({ type: 'deny', viewerId: oldId });
    assert.equal(w.last().type, 'waiting');
    assert.ok(!v.types().includes('admitted') && !v.types().includes('denied'));
    h.say({ type: 'admit', viewerId: w.c.id });
    assert.equal(w.last().type, 'admitted');
  });

  test('a viewer kick from the viewer side does nothing', () => {
    const { pair } = setup();
    const { host, viewer } = pair();
    const n = host.frames.length;
    viewer.say({ type: 'kick' });
    viewer.say({ type: 'end' });
    viewer.say({ type: 'admit', viewerId: viewer.c.id });
    assert.equal(host.frames.length, n);
    assert.equal(viewer.last().type, 'admitted');
  });

  test('viewer leave → host peer-left; a pending knock leaving tells the host too', () => {
    const { sock, pair } = setup();
    const { host, viewer, viewerId } = pair();
    viewer.say({ type: 'leave' });
    assert.deepEqual(host.last(), { type: 'peer-left', viewerId });
    const h2 = sock(); h2.say({ type: 'host' });
    const k = sock(); k.say({ type: 'join', code: h2.last().code, name: 'K' });
    k.bye();
    assert.deepEqual(h2.last(), { type: 'peer-left', viewerId: k.c.id });
  });

  test('host end → viewer ended, session deleted, code is gone', () => {
    const { hub, sock, pair } = setup();
    const { host, viewer, code } = pair();
    host.say({ type: 'end' });
    assert.deepEqual(viewer.last(), { type: 'ended' });
    assert.equal(hub.stats().sessions, 0);
    const v = sock(); v.say({ type: 'join', code, name: 'x' });
    assert.equal(v.last().code, 'not-found');
    host.say({ type: 'host' });
    assert.equal(host.last().type, 'viewer', 'a socket hosts once');
  });

  test('host disconnect → viewer (or knocker) gets ended', () => {
    const { hub, sock, pair } = setup();
    const { host, viewer } = pair();
    host.bye();
    assert.deepEqual(viewer.last(), { type: 'ended' });
    const h2 = sock(); h2.say({ type: 'host' });
    const k = sock(); k.say({ type: 'join', code: h2.last().code, name: 'K' });
    h2.bye();
    assert.deepEqual(k.last(), { type: 'ended' });
    assert.equal(hub.stats().sessions, 0);
  });

  test('an unanswered knock expires after 60 s', () => {
    const { clock, hub, sock } = setup();
    const h = sock(); h.say({ type: 'host' });
    const code = h.last().code;
    const v = sock(); v.say({ type: 'join', code, name: 'Sam' });
    clock.t += LIMITS.knockTtlMs;
    hub.sweep();
    assert.equal(v.last().type, 'waiting', 'not yet');
    clock.t += 1;
    hub.sweep();
    assert.deepEqual(v.last(), { type: 'denied', reason: 'timeout' });
    assert.deepEqual(h.last(), { type: 'peer-left', viewerId: v.c.id });
    h.say({ type: 'admit', viewerId: v.c.id });
    assert.equal(v.last().type, 'denied', 'a late admit does nothing');
    const w = sock(); w.say({ type: 'join', code, name: 'W' });
    assert.equal(w.last().type, 'waiting', 'the session takes a new knock');
  });

  test('an admitted viewer never expires as a knock; a session dies at 4 h', () => {
    const { clock, hub, pair } = setup();
    const { host, viewer } = pair();
    clock.t += LIMITS.knockTtlMs * 10;
    hub.sweep();
    assert.equal(viewer.last().type, 'admitted');
    clock.t += LIMITS.sessionMaxAgeMs;
    hub.sweep();
    assert.deepEqual(viewer.last(), { type: 'ended', reason: 'expired' });
    assert.deepEqual(host.last(), { type: 'ended', reason: 'expired' });
    assert.equal(hub.stats().sessions, 0);
  });
});

describe('share hub: re-knock limits', () => {
  // host + code; deny(v) answers v's pending knock.
  function hosted(env) {
    const h = env.sock('host-net'); h.say({ type: 'host' });
    const code = h.last().code;
    return { h, code, deny: v => h.say({ type: 'deny', viewerId: v.c.id }) };
  }

  test('deny → cooldown → knock again → … → blocked after 3, also on a fresh socket', () => {
    const env = setup();
    const { h, code, deny } = hosted(env);
    const v = env.sock('pest');
    for (let i = 0; i < LIMITS.strikesToBlock; i++) {
      v.say({ type: 'join', code, name: 'P' });
      assert.equal(v.last().type, 'waiting', `knock ${i + 1}`);
      deny(v);
      v.say({ type: 'join', code, name: 'P' });
      if (i < LIMITS.strikesToBlock - 1) {
        assert.equal(v.last().code, 'cooldown');
        assert.ok(v.last().retryAfter > 0 && v.last().retryAfter <= 60);
      }
      env.clock.t += LIMITS.cooldownMs;
    }
    v.say({ type: 'join', code, name: 'P' });
    assert.equal(v.last().code, 'blocked');
    const fresh = env.sock('pest'); fresh.say({ type: 'join', code, name: 'P' });
    assert.equal(fresh.last().code, 'blocked', 'keyed by rateKey, not socket');
    env.clock.t += LIMITS.sessionMaxAgeMs / 2;
    fresh.say({ type: 'join', code, name: 'P' });
    assert.equal(fresh.last().code, 'blocked', 'for the rest of the session');
    assert.equal(h.frames.filter(f => f.type === 'knock').length, LIMITS.strikesToBlock);
    const friend = env.sock('friend'); friend.say({ type: 'join', code, name: 'F' });
    assert.equal(friend.last().type, 'waiting', 'other visitors are not affected');
    const h2 = env.sock(); h2.say({ type: 'host' });
    fresh.say({ type: 'join', code: h2.last().code, name: 'P' });
    assert.equal(fresh.last().type, 'waiting', 'a block is per session');
  });

  test('a knock-timeout squatter frees the slot for the real viewer, then gets blocked', () => {
    const env = setup();
    const { code } = hosted(env);
    const squat = env.sock('squat');
    for (let i = 0; i < LIMITS.strikesToBlock; i++) {
      squat.say({ type: 'join', code, name: 'S' });
      assert.equal(squat.last().type, 'waiting');
      env.clock.t += LIMITS.knockTtlMs + 1;
      env.hub.sweep();
      assert.deepEqual(squat.last(), { type: 'denied', reason: 'timeout' });
      squat.say({ type: 'join', code, name: 'S' });
      assert.equal(squat.last().code, i < LIMITS.strikesToBlock - 1 ? 'cooldown' : 'blocked', 'cannot re-take the slot at once');
      const real = env.sock(`real${i}`); real.say({ type: 'join', code, name: 'R' });
      assert.equal(real.last().type, 'waiting', 'the real viewer gets the slot');
      real.say({ type: 'leave' });
      env.clock.t += LIMITS.cooldownMs;
    }
    squat.say({ type: 'join', code, name: 'S' });
    assert.equal(squat.last().code, 'blocked');
  });

  test('a kick is a strike too', () => {
    const env = setup();
    const { h, code } = hosted(env);
    const v = env.sock('pest');
    for (let i = 0; i < LIMITS.strikesToBlock; i++) {
      v.say({ type: 'join', code, name: 'P' });
      h.say({ type: 'admit', viewerId: v.c.id });
      h.say({ type: 'kick' });
      env.clock.t += LIMITS.cooldownMs;
    }
    v.say({ type: 'join', code, name: 'P' });
    assert.equal(v.last().code, 'blocked');
  });

  test('knocks per socket and per rateKey are capped even without a deny', () => {
    const env = setup({ connPerKey: 100 });
    const { h, code } = hosted(env);
    const v = env.sock('net');
    for (let i = 0; i < LIMITS.knocksPerSocket; i++) { v.say({ type: 'join', code, name: 'x' }); v.say({ type: 'leave' }); }
    v.say({ type: 'join', code, name: 'x' });
    assert.equal(v.last().code, 'knock-limit');
    let knocks = LIMITS.knocksPerSocket;
    while (knocks < LIMITS.knocksPerKey) {
      const w = env.sock('net');
      w.say({ type: 'join', code, name: 'x' });
      assert.equal(w.last().type, 'waiting');
      w.say({ type: 'leave' });
      knocks++;
    }
    const last = env.sock('net'); last.say({ type: 'join', code, name: 'x' });
    assert.equal(last.last().code, 'blocked');
    assert.equal(h.frames.filter(f => f.type === 'knock').length, LIMITS.knocksPerKey);
  });

  test('the per-session record is bounded (oldest visitor forgotten)', () => {
    const env = setup({ strikeKeysMax: 3 });
    const { code, deny } = hosted(env);
    const first = env.sock('k0');
    first.say({ type: 'join', code, name: 'x' }); deny(first);
    first.say({ type: 'join', code, name: 'x' });
    assert.equal(first.last().code, 'cooldown');
    for (let i = 1; i <= 3; i++) {
      const v = env.sock(`k${i}`); v.say({ type: 'join', code, name: 'x' }); deny(v);
    }
    first.say({ type: 'join', code, name: 'x' });
    assert.equal(first.last().type, 'waiting', 'evicted, so no cooldown left');
  });
});

describe('share-ws attach layer (127.0.0.1, ephemeral port)', () => {
  const http = require('http');
  const WebSocket = require('ws');
  const { attachShareSignaling } = require('../lib/screen-share-signaling');
  const ORIGIN = 'http://localhost:8080';

  async function serve(limits) {
    const server = http.createServer((req, res) => { res.statusCode = 404; res.end(); });
    const router = makeWsRouter({ server, gate: { blocksUpgrade: () => false }, origins: [ORIGIN] });
    const hub = attachShareSignaling(router, { hub: createShareHub({ limits }) });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const url = `ws://127.0.0.1:${server.address().port}/share-ws`;
    const close = () => new Promise(r => { server.closeAllConnections(); server.close(() => r()); });
    return { hub, url, close };
  }
  // Resolves with { ws } (open), { status } (refused with an HTTP answer) or { error }.
  function connect(url, origin) {
    return new Promise(resolve => {
      const ws = new WebSocket(url, origin ? { origin } : {});
      ws.on('open', () => resolve({ ws }));
      ws.on('unexpected-response', (req, res) => { resolve({ status: res.statusCode }); req.destroy(); });
      ws.on('error', e => resolve({ error: e.code || e.message }));
    });
  }

  test('a foreign or missing Origin gets 403', async () => {
    const s = await serve();
    try {
      assert.equal((await connect(s.url, 'https://evil.example')).status, 403);
      assert.equal((await connect(s.url, null)).status, 403);
      assert.equal(s.hub.stats().clients, 0);
    } finally { await s.close(); }
  });

  test('over the connection cap the socket is destroyed before the upgrade', async () => {
    const s = await serve({ connPerKey: 0 });
    try {
      const r = await connect(s.url, ORIGIN);
      assert.ok(!r.ws && !r.status, 'no upgrade and no HTTP answer');
      assert.ok(r.error);
      assert.equal(s.hub.stats().clients, 0);
    } finally { await s.close(); }
  });

  test('a frame over maxPayload closes the socket (1009) and frees its state', async () => {
    const s = await serve();
    try {
      const { ws } = await connect(s.url, ORIGIN);
      assert.ok(ws);
      const hosted = await new Promise(r => { ws.once('message', m => r(JSON.parse(m))); ws.send(JSON.stringify({ type: 'host' })); });
      assert.equal(hosted.type, 'hosted');
      assert.equal(s.hub.stats().sessions, 1);
      const code = await new Promise(r => { ws.on('close', c => r(c)); ws.send('x'.repeat(LIMITS.maxPayload + 1)); });
      assert.equal(code, 1009);
      for (let i = 0; i < 50 && s.hub.stats().clients; i++) await new Promise(r => setTimeout(r, 10));
      assert.deepEqual(s.hub.stats(), { clients: 0, keys: 0, sessions: 0 });
    } finally { await s.close(); }
  });
});

describe('share hub: capacity and cleanup', () => {
  test('per-key and total connection caps', () => {
    const { hub, sock } = setup({ connTotal: 8 });
    const mine = [];
    for (let i = 0; i < LIMITS.connPerKey; i++) mine.push(sock('one'));
    assert.ok(mine.every(s => s.c));
    assert.equal(hub.canAccept('one'), false);
    assert.equal(sock('one').c, null);
    sock('two'); sock('two');
    assert.equal(hub.canAccept('three'), false, 'total cap');
    mine[0].bye();
    assert.equal(hub.canAccept('one'), true);
  });

  test('every socket closing frees all state', () => {
    const { hub, sock, pair } = setup();
    const all = [];
    for (let i = 0; i < 3; i++) { const p = pair(); all.push(p.host, p.viewer); }
    const h = sock(); h.say({ type: 'host' });
    const k = sock(); k.say({ type: 'join', code: h.last().code, name: 'K' });
    const idle = sock();
    all.push(h, k, idle);
    assert.equal(hub.stats().sessions, 4);
    for (const s of all) s.bye();
    assert.deepEqual(hub.stats(), { clients: 0, keys: 0, sessions: 0 });
    all[0].bye();
    assert.deepEqual(hub.stats(), { clients: 0, keys: 0, sessions: 0 }, 'double close is harmless');
    assert.equal(all[0].say({ type: 'host' }), false, 'a closed client is ignored');
  });

  test('a viewer is never sent a session code', () => {
    const { pair } = setup();
    const a = pair();
    const b = pair();
    const leak = (s, needle) => s.frames.some(f => JSON.stringify(f).includes(needle));
    assert.ok(!leak(a.viewer, b.code) && !leak(b.viewer, a.code));
    assert.ok(!leak(a.viewer, a.code), 'the viewer is never sent the code');
  });
});

describe('ws-common', () => {
  test('wsParse accepts only plain objects', () => {
    assert.deepEqual(wsParse('{"a":1}'), { a: 1 });
    assert.deepEqual(wsParse(Buffer.from('{"a":1}')), { a: 1 });
    for (const raw of ['[1]', 'null', '1', '"s"', '{bad', '']) assert.equal(wsParse(raw), null);
  });

  test('router: unknown path destroyed, gated path 503, origin check, one listener', () => {
    const server = new EventEmitter();
    const blocked = new Set(['/b-ws']);
    const r = makeWsRouter({ server, gate: { blocksUpgrade: p => blocked.has(p) }, origins: ['https://site.example/', ''] });
    const hits = [];
    r.register('/a-ws', req => hits.push(req.url));
    r.register('/b-ws', req => hits.push(req.url));
    assert.equal(server.listenerCount('upgrade'), 1);
    const sock = () => ({ ended: null, destroyed: false, end(s) { this.ended = s; }, destroy() { this.destroyed = true; } });

    const s1 = sock(); server.emit('upgrade', { url: '/nope' }, s1, null);
    assert.ok(s1.destroyed && s1.ended === null, 'unknown: destroyed without a status line');
    const s2 = sock(); server.emit('upgrade', { url: '/b-ws?x=1' }, s2, null);
    assert.match(s2.ended, /^HTTP\/1\.1 503 Service Unavailable\r\n/);
    assert.ok(s2.destroyed);
    const s3 = sock(); server.emit('upgrade', { url: '/a-ws?x=1' }, s3, null);
    assert.deepEqual(hits, ['/a-ws?x=1']);

    assert.equal(r.originAllowed({ headers: { origin: 'https://site.example' } }), true);
    assert.equal(r.originAllowed({ headers: { origin: 'https://evil.example' } }), false);
    assert.equal(r.originAllowed({ headers: {} }), false);
  });
});

describe('room-code', () => {
  test('8 chars from the unambiguous alphabet, retried while taken', () => {
    const code = roomCode();
    assert.equal(code.length, 8);
    for (const ch of code) assert.ok(ROOM_CODE_ALPHABET.includes(ch));
    assert.doesNotMatch(ROOM_CODE_ALPHABET, /[01OIL]/);
    let calls = 0;
    roomCode(() => ++calls < 3);
    assert.equal(calls, 3);
  });
});
