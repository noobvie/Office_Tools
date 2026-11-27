'use strict';

// POST /api/tools/view against a real server process (loopback only, scratch DB):
// known ids come from the registry in js/common.js, unknown ids stay rejected, and
// the boot-time schema init leaves a WAL database at the current schema version.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const SERVER = path.join(__dirname, '..', 'office-tools-server.js');
const TOOLS_DIR = path.join(__dirname, '..', '..', 'tools');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function post(port, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: '/api/tools/view', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: out }));
    });
    req.on('error', reject);
    req.end(data);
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

test('tools/view accepts registry ids, rejects unknown ones; DB is WAL at the current version', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-view-'));
  const dbFile = path.join(dir, 'tools.db');
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), TOOLS_DB: dbFile, UPLOADS_DIR: path.join(dir, 'uploads'), TOOLS_DIR },
    stdio: 'ignore',
  });
  const exited = new Promise(r => child.once('exit', r));
  try {
    await waitListening(child, port);
    assert.equal((await post(port, { tool: 'pomodoro' })).status, 200, 'a registered tool is counted');
    for (const bad of ['no-such-tool', '../etc', 'UPPER', '', 'a'.repeat(61)]) {
      assert.equal((await post(port, { tool: bad })).status, 400, `rejects ${JSON.stringify(bad)}`);
    }
    assert.equal((await post(port, {})).status, 400);
  } finally {
    child.kill();
    await exited;
  }
  const db = new DatabaseSync(dbFile);
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, require('../db/schema').MIGRATIONS.length);
    assert.deepEqual(db.prepare('SELECT tool_id, count FROM tool_views').all().map(r => ({ ...r })), [{ tool_id: 'pomodoro', count: 1 }]);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
