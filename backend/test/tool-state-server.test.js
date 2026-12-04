'use strict';

// The tool states inside the real API server process (loopback, ephemeral port, scratch DB
// seeded before the start): the gate on a tool endpoint and a shared one, the WebSocket
// upgrade, the internal renderer with the secret nginx sends, and /api/tools/state.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../db/schema');

const SERVER = path.join(__dirname, '..', 'office-tools-server.js');
const TOOLS_DIR = path.join(__dirname, '..', '..', 'tools');
const SECRET = 'a1'.repeat(32);

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function waitListening(child, port) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode})`);
    const ok = await new Promise(r => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });
    if (ok) return;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server did not start listening');
}

function request(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, headers }, res => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve({ status: res.statusCode, upgraded: true }); });
    req.on('error', reject);
    req.end();
  });
}

test('the API server gates non-live tools and renders their pages', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-tss-'));
  const dbFile = path.join(dir, 'tools.db');
  const seed = new DatabaseSync(dbFile);
  schema.init(seed);
  const ins = seed.prepare('INSERT INTO tool_state (tool_id, state, message, until, redirect_to, updated) VALUES (?, ?, ?, ?, ?, 1)');
  ins.run('ping', 'paused', 'Back on Monday', null, null);
  ins.run('dns-lookup', 'maintenance', '', Date.now() + 3_600_000, null);
  ins.run('file-drop', 'hidden', '', null, null);
  ins.run('traceroute', 'retired', '', null, 'ping');
  seed.close();

  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), TOOLS_DB: dbFile, UPLOADS_DIR: path.join(dir, 'up'), TOOLS_DIR, OT_INTERNAL_SECRET: SECRET },
    stdio: 'ignore',
  });
  const exited = new Promise(r => child.once('exit', r));
  try {
    await waitListening(child, port);

    let r = await request(port, '/api/net/ping?host=example.com');
    assert.equal(r.status, 503);
    assert.deepEqual(JSON.parse(r.body), { error: 'tool_paused' });

    r = await request(port, '/api/domain/dns?domain=%25%25');
    assert.equal(r.status, 400, 'domain-checker is live, so the shared DNS endpoint stays open');

    r = await request(port, '/api/tools/turn');
    assert.notEqual(r.status, 503, 'webrtc-ice-test still uses the TURN endpoint');

    r = await request(port, '/drop-ws', { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' });
    assert.equal(r.status, 503, 'the File Drop signaling refuses while the tool is hidden');
    r = await request(port, '/chat-ws', { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' });
    assert.equal(r.status, 403, 'a live tool reaches its own checks (origin)');

    r = await request(port, '/internal/tool-page/ping', { 'X-OT-Internal': SECRET });
    assert.equal(r.status, 200);
    assert.ok(r.body.includes('<link rel="canonical" href="https://tools.grin.money/tools/ping/">'));
    assert.ok(r.body.includes('Back on Monday'));
    r = await request(port, '/internal/tool-page/dns-lookup', { 'X-OT-Internal': SECRET });
    assert.equal(r.status, 503);
    assert.ok(Number(r.headers['retry-after']) > 3500);
    r = await request(port, '/internal/tool-page/traceroute', { 'X-OT-Internal': SECRET });
    assert.equal(r.status, 301);
    assert.equal(r.headers.location, '/tools/ping/', 'ping is paused, a temporary state: the redirect stands');
    r = await request(port, '/internal/tool-page/file-drop', { 'X-OT-Internal': SECRET });
    assert.equal(r.headers['x-robots-tag'], 'noindex');
    r = await request(port, '/internal/tool-page/ping');
    assert.equal(r.status, 404, 'no secret, no renderer');

    r = await request(port, '/api/tools/state');
    const tools = JSON.parse(r.body).tools;
    assert.equal(tools.ping.state, 'paused');
    assert.equal(tools['dns-lookup'].state, 'maintenance');
    assert.equal(tools.traceroute.state, 'retired');
    assert.equal(tools.pomodoro, undefined);
  } finally {
    child.kill();
    await exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
