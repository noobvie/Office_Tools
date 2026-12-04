'use strict';

// Tests for the Internet Speed Test endpoints (lib/speed-test.js). node:test, zero new deps.
//
// Each case mounts the handlers on a throwaway express app on 127.0.0.1:0 — the real
// server file is never required (it would app.listen). keyOf reads an `x-k` header so a
// case can act as two visitors from one address.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const zlib = require('zlib');
const express = require('express');

const { makeSpeedTest } = require('../lib/speed-test');
const { makeKeyedInFlight } = require('../lib/outbound-guards');

const MIB = 1024 * 1024;

async function serve(opts = {}) {
  const speed = makeSpeedTest({ poolBytes: 256 * 1024, keyOf: req => req.headers['x-k'] || 'a', ...opts });
  const app = express();
  app.get('/api/speed/ping', speed.ping);
  app.get('/api/speed/down', speed.down);
  app.post('/api/speed/up', speed.up);
  const srv = http.createServer(app);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return {
    speed, base,
    close: () => new Promise(r => { srv.closeAllConnections?.(); srv.close(r); }),
  };
}

// One request; resolves { status, headers, body: Buffer }.
function request(base, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + path, { method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

const json = r => JSON.parse(r.body.toString('utf8'));

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise(r => setTimeout(r, 20));
  }
  return fn();
}

// Starts a download and resolves once its headers arrived, without reading the body, so
// the server stays blocked on 'drain' and the stream stays open.
function openDownload(base, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + path, { headers, agent: false }, (res) => { res.pause(); resolve({ req, res }); });
    req.on('error', () => {});
    req.on('timeout', reject);
    req.end();
  });
}

describe('makeKeyedInFlight', () => {
  test('counts per key and forgets a key at zero', () => {
    const k = makeKeyedInFlight(2);
    const r1 = k.tryAcquire('x'), r2 = k.tryAcquire('x');
    assert.ok(r1 && r2);
    assert.equal(k.tryAcquire('x'), null);
    assert.ok(k.tryAcquire('y'));
    r1(); r1();                       // release is idempotent
    assert.equal(k.count('x'), 1);
    r2();
    assert.equal(k.count('x'), 0);
    assert.equal(k.keys(), 1);        // only 'y' is left
  });
});

describe('speed test endpoints', () => {
  test('ping: 204 with no-store, no-transform and nosniff', async () => {
    const s = await serve();
    try {
      const r = await request(s.base, '/api/speed/ping?r=123');
      assert.equal(r.status, 204);
      assert.equal(r.body.length, 0);
      assert.equal(r.headers['cache-control'], 'no-store, no-transform');
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
    } finally { await s.close(); }
  });

  test('down: exact length, octet-stream, no Content-Encoding, incompressible', async () => {
    const s = await serve();
    try {
      const r = await request(s.base, `/api/speed/down?bytes=${MIB}&r=1`);
      assert.equal(r.status, 200);
      assert.equal(r.body.length, MIB);
      assert.equal(r.headers['content-length'], String(MIB));
      assert.equal(r.headers['content-type'], 'application/octet-stream');
      assert.equal(r.headers['content-encoding'], undefined);
      assert.equal(r.headers['cache-control'], 'no-store, no-transform');
      assert.ok(zlib.gzipSync(r.body).length >= 0.99 * r.body.length, 'gzip must not shrink the body');
      assert.equal(s.speed.stats().streams, 0);
    } finally { await s.close(); }
  });

  test('down: bad bytes → 400; out-of-range sizes are clamped; default 4 MiB', async () => {
    const s = await serve();
    try {
      for (const q of ['abc', '-1', '1.5', '', '12345678901', '1&bytes=2']) {
        const r = await request(s.base, `/api/speed/down?bytes=${q}`, { method: 'HEAD' });
        assert.equal(r.status, 400, `bytes=${q}`);
      }
      const big = await request(s.base, '/api/speed/down?bytes=9999999999', { method: 'HEAD' });
      assert.equal(big.headers['content-length'], String(32 * MIB));
      const small = await request(s.base, '/api/speed/down?bytes=1', { method: 'HEAD' });
      assert.equal(small.headers['content-length'], String(64 * 1024));
      const def = await request(s.base, '/api/speed/down', { method: 'HEAD' });
      assert.equal(def.headers['content-length'], String(4 * MIB));
    } finally { await s.close(); }
  });

  test('HEAD sends no body and is not charged; the hourly budget refuses the 3rd MiB', async () => {
    const s = await serve({ ipMbPerHour: 2 });
    try {
      for (let i = 0; i < 3; i++) {
        const h = await request(s.base, `/api/speed/down?bytes=${MIB}`, { method: 'HEAD' });
        assert.equal(h.status, 200);
        assert.equal(h.body.length, 0);
      }
      assert.equal((await request(s.base, `/api/speed/down?bytes=${MIB}`)).status, 200);
      assert.equal((await request(s.base, `/api/speed/down?bytes=${MIB}`)).status, 200);
      const r = await request(s.base, `/api/speed/down?bytes=${MIB}`);
      assert.equal(r.status, 429);
      assert.equal(json(r).error, 'hourly test data limit reached');
      assert.ok(Number(r.headers['retry-after']) > 0);
      // Another visitor still has a budget of their own.
      assert.equal((await request(s.base, `/api/speed/down?bytes=${MIB}`, { headers: { 'x-k': 'b' } })).status, 200);
    } finally { await s.close(); }
  });

  test('a refused request charges neither budget', async () => {
    const s = await serve({ ipMbPerHour: 3 });
    try {
      assert.equal((await request(s.base, `/api/speed/down?bytes=${2 * MIB}`)).status, 200);
      // 2 MiB does not fit the 1 MiB left: refused, and the 1 MiB stays available.
      assert.equal((await request(s.base, `/api/speed/down?bytes=${2 * MIB}`)).status, 429);
      assert.equal((await request(s.base, `/api/speed/down?bytes=${MIB}`)).status, 200);
      assert.equal((await request(s.base, `/api/speed/down?bytes=${MIB}`)).status, 429);
    } finally { await s.close(); }
  });

  test('a stalled upload is cut at maxReqMs and its stream released', async () => {
    const s = await serve({ maxReqMs: 300 });
    try {
      const req = http.request(s.base + '/api/speed/up', {
        method: 'POST', agent: false,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(4 * MIB) },
      });
      const failed = new Promise(resolve => { req.on('error', () => resolve(true)); req.on('response', () => resolve(false)); });
      req.write(Buffer.alloc(64 * 1024, 3));   // then nothing more: a slow sender
      assert.ok(await waitFor(() => s.speed.stats().streams === 1), 'upload admitted');
      assert.equal(await failed, true, 'connection dropped, no answer');
      assert.ok(await waitFor(() => s.speed.stats().streams === 0), 'stream released');
    } finally { await s.close(); }
  });

  test('a download the client stops reading is cut at maxReqMs and its stream released', async () => {
    const s = await serve({ maxReqMs: 300 });
    try {
      const open = await openDownload(s.base, `/api/speed/down?bytes=${32 * MIB}`);
      assert.equal(s.speed.stats().streams, 1);
      assert.ok(await waitFor(() => s.speed.stats().streams === 0), 'stream released');
      open.req.destroy();
    } finally { await s.close(); }
  });

  test('client abort mid-download releases the stream', async () => {
    const s = await serve();
    try {
      const { req, res } = await openDownload(s.base, `/api/speed/down?bytes=${32 * MIB}`);
      assert.equal(s.speed.stats().streams, 1);
      res.destroy(); req.destroy();
      assert.ok(await waitFor(() => s.speed.stats().streams === 0), 'stream released');
      assert.equal(s.speed.stats().keys, 0);
    } finally { await s.close(); }
  });

  test('maxStreams reached → 503 busy with Retry-After', async () => {
    const s = await serve({ maxStreams: 1 });
    try {
      const open = await openDownload(s.base, `/api/speed/down?bytes=${32 * MIB}`);
      const r = await request(s.base, `/api/speed/down?bytes=${MIB}`, { headers: { 'x-k': 'b' } });
      assert.equal(r.status, 503);
      assert.equal(json(r).error, 'busy');
      assert.equal(r.headers['retry-after'], '10');
      open.res.destroy(); open.req.destroy();
      assert.ok(await waitFor(() => s.speed.stats().streams === 0));
    } finally { await s.close(); }
  });

  test('maxPerKey reached → 429 for that visitor, another visitor is served', async () => {
    const s = await serve({ maxPerKey: 1 });
    try {
      const open = await openDownload(s.base, `/api/speed/down?bytes=${32 * MIB}`);
      const r = await request(s.base, `/api/speed/down?bytes=${MIB}`);
      assert.equal(r.status, 429);
      assert.equal(json(r).error, 'Too many parallel streams');
      const other = await request(s.base, `/api/speed/down?bytes=${MIB}`, { headers: { 'x-k': 'b' } });
      assert.equal(other.status, 200);
      assert.equal(other.body.length, MIB);
      open.res.destroy(); open.req.destroy();
      assert.ok(await waitFor(() => s.speed.stats().streams === 0));
    } finally { await s.close(); }
  });

  test('up: counts the body and answers { bytes, ms }', async () => {
    const s = await serve();
    try {
      const body = Buffer.alloc(MIB, 7);
      const r = await request(s.base, '/api/speed/up?r=1', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body });
      assert.equal(r.status, 200);
      const j = json(r);
      assert.equal(j.bytes, MIB);
      assert.equal(typeof j.ms, 'number');
      assert.equal(r.headers['cache-control'], 'no-store, no-transform');
      assert.equal(s.speed.stats().streams, 0);
    } finally { await s.close(); }
  });

  test('up: Content-Length over the cap → 413 + Connection: close, body never read', async () => {
    const s = await serve();
    try {
      const r = await new Promise((resolve, reject) => {
        const req = http.request(s.base + '/api/speed/up', {
          method: 'POST', agent: false,
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(40_000_000) },
        }, (res) => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => { req.destroy(); resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }); });
        });
        req.on('error', reject);
        req.flushHeaders();           // headers only: the body is never sent
      });
      assert.equal(r.status, 413);
      assert.equal(r.headers.connection, 'close');
      assert.match(json(r).error, /too large/i);
      assert.equal(s.speed.stats().streams, 0);
    } finally { await s.close(); }
  });

  test('up: chunked body over the cap → connection dropped, stream released', async () => {
    const s = await serve({ maxBytes: MIB });
    try {
      const outcome = await new Promise((resolve) => {
        const req = http.request(s.base + '/api/speed/up', {
          method: 'POST', agent: false, headers: { 'Content-Type': 'application/octet-stream' },
        }, (res) => { res.resume(); res.on('end', () => resolve(`status ${res.statusCode}`)); res.on('error', () => resolve('error')); });
        req.on('error', () => resolve('error'));
        const piece = Buffer.alloc(64 * 1024, 1);
        let sent = 0;
        (function pump() {
          while (sent < 4 * MIB) {
            sent += piece.length;
            if (!req.write(piece)) return req.once('drain', pump);
          }
          req.end();
        })();
      });
      assert.equal(outcome, 'error');
      assert.ok(await waitFor(() => s.speed.stats().streams === 0), 'stream released');
    } finally { await s.close(); }
  });

  test('up: client abort mid-body releases the stream and sends nothing', async () => {
    const s = await serve();
    try {
      const req = http.request(s.base + '/api/speed/up', {
        method: 'POST', agent: false,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(4 * MIB) },
      });
      let answered = false;
      req.on('response', () => { answered = true; });
      req.on('error', () => {});
      req.write(Buffer.alloc(MIB, 2));
      assert.ok(await waitFor(() => s.speed.stats().streams === 1), 'upload admitted');
      req.destroy();
      assert.ok(await waitFor(() => s.speed.stats().streams === 0), 'stream released');
      assert.equal(answered, false);
    } finally { await s.close(); }
  });
});
