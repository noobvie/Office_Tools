'use strict';

// Shared set-up for admin route tests that need a signed-in operator: the real admin app on an
// ephemeral 127.0.0.1 port (the test client plays nginx: X-Real-IP admits it through the CIDR
// list), one database shared with the REAL public reviews router on a second port, a fake clock
// and a two-tool registry. The __Host- cookie is read from Set-Cookie, never from a jar.
// Not a test file: `npm test` only runs *.test.js.

const http = require('http');
const assert = require('node:assert/strict');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../../db/schema');
const auth = require('../../admin/lib/auth');
const { createAdminApp } = require('../../admin/server');
const { mountReviews } = require('../../routes/reviews-mount');
const { makeDonatePublicRoutes } = require('../../routes/donate-public');
const { solve } = require('../../lib/bot-guard/pow');

const T0 = 1_800_000_000_000;
const PW = 'correct horse battery staple';
const OK_IP = '203.0.113.7';
const REGISTRY = [
  { path: 'alpha', cat: 'Test', name: 'Alpha', icon: 'A', desc: 'first' },
  { path: 'beta', cat: 'Test', name: 'Beta', icon: 'B', desc: 'second' },
];

function send(port, method, urlPath, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const h = { ...headers };
    if (data !== null) { h['content-type'] = 'application/json'; h['content-length'] = Buffer.byteLength(data); }
    for (const k of Object.keys(h)) if (h[k] === null) delete h[k];
    const r = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: h, agent: false }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(out); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text: out, json });
      });
    });
    r.on('error', reject);
    r.end(data === null ? undefined : data);
  });
}

/** options: { turnstile (a provider or null; when given, the PUBLIC process is configured for Turnstile too), gate ({allowCidrs, allowCountries}), dbFile (a file database
 *  instead of memory; the PUBLIC router then gets its own second connection, as the public API
 *  process has in production), toolsExtra (merged into the admin app's tools option: uploadsDir, dbPath, probes) } */
async function setupAdmin({ turnstile = null, gate = { allowCidrs: ['203.0.113.0/24'], allowCountries: [] }, dbFile = null, toolsExtra = {} } = {}) {
  const db = new DatabaseSync(dbFile || ':memory:');
  schema.init(db);
  const pubDb = dbFile ? new DatabaseSync(dbFile) : db;
  if (dbFile) schema.init(pubDb);
  const clock = { t: T0 };
  const now = () => clock.t;
  const tools = { getRegistry: () => REGISTRY, stateDir: null, webRoot: null, ...toolsExtra };
  const built = createAdminApp({ db, sessionSecret: 'x'.repeat(48), now, turnstile, tools });
  built.settings.setGateLists(gate);
  built.settings.setPowBits(8);
  await auth.setPassword(db, PW, { params: { N: 1024 } });
  const server = await new Promise(r => { const s = built.app.listen(0, '127.0.0.1', () => r(s)); });

  const pubApp = express();
  pubApp.use(express.json());
  pubApp.use(mountReviews({ db: pubDb, toolState: built.toolState, env: { REVIEW_SECRET: 'k'.repeat(48), ...(turnstile ? { TURNSTILE_SITE_KEY: 'site-key-not-secret', TURNSTILE_SECRET: 'test-secret' } : {}) }, now, limits: { writePerMin: 10_000, reportsPerHour: 10_000, reportsPerDay: 10_000, netPerWindow: 10_000 } }));
  pubApp.use(makeDonatePublicRoutes({ db: pubDb }));
  const pubServer = await new Promise(r => { const s = pubApp.listen(0, '127.0.0.1', () => r(s)); });

  const ctx = { db, clock, now, server, pubServer, port: server.address().port, pubPort: pubServer.address().port, cookie: null, ...built };
  ctx.req = (method, p, o = {}) => {
    const cookie = 'cookie' in o ? o.cookie : ctx.cookie;
    const headers = { 'x-real-ip': OK_IP, 'x-ot-admin': '1', ...(cookie ? { cookie: `__Host-ot_admin=${cookie}` } : {}), ...(o.headers || {}) };
    return send(ctx.port, method, p, { body: o.body, headers });
  };
  ctx.pub = (method, p, { ip = '198.51.100.1', body } = {}) => send(ctx.pubPort, method, p, { body, headers: { 'x-real-ip': ip } });
  ctx.login = async () => {
    const ch = (await ctx.req('GET', '/auth/challenge', { cookie: null })).json;
    clock.t += 4000;
    const r = await ctx.req('POST', '/auth/login', {
      cookie: null,
      body: { password: PW, bg_stamp: ch.stamp, pow_token: ch.challenge.token, pow_solution: solve(ch.challenge.token, ch.challenge.bits) },
    });
    assert.equal(r.status, 200);
    return [].concat(r.headers['set-cookie']).find(c => c.startsWith('__Host-ot_admin=')).split(';')[0].split('=')[1];
  };
  ctx.cookie = await ctx.login();
  /** Move the clock and sign in again: a long jump ends the session. */
  ctx.jump = async ms => { clock.t += ms; ctx.cookie = await ctx.login(); };
  /** A solved public challenge, with the minimum fill time waited out. */
  ctx.botFields = async ip => {
    const ch = (await ctx.pub('GET', '/api/bot/challenge?surface=reviews', { ip })).json;
    clock.t += 3100;
    return { bg_stamp: ch.stamp, pow_token: ch.challenge.token, pow_solution: solve(ch.challenge.token, ch.challenge.bits) };
  };
  ctx.postReview = async (tool, ip, over = {}) => ctx.pub('POST', `/api/reviews/${tool}`, {
    ip,
    body: { stars: 4, comment: `A fine and useful little tool, thanks ${ip.replace(/\D/g, 'x')}`, nickname: 'Tester', browserToken: `tok-${ip.replace(/\D/g, '-')}`.padEnd(24, 'x'), ...(await ctx.botFields(ip)), ...over },
  });
  ctx.pubDb = pubDb;
  ctx.close = async () => {
    for (const s of [server, pubServer]) { s.closeAllConnections?.(); await new Promise(r => s.close(r)); }
    if (pubDb !== db) pubDb.close();
    db.close();
  };
  return ctx;
}

module.exports = { setupAdmin, send, T0, OK_IP, PW };
