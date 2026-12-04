'use strict';

// A short link that was handed out keeps resolving in every state of the url-shortener;
// only creating a new one is gated. Runs the real API server (loopback, ephemeral port,
// scratch DB) once per state.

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

function request(port, p, { method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = body ? { 'Content-Type': 'application/json' } : {};
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, res => {
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, json }); });
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function withShortener(row, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-short-'));
  const dbFile = path.join(dir, 'tools.db');
  const seed = new DatabaseSync(dbFile);
  schema.init(seed);
  seed.exec("CREATE TABLE IF NOT EXISTS short_urls (code TEXT PRIMARY KEY, long_url TEXT NOT NULL, expires TEXT DEFAULT '', created TEXT DEFAULT (datetime('now')))");
  seed.prepare("INSERT INTO short_urls (code, long_url) VALUES ('abcd', 'https://example.com/landing')").run();
  seed.prepare('INSERT INTO tool_state (tool_id, state, message, until, redirect_to, updated) VALUES (?, ?, ?, ?, ?, 1)')
    .run('url-shortener', row.state, '', row.until ?? null, row.redirect_to ?? null);
  seed.close();
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), TOOLS_DB: dbFile, UPLOADS_DIR: path.join(dir, 'up'), TOOLS_DIR },
    stdio: 'ignore',
  });
  const exited = new Promise(r => child.once('exit', r));
  try {
    await waitListening(child, port);
    await fn(port);
  } finally {
    child.kill();
    await exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const CASES = [
  { name: 'paused', row: { state: 'paused' }, create: 503, error: 'tool_paused' },
  { name: 'maintenance', row: { state: 'maintenance', until: Date.now() + 3_600_000 }, create: 503, error: 'tool_maintenance' },
  { name: 'hidden', row: { state: 'hidden' }, create: 503, error: 'tool_unavailable' },
  { name: 'retired', row: { state: 'retired', redirect_to: 'pastebin' }, create: 410, error: 'tool_retired' },
];

for (const c of CASES) {
  test(`url-shortener ${c.name}: an existing /s/ link resolves, a new one is refused`, async () => {
    await withShortener(c.row, async port => {
      let r = await request(port, '/api/tools/s/abcd');
      assert.equal(r.status, 200);
      assert.equal(r.json.long_url, 'https://example.com/landing');
      r = await request(port, '/api/tools/s/zzzz');
      assert.equal(r.status, 404, 'an unknown code is a plain not-found, not a tool-state answer');
      r = await request(port, '/api/tools/s', { method: 'POST', body: { code: 'newone', long_url: 'https://example.org/' } });
      assert.equal(r.status, c.create);
      assert.equal(r.json.error, c.error);
    });
  });
}
