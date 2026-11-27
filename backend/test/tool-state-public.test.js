'use strict';

// routes/tool-state-public.js on a real Express app (127.0.0.1, ephemeral port): the
// renderer's status, headers and body for every state, the secret, and /api/tools/state.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../db/schema');
const { makeToolState } = require('../lib/tool-state');
const { makeToolStatePublicRoutes } = require('../routes/tool-state-public');

const H = 3_600_000;
const T0 = 1_800_000_000_000;
const SECRET = 'f'.repeat(64);
const REG = [
  { path: 'dns-lookup', cat: '🌐 Net', name: 'DNS Lookup', icon: '📋', desc: 'DNS records' },
  { path: 'reverse-dns', cat: '🌐 Net', name: 'Reverse DNS', icon: '🔁', desc: 'PTR' },
  { path: 'ping', cat: '🌐 Net', name: 'Ping', icon: '📡', desc: 'ICMP' },
  { path: 'secret-new', cat: '🌐 Net', name: 'Secret New', icon: '🆕', desc: 'draft', release: 'draft' },
];
const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'tool-page-dns-lookup.html'), 'utf8');

let srv; let port; let db; let clock; let tmp;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-tsp-'));
  for (const id of ['dns-lookup', 'reverse-dns', 'ping']) {
    fs.mkdirSync(path.join(tmp, id));
    fs.writeFileSync(path.join(tmp, id, 'index.html'), id === 'dns-lookup' ? FIXTURE : `<html><head><title>${id}</title></head><body>STATIC ${id}</body></html>`);
  }
  db = new DatabaseSync(':memory:');
  schema.init(db);
  clock = { t: T0 };
  const toolState = makeToolState({ db, getRegistry: () => REG, now: () => clock.t, anchors: ['network-security'] });
  const app = express();
  app.use(makeToolStatePublicRoutes({ toolState, toolsDir: tmp, internalSecret: SECRET, now: () => clock.t }));
  srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  port = srv.address().port;
});
after(async () => {
  await new Promise(r => srv.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

function get(p, { secret = SECRET, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const headers = secret === null ? {} : { 'x-ot-internal': secret };
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, res => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function setRow(id, row) {
  db.prepare('DELETE FROM tool_state WHERE tool_id = ?').run(id);
  if (row) db.prepare('INSERT INTO tool_state (tool_id, state, message, until, redirect_to, updated) VALUES (?, ?, ?, ?, ?, 1)').run(id, row.state, row.message ?? '', row.until ?? null, row.redirect_to ?? null);
}

const page = id => `/internal/tool-page/${id}`;

test('the renderer needs the exact secret, the exact path and a well-formed id', async () => {
  setRow('dns-lookup', { state: 'paused' });
  assert.equal((await get(page('dns-lookup'))).status, 200);
  assert.equal((await get(page('dns-lookup'), { secret: null })).status, 404);
  assert.equal((await get(page('dns-lookup'), { secret: SECRET.slice(1) })).status, 404);
  assert.equal((await get(page('dns-lookup'), { secret: `${SECRET}x` })).status, 404);
  assert.equal((await get('/INTERNAL/tool-page/dns-lookup')).status, 404, 'case-sensitive');
  assert.equal((await get('/internal/tool-page/dns-lookup/')).status, 404, 'strict');
  assert.equal((await get('/internal/tool-page/DNS-lookup')).status, 404);
  assert.equal((await get('/internal/tool-page/..%2Fetc')).status, 404);
  setRow('dns-lookup', null);
});

test('paused: 200 shell with the SEO content, no-cache, no noindex', async () => {
  setRow('dns-lookup', { state: 'paused', message: 'Upgrading <b>the</b> resolver' });
  const r = await get(page('dns-lookup'));
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /^text\/html; charset=utf-8/);
  assert.equal(r.headers['cache-control'], 'no-cache');
  assert.equal(r.headers['x-robots-tag'], undefined);
  assert.equal(r.headers['retry-after'], undefined);
  assert.ok(r.body.includes('<link rel="canonical" href="https://tools.grin.money/tools/dns-lookup/">'));
  assert.ok(r.body.includes('application/ld+json'));
  assert.ok(r.body.includes('<section class="tool-about">'));
  assert.ok(r.body.includes('Upgrading &lt;b&gt;the&lt;/b&gt; resolver'));
  assert.ok(r.body.includes('href="../reverse-dns/"'), 'related live tool');
  assert.ok(!r.body.includes('id="dnsHost"'));
  setRow('dns-lookup', null);
});

test('maintenance: 503 + Retry-After + shell, no-store; after until + 1 h a 200 paused shell', async () => {
  setRow('dns-lookup', { state: 'maintenance', until: T0 + 2 * H });
  let r = await get(page('dns-lookup'));
  assert.equal(r.status, 503);
  assert.equal(r.headers['retry-after'], String(2 * 3600));
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.ok(r.body.includes('Down for maintenance'));
  assert.ok(r.body.includes('<title>DNS Lookup'));
  clock.t = T0 + 2 * H + 30 * 60_000;
  r = await get(page('dns-lookup'));
  assert.equal(r.status, 503, 'still inside the grace hour');
  assert.equal(r.headers['retry-after'], '300');
  clock.t = T0 + 3 * H + 1;
  r = await get(page('dns-lookup'));
  assert.equal(r.status, 200, 'never a 503 longer than until + 1 h');
  assert.equal(r.headers['retry-after'], undefined);
  assert.ok(r.body.includes('Temporarily unavailable'));
  clock.t = T0;
  setRow('dns-lookup', null);
});

test('hidden and draft: 200 shell + X-Robots-Tag noindex', async () => {
  setRow('ping', { state: 'hidden' });
  let r = await get(page('ping'));
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-robots-tag'], 'noindex');
  assert.ok(r.body.includes('<meta name="robots" content="noindex">'));
  assert.ok(!r.body.includes('STATIC ping'), 'never the tool itself');
  setRow('ping', null);
  r = await get(page('secret-new'));
  assert.equal(r.status, 200, 'a draft with no page and no row: a shell, not a 404');
  assert.equal(r.headers['x-robots-tag'], 'noindex');
  assert.ok(!r.body.includes('href="../secret-new/"'));
});

test('retired: 301 to the live target or a hub anchor, cacheable for an hour; never a chain', async () => {
  setRow('ping', { state: 'retired', redirect_to: 'reverse-dns' });
  let r = await get(page('ping'));
  assert.equal(r.status, 301);
  assert.equal(r.headers.location, '/tools/reverse-dns/');
  assert.equal(r.headers['cache-control'], 'public, max-age=3600');
  setRow('reverse-dns', { state: 'retired', redirect_to: '#network-security' });   // written behind validation's back
  r = await get(page('ping'));
  assert.equal(r.headers.location, '/', 'target retired since: the hub, not a second hop');
  r = await get(page('reverse-dns'));
  assert.equal(r.headers.location, '/#network-security');
  r = await get(page('ping'), { method: 'HEAD' });
  assert.equal(r.status, 301);
  setRow('ping', null); setRow('reverse-dns', null);
  r = await get(page('gone-tool'));
  assert.equal(r.status, 404, 'a live id without a page');
});

test('live with a stale marker: the static page itself', async () => {
  const r = await get(page('reverse-dns'));
  assert.equal(r.status, 200);
  assert.equal(r.headers['cache-control'], 'no-cache');
  assert.ok(r.body.includes('STATIC reverse-dns'));
});

test('a marked page the registry does not list yet is the hidden shell, never the working page', async () => {
  fs.mkdirSync(path.join(tmp, 'brand-new'));
  fs.writeFileSync(path.join(tmp, 'brand-new', 'index.html'), '<html><head><title>Brand new</title></head><body>STATIC brand-new</body></html>');
  const r = await get(page('brand-new'));
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-robots-tag'], 'noindex');
  assert.ok(!r.body.includes('STATIC brand-new'));
  assert.ok(r.body.includes('<meta name="robots" content="noindex">'));
});

test('GET /api/tools/state lists the tools that are not live, cacheable for 30 s', async () => {
  setRow('dns-lookup', { state: 'maintenance', until: T0 + H });
  setRow('ping', { state: 'retired', redirect_to: 'reverse-dns' });
  clock.t = T0 + 10_000;                         // past the 5 s read cache
  const r = await get('/api/tools/state', { secret: null });
  clock.t = T0;
  assert.equal(r.status, 200);
  assert.equal(r.headers['cache-control'], 'public, max-age=30');
  assert.deepEqual(JSON.parse(r.body), { tools: {
    'dns-lookup': { state: 'maintenance', until: T0 + H },
    ping: { state: 'retired', until: null },
    'secret-new': { state: 'hidden', until: null },
  } });
  setRow('dns-lookup', null); setRow('ping', null);
});

test('without a usable secret the renderer refuses everything', async () => {
  const toolState = makeToolState({ db, getRegistry: () => REG });
  const warn = console.warn;
  console.warn = () => {};
  let s;
  try {
    const app = express();
    app.use(makeToolStatePublicRoutes({ toolState, toolsDir: tmp, internalSecret: 'short' }));
    s = await new Promise(r => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
    const status = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: s.address().port, path: page('ping'), headers: { 'x-ot-internal': 'short' } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    assert.equal(status, 404);
  } finally {
    console.warn = warn;
    if (s) await new Promise(r => s.close(r));
  }
});
