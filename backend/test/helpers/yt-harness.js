'use strict';

// Shared set-up for the YouTube download tests: an in-memory database at the latest schema, a
// scratch cache directory, an injected clock, and (for route tests) the real routes/yt-mount.js
// router on an Express app bound to 127.0.0.1 on an ephemeral port. A visitor is an address sent
// in X-Real-IP (client-ip.js believes it because the peer is loopback).
// Not a test file: `npm test` only runs *.test.js.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../../db/schema');
const { mountYt } = require('../../routes/yt-mount');
const { writeEngineSettings, DEFAULTS } = require('../../lib/yt-settings');

const T0 = 1_800_000_000_000;
const SECRET = 'y'.repeat(48);
const MiB = 1024 * 1024;
const quiet = { log() {}, warn() {}, error() {} };

/** A buffer that passes the magic-byte check for `ext`. */
function mediaBytes(ext, size) {
  const b = crypto.randomBytes(size);
  if (ext === 'mp3') b.write('ID3', 0, 'latin1');
  else b.write('ftyp', 4, 'latin1');
  return b;
}
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

function makeDb() {
  const db = new DatabaseSync(':memory:');
  schema.init(db);
  return db;
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ot-yt-'));
}

function setSettings(db, patch) {
  return writeEngineSettings(db, { ...DEFAULTS, ...patch });
}

async function makeYtHarness({ env = {}, settings = {}, freeBytes = () => 1e15, claimWaitMs = 300, publicOpts = {}, fetchImpl, vpsOpts } = {}) {
  const clock = { t: T0 };
  const now = () => clock.t;
  const db = makeDb();
  const dir = tmpDir();
  setSettings(db, settings);
  const router = mountYt({
    db, now, freeBytes, claimWaitMs, publicOpts, fetchImpl, vpsOpts, log: quiet, startTimers: false,
    env: { YT_SECRET: SECRET, YT_DATA_DIR: path.join(dir, 'cache'), YT_ENGINE_SECRET: 'e'.repeat(43), ...env },
  });
  const app = express();
  const json = express.json();
  app.use((req, res, next) => (req.path === '/api/yt/worker/chunk' ? next() : json(req, res, next)));
  app.use(router);
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const port = srv.address().port;

  function call(method, p, { ip = '203.0.113.1', body, raw, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const data = raw !== undefined ? raw : (body === undefined ? null : Buffer.from(JSON.stringify(body)));
      const h = { 'x-real-ip': ip, ...headers };
      if (data !== null) {
        if (!h['content-type']) h['content-type'] = raw !== undefined ? 'application/octet-stream' : 'application/json';
        h['content-length'] = data.length;
      }
      const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: h, agent: false }, res => {
        const parts = [];
        res.on('data', c => parts.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(parts);
          let jsonBody = null;
          try { jsonBody = JSON.parse(buf.toString('utf8')); } catch { /* not JSON */ }
          resolve({ status: res.statusCode, headers: res.headers, buf, text: buf.toString('utf8'), json: jsonBody });
        });
      });
      req.on('error', reject);
      if (data !== null) req.write(data);
      req.end();
    });
  }

  async function close() {
    router.stopYt();
    await new Promise(r => srv.close(r));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  return { clock, now, db, dir, router, yt: router.yt, port, call, close };
}

module.exports = { makeYtHarness, makeDb, tmpDir, setSettings, mediaBytes, sha256, quiet, T0, SECRET, MiB };
