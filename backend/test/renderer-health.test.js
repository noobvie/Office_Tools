'use strict';

// admin/lib/renderer-health.js against the REAL renderer router (routes/tool-state-public.js)
// on 127.0.0.1, so the 'no_page' / 'not_found' distinction the probe relies on is tested
// where it is produced.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../db/schema');
const { makeToolState } = require('../lib/tool-state');
const { makeToolStatePublicRoutes } = require('../routes/tool-state-public');
const { makeRendererHealth } = require('../admin/lib/renderer-health');

const SECRET = 'c'.repeat(64);
let srv; let port; let hits;

before(async () => {
  const db = new DatabaseSync(':memory:');
  schema.init(db);
  const toolState = makeToolState({ db, getRegistry: () => [{ path: 'alpha', cat: 'x', name: 'Alpha' }] });
  const app = express();
  hits = 0;
  app.use((_req, _res, next) => { hits++; next(); });
  app.use(makeToolStatePublicRoutes({ toolState, toolsDir: null, internalSecret: SECRET }));
  srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  port = srv.address().port;
});
after(() => new Promise(r => srv.close(r)));

test('the right secret is ok, the wrong one is "rejected", a missing one is "no_secret"', async () => {
  const ok = await makeRendererHealth({ port, secret: SECRET }).check();
  assert.deepEqual([ok.ok, ok.code, ok.message], [true, 'ok', '']);
  const bad = await makeRendererHealth({ port, secret: 'd'.repeat(64) }).check();
  assert.deepEqual([bad.ok, bad.code], [false, 'rejected']);
  assert.match(bad.message, /does not accept the tool-state secret/);
  for (const secret of ['', undefined, 'short']) {
    const r = await makeRendererHealth({ port, secret }).check();
    assert.deepEqual([r.ok, r.code], [false, 'no_secret']);
  }
});

test('a port nobody listens on is "unreachable"', async () => {
  const free = await new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const r = await makeRendererHealth({ port: free, secret: SECRET }).check();
  assert.deepEqual([r.ok, r.code], [false, 'unreachable']);
  assert.match(r.message, /did not answer/);
});

test('the answer is cached for 30 s unless a fresh check is asked for', async () => {
  const clock = { t: 1000 };
  const h = makeRendererHealth({ port, secret: SECRET, now: () => clock.t });
  const n0 = hits;
  await h.check(); await h.check();
  assert.equal(hits - n0, 1);
  clock.t += 31_000;
  await h.check();
  assert.equal(hits - n0, 2);
  await h.check({ fresh: true });
  assert.equal(hits - n0, 3);
});
