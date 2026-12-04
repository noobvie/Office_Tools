'use strict';

// Shared set-up for the review route tests: the real reviews router (routes/reviews-mount.js)
// on an Express app bound to 127.0.0.1 on an ephemeral port, an in-memory database at the
// latest schema, an injected clock and a registry of numbered tools. A visitor is an
// address sent in X-Real-IP (client-ip.js believes it because the peer is loopback).
// Not a test file: `npm test` only runs *.test.js.

const http = require('http');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../../db/schema');
const { makeToolState } = require('../../lib/tool-state');
const { makeKeyedHash } = require('../../lib/keyed-hash');
const { solve } = require('../../lib/bot-guard/pow');
const { mountReviews } = require('../../routes/reviews-mount');

const T0 = 1_800_000_000_000;
const SECRET = 'k'.repeat(48);
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const toolId = n => `tool-${String(n).padStart(2, '0')}`;
const letters = n => String.fromCharCode(97 + (n % 26)) + String.fromCharCode(97 + (Math.floor(n / 26) % 26)) + String.fromCharCode(97 + (Math.floor(n / 676) % 26));

async function makeHarness({ secret = SECRET, limits = { writePerMin: 10_000, reportsPerHour: 10_000, reportsPerDay: 10_000, netPerWindow: 10_000 }, tools = 14 } = {}) {
  const clock = { t: T0 };
  const now = () => clock.t;
  const registry = [];
  for (let i = 1; i <= tools; i++) registry.push({ path: toolId(i), cat: 'Test', name: `Tool ${i}`, icon: 'x', desc: 'd' });
  registry.push({ path: 'draft-tool', cat: 'Test', name: 'Draft', icon: 'x', desc: 'd', release: 'draft' });
  registry.push({ path: 'paused-tool', cat: 'Test', name: 'Paused', icon: 'x', desc: 'd' });

  const db = new DatabaseSync(':memory:');
  schema.init(db);
  db.prepare("INSERT INTO admin_settings (key, value_json) VALUES ('pow_bits', '8')").run();   // fast to solve
  db.prepare("INSERT INTO tool_state (tool_id, state, updated) VALUES ('paused-tool', 'paused', 1)").run();

  const toolState = makeToolState({ db, getRegistry: () => registry, now, anchors: [], cacheMs: 0 });
  const app = express();
  app.use(express.json());
  app.use(mountReviews({ db, toolState, env: { REVIEW_SECRET: secret }, now, limits }));
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const port = srv.address().port;
  const keyed = secret ? makeKeyedHash(secret) : null;

  function call(method, path, { ip = '203.0.113.1', body } = {}) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const headers = { 'x-real-ip': ip };
      if (data !== null) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(data); }
      const req = http.request({ host: '127.0.0.1', port, path, method, headers, agent: false }, res => {
        let out = '';
        res.on('data', c => { out += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(out); } catch { /* not JSON */ }
          resolve({ status: res.statusCode, headers: res.headers, text: out, json });
        });
      });
      req.on('error', reject);
      if (data !== null) req.write(data);
      req.end();
    });
  }

  /** A solved challenge for `surface`, with the minimum fill time already waited out. */
  async function botFields(ip, surface = 'reviews') {
    const ch = (await call('GET', `/api/bot/challenge?surface=${surface}`, { ip })).json;
    clock.t += 3100;
    return { bg_stamp: ch.stamp, pow_token: ch.challenge.token, pow_solution: solve(ch.challenge.token, ch.challenge.bits) };
  }

  let counter = 0;
  const uniqueComment = () => `Helpful little tool, reviewed ${letters(counter++)} today.`;
  const tokenFor = name => `tok-${String(name).replace(/[^A-Za-z0-9]/g, '-')}`.padEnd(24, 'x').slice(0, 64);

  /** POST a review as `ip`. `over` overrides body fields; `bot: false` skips the challenge. */
  async function submit(tool, { ip = '203.0.113.1', token = tokenFor(ip), bot = true, ...over } = {}) {
    const body = { stars: 5, comment: uniqueComment(), nickname: 'Tester', browserToken: token, ...over };
    if (bot) Object.assign(body, await botFields(ip));
    return call('POST', `/api/reviews/${tool}`, { ip, body });
  }

  /** POST a report as `ip`; a solved challenge is added unless `bot: false`. */
  async function report(tool, id, { ip = '203.0.113.50', body = {}, bot = true } = {}) {
    const b = { ...body };
    if (bot) Object.assign(b, await botFields(ip));
    return call('POST', `/api/reviews/${tool}/${id}/report`, { ip, body: b });
  }
  const get = (tool, query = '') => call('GET', `/api/reviews/${tool}${query}`);
  const rows = tool => db.prepare('SELECT * FROM reviews WHERE tool_id = ? ORDER BY id').all(tool).map(r => ({ ...r }));

  async function close() {
    srv.closeAllConnections?.();
    await new Promise(r => srv.close(r));
  }

  return { db, clock, keyed, toolState, call, botFields, submit, report, get, rows, tokenFor, uniqueComment, close, port };
}

module.exports = { makeHarness, toolId, T0, SECRET, MIN, HOUR, DAY };
