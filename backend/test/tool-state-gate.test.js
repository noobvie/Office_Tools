'use strict';

// lib/tool-state-gate.js on a real Express app (127.0.0.1, ephemeral port): the status and
// headers per state, shared endpoints, Express's own path matching, the upgrade check.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../db/schema');
const { makeToolState } = require('../lib/tool-state');
const { makeToolStateGate, blockFor } = require('../lib/tool-state-gate');

const H = 3_600_000;
const T0 = 1_800_000_000_000;
const REG = ['dns-lookup', 'domain-checker', 'ping', 'my-ip', 'dnsbl-checker', 'file-drop', 'webrtc-ice-test', 'url-shortener']
  .map(p => ({ path: p, cat: 'x', name: p }));
const ROUTES = {
  'GET /api/domain/dns': ['dns-lookup', 'domain-checker'],
  'GET /api/net/ping': ['ping'],
  'GET /ip': ['my-ip', 'dnsbl-checker'],
  'GET /api/tools/s/:code': ['url-shortener'],
  'POST /api/tools/s': ['url-shortener'],
  'WS /drop-ws': ['file-drop'],
};

let srv; let port; let state; let clock; let db;

before(async () => {
  db = new DatabaseSync(':memory:');
  schema.init(db);
  clock = { t: T0 };
  state = makeToolState({ db, getRegistry: () => REG, now: () => clock.t, cacheMs: 0 });
  const app = express();
  app.use(makeToolStateGate(state, { routes: ROUTES, now: () => clock.t }));
  const ok = (req, res) => res.json({ route: req.route.path });
  app.get('/api/domain/dns', ok);
  app.get('/api/net/ping', ok);
  app.get('/ip', ok);
  app.get('/api/tools/s/:code', ok);
  app.post('/api/tools/s', ok);
  app.get('/api/health', ok);
  srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  port = srv.address().port;
});
after(() => new Promise(r => srv.close(r)));

function get(p, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method }, res => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(body); } catch { /* not JSON */ } resolve({ status: res.statusCode, headers: res.headers, json }); });
    });
    req.on('error', reject);
    req.end();
  });
}

function setRow(id, row) {
  db.prepare('DELETE FROM tool_state WHERE tool_id = ?').run(id);
  if (row) db.prepare('INSERT INTO tool_state (tool_id, state, until, redirect_to, updated) VALUES (?, ?, ?, ?, 1)').run(id, row.state, row.until ?? null, row.redirect_to ?? null);
}

test('a live tool passes; each state answers its own status and body', async () => {
  assert.equal((await get('/api/net/ping')).status, 200);
  setRow('ping', { state: 'paused' });
  let r = await get('/api/net/ping');
  assert.equal(r.status, 503);
  assert.deepEqual(r.json, { error: 'tool_paused' });
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['retry-after'], undefined);

  setRow('ping', { state: 'maintenance', until: T0 + 90_500 });
  r = await get('/api/net/ping');
  assert.equal(r.status, 503);
  assert.deepEqual(r.json, { error: 'tool_maintenance', until: T0 + 90_500 });
  assert.equal(r.headers['retry-after'], '91');

  clock.t = T0 + 90_500 + H;                     // inside the grace hour: still maintenance
  r = await get('/api/net/ping');
  assert.equal(r.json.error, 'tool_maintenance');
  assert.equal(r.headers['retry-after'], '300');
  clock.t += 1;                                  // past it: paused
  assert.deepEqual((await get('/api/net/ping')).json, { error: 'tool_paused' });
  clock.t = T0;

  setRow('ping', { state: 'hidden' });
  assert.deepEqual((await get('/api/net/ping')).json, { error: 'tool_unavailable' });
  setRow('ping', { state: 'retired', redirect_to: 'my-ip' });
  r = await get('/api/net/ping');
  assert.equal(r.status, 410);
  assert.deepEqual(r.json, { error: 'tool_retired' });
  setRow('ping', null);
  assert.equal((await get('/api/net/ping')).status, 200);
});

test('a shared endpoint is blocked only when every tool using it is not live', async () => {
  setRow('dns-lookup', { state: 'paused' });
  assert.equal((await get('/api/domain/dns')).status, 200, 'domain-checker still live');
  setRow('domain-checker', { state: 'maintenance', until: T0 + 600_000 });
  const r = await get('/api/domain/dns');
  assert.equal(r.status, 503);
  assert.equal(r.json.error, 'tool_maintenance', 'the soonest-back state wins');
  assert.equal(r.headers['retry-after'], '600');
  setRow('dns-lookup', null);
  setRow('domain-checker', null);
});

test('the gate matches every spelling Express routes: case, trailing slash, params, HEAD', async () => {
  setRow('url-shortener', { state: 'paused' });
  setRow('my-ip', { state: 'paused' });
  setRow('dnsbl-checker', { state: 'hidden' });
  try {
    for (const p of ['/api/tools/s/abc', '/API/Tools/S/abc', '/api/tools/s/abc/', '/api/tools/s/abc?x=1', '/IP', '/ip/']) {
      assert.equal((await get(p)).status, 503, p);
    }
    assert.equal((await get('/api/tools/s', 'POST')).status, 503);
    assert.equal((await get('/api/tools/s/abc', 'HEAD')).status, 503);
    assert.equal((await get('/api/health')).status, 200, 'unmapped routes are not touched');
    assert.equal((await get('/api/tools/s/a/b')).status, 404, 'a path no route matches falls through');
  } finally {
    setRow('url-shortener', null); setRow('my-ip', null); setRow('dnsbl-checker', null);
  }
});

test('WebSocket upgrade paths and a failing state read', () => {
  const gate = makeToolStateGate(state, { routes: ROUTES });
  assert.equal(gate.blocksUpgrade('/drop-ws'), false);
  setRow('file-drop', { state: 'paused' });
  assert.equal(gate.blocksUpgrade('/drop-ws'), true);
  assert.equal(gate.blocksUpgrade('/chat-ws'), false, 'unmapped upgrade path');
  setRow('file-drop', null);

  const logs = [];
  const broken = makeToolStateGate({ stateOf() { throw new Error('db locked'); } }, { routes: ROUTES, log: (...a) => logs.push(a.join(' ')) });
  assert.equal(broken.blocksUpgrade('/drop-ws'), false, 'fails open');
  assert.match(logs[0], /db locked/);
  assert.throws(() => makeToolStateGate(state, { routes: { 'FETCH /x': ['ping'] } }), /unknown method/);
  assert.equal(blockFor(state, []), null);
});
