'use strict';

// lib/yt-engine-vps.js against a stub yt-server on 127.0.0.1:0: the engine header, the job
// hand-off with the decrypted proxy (loopback only), polling, streaming the finished file into
// the cache, failures mapped and scrubbed, server_busy hands the job back, health is cached.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const { makeYtHarness, mediaBytes, sha256, SECRET } = require('./helpers/yt-harness');
const { writeProxy } = require('../lib/yt-settings');

const ENGINE_SECRET = 'e'.repeat(43);
const URL1 = 'https://youtu.be/dQw4w9WgXcQ';

async function stubYtServer(behaviour) {
  const seen = [];
  const jobs = new Map();
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, header: req.headers['x-ot-engine'], body: body ? JSON.parse(body) : null });
      if (req.headers['x-ot-engine'] !== ENGINE_SECRET) { res.statusCode = 404; return res.end(); }
      const json = (code, v) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(v)); };
      if (req.url === '/health') return json(200, { ok: behaviour.healthy !== false });
      if (req.method === 'POST' && req.url === '/internal/jobs') {
        if (behaviour.busy) return json(503, { error: { code: 'server_busy' } });
        const b = JSON.parse(body);
        jobs.set(b.id, { polls: 0 });
        return json(202, { ok: true });
      }
      const m = /^\/internal\/jobs\/([0-9a-f]{32})(\/file)?$/.exec(req.url);
      if (!m || !jobs.has(m[1])) return json(404, {});
      const j = jobs.get(m[1]);
      if (req.method === 'DELETE') { jobs.delete(m[1]); return json(200, { ok: true }); }
      if (m[2]) { res.setHeader('content-type', 'application/octet-stream'); return res.end(behaviour.file); }
      j.polls++;
      if (j.polls < 2) return json(200, { state: 'running', phase: 'download', progress: 30 });
      return json(200, behaviour.result);
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { srv, seen, port: srv.address().port, close: () => new Promise(r => srv.close(r)) };
}

async function waitFor(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 15)); }
  throw new Error('timed out waiting');
}

async function run(behaviour, fn) {
  const stub = await stubYtServer(behaviour);
  const h = await makeYtHarness({
    env: { YT_SERVER_PORT: String(stub.port), YT_ENGINE_SECRET: ENGINE_SECRET },
    settings: { engine: 'vps', codesRequired: false },
    vpsOpts: { pollMs: 10, tickMs: 50, busyBackoffMs: 100_000 },
  });
  h.yt.vps.start();
  try { await fn(h, stub); } finally { await h.close(); await stub.close(); }
}

test('a job runs on yt-server and its file lands in the cache; the proxy goes only to loopback', () => {
  const file = mediaBytes('mp4', 5000);
  return run({ file, result: { state: 'ready', size: file.length, ext: 'mp4', title: 'Clip' } }, async (h, stub) => {
    writeProxy(h.db, SECRET, 'http://bob:hunter22@proxy.example:3128');
    let r = await h.call('GET', '/api/yt/status');
    assert.deepEqual([r.json.engine, r.json.available], ['vps', true]);
    r = await h.call('POST', '/api/yt/jobs', { body: { url: URL1 } });
    assert.equal(r.status, 202);
    const id = r.json.job.id;
    await waitFor(() => h.yt.jobs.get(id).state === 'ready');
    const post = stub.seen.find(s => s.method === 'POST');
    assert.deepEqual(post.body, {
      id, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', spec: { mode: 'video', height: 1080 },
      limits: { maxDurationS: 14400, maxFilesize: 4 * 1024 ** 3, maxRuntimeMs: 2_700_000 }, proxy: 'http://bob:hunter22@proxy.example:3128',
    });
    assert.ok(stub.seen.every(s => s.header === ENGINE_SECRET), 'every call carries X-OT-Engine');
    await waitFor(() => stub.seen.some(s => s.method === 'DELETE'));
    r = await h.call('GET', `/api/yt/file?id=${id}`);
    assert.equal(sha256(r.buf), sha256(file));
    assert.equal(h.yt.jobs.get(id).engine, 'vps');
  });
});

test('a failure on yt-server fails the job with its code, and the proxy is scrubbed from the message', () => run({
  result: { state: 'failed', error: { code: 'youtube_blocked', message: 'via http://bob:hunter22@proxy.example:3128 bob hunter22: Sign in' } },
}, async (h) => {
  writeProxy(h.db, SECRET, 'http://bob:hunter22@proxy.example:3128');
  const r = await h.call('POST', '/api/yt/jobs', { body: { url: URL1 } });
  const id = r.json.job.id;
  await waitFor(() => h.yt.jobs.get(id).state === 'failed');
  const row = h.yt.jobs.get(id);
  assert.equal(row.error_code, 'youtube_blocked');
  for (const leak of ['bob', 'hunter22', 'proxy.example']) assert.ok(!row.error_msg.includes(leak), row.error_msg);
}));

test('server_busy hands the job back to the queue without spending an attempt', () => run({ busy: true }, async (h, stub) => {
  const r = await h.call('POST', '/api/yt/jobs', { body: { url: URL1 } });
  await waitFor(() => stub.seen.some(s => s.method === 'POST'));
  await waitFor(() => h.yt.jobs.get(r.json.job.id).state === 'queued');
  assert.equal(h.yt.jobs.get(r.json.job.id).attempts, 0);
}));

test('an unhealthy yt-server makes the API report engine_down and refuse new jobs', () => run({ healthy: false }, async (h) => {
  let r = await h.call('GET', '/api/yt/status');
  assert.deepEqual([r.json.available, r.json.reason], [false, 'engine_down']);
  r = await h.call('POST', '/api/yt/jobs', { body: { url: URL1 } });
  assert.deepEqual([r.status, r.json.error.code], [503, 'engine_down']);
}));
