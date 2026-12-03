'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { makeClient } = require('../lib/vps-client');
const { makeUploader, sha256File } = require('../lib/uploader');
const { makeFakeVps, makeJob } = require('../fixtures/fake-vps');

const KEY = 'otw_' + 'K'.repeat(43);
const quiet = { info() {}, warn() {}, error() {} };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-hw-up-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const noSleep = async () => {};

async function setup({ size = 5000, chunkSize = 1024, key = KEY } = {}) {
  const vps = await makeFakeVps({ key: KEY, chunkSize });
  const job = makeJob('okokokokok1');
  vps.queue.push(job);
  await makeClient({ baseUrl: vps.url, key: KEY }).post('claim', {});
  const client = makeClient({ baseUrl: vps.url, key });
  const file = path.join(root, `${job.id}.mp4`);
  const data = crypto.randomBytes(size);
  fs.writeFileSync(file, data);
  const args = { id: job.id, lease: job.lease, file, size, sha256: await sha256File(file), ext: 'mp4', title: 't', durationS: 1 };
  return { vps, job, client, data, args, uploader: makeUploader({ client, log: quiet, sleep: noSleep, backoffMs: [1, 1, 1] }) };
}

test('chunks reassemble on the server; progress reaches 100', async () => {
  const s = await setup();
  try {
    const seen = [];
    const r = await s.uploader.upload({ ...s.args, onProgress: n => seen.push(n) });
    assert.deepEqual(r, { ok: true });
    const j = s.vps.jobs.get(s.job.id);
    assert.ok(j.done);
    assert.ok(j.upload.data.equals(s.data));
    assert.equal(j.upload.chunks, 5);
    assert.equal(seen[seen.length - 1], 100);
    const puts = s.vps.calls.filter(c => c.route === 'chunk');
    assert.deepEqual(puts.map(c => c.query.i), ['0', '1', '2', '3', '4']);
    assert.ok(puts.every(c => !('key' in c.query)), 'the key is never in a query string');
  } finally { await s.vps.close(); }
});

test('resume: only the chunks the server lacks are sent', async () => {
  const s = await setup();
  try {
    s.vps.chunkHook = i => (i === 3 ? { status: 'drop' } : null);
    await assert.rejects(s.uploader.upload(s.args), e => e.network === true);
    s.vps.chunkHook = null;
    s.vps.calls.length = 0;
    const r = await s.uploader.upload(s.args);
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(s.vps.calls.filter(c => c.route === 'chunk').map(c => c.query.i), ['3', '4']);
    assert.ok(s.vps.jobs.get(s.job.id).upload.data.equals(s.data));
  } finally { await s.vps.close(); }
});

test('retries: 503, a dropped connection and a damaged chunk are retried', async () => {
  const s = await setup();
  try {
    s.vps.chunkHook = (i, n) => {
      if (i === 1 && n === 1) return { status: 503, body: { status: 'error', error: { code: 'x' } } };
      if (i === 2 && n === 1) return { status: 'drop' };
      if (i === 4 && n === 1) return { status: 400, body: { status: 'error', error: { code: 'hash_mismatch' } } };
      return null;
    };
    assert.deepEqual(await s.uploader.upload(s.args), { ok: true });
    assert.equal(s.vps.chunkAttempts.get(1), 2);
    assert.equal(s.vps.chunkAttempts.get(2), 2);
    assert.equal(s.vps.chunkAttempts.get(4), 2);
  } finally { await s.vps.close(); }
});

test('lease lost stops the upload; a refused chunk is reported', async () => {
  const s = await setup();
  try {
    s.vps.chunkHook = i => (i === 2 ? (s.vps.jobs.get(s.job.id).lost = true, null) : null);
    assert.deepEqual(await s.uploader.upload(s.args), { ok: false, lost: true });
    assert.equal(s.vps.calls.filter(c => c.route === 'chunk').length, 4, 'chunk 2 lands, chunk 3 meets the lost lease');
  } finally { await s.vps.close(); }
  const t = await setup();
  try {
    t.vps.chunkHook = () => ({ status: 400, body: { status: 'error', error: { code: 'bad_index' } } });
    const r = await t.uploader.upload(t.args);
    assert.equal(r.report, 'ytdlp_error');
  } finally { await t.vps.close(); }
});

test('a wrong key throws bad_key without the key in the message', async () => {
  const s = await setup({ key: 'otw_' + 'W'.repeat(43) });
  try {
    await assert.rejects(s.uploader.upload(s.args), e => e.code === 'bad_key' && !e.message.includes('W'.repeat(43)));
  } finally { await s.vps.close(); }
});

test('an unreachable VPS throws a network error after the retries', async () => {
  const client = makeClient({ baseUrl: 'http://127.0.0.1:9/api/yt/', key: KEY, timeoutMs: 2000 });
  const up = makeUploader({ client, log: quiet, sleep: noSleep, backoffMs: [1, 1] });
  const file = path.join(root, 'x.mp4');
  fs.writeFileSync(file, 'abc');
  await assert.rejects(up.upload({ id: 'a'.repeat(32), lease: 'b'.repeat(32), file, size: 3, sha256: 'c'.repeat(64), ext: 'mp4' }),
    e => e.network === true && !e.message.includes(KEY));
});

test('restart_upload: the VPS lost the partial upload, so the upload starts again with init and completes', async () => {
  const s = await setup();
  try {
    s.vps.loseUploadAtChunk = 2;
    const r = await s.uploader.upload(s.args);
    assert.deepEqual(r, { ok: true });
    const j = s.vps.jobs.get(s.job.id);
    assert.ok(j.done);
    assert.ok(j.upload.data.equals(s.data), 'every chunk was sent again after the restart');
    assert.equal(s.vps.calls.filter(c => c.route === 'upload/init').length, 2, 'init called again');
  } finally { await s.vps.close(); }
});

test('complete 202 pending is asked again until the outcome arrives', async () => {
  const s = await setup();
  try {
    s.vps.completePending = 3;
    const up = makeUploader({ client: s.client, log: quiet, sleep: noSleep, backoffMs: [1, 1, 1], completePollMs: 1 });
    assert.deepEqual(await up.upload(s.args), { ok: true });
    assert.equal(s.vps.calls.filter(c => c.route === 'complete').length, 4);
  } finally { await s.vps.close(); }
});

test('the chunk time limit grows with the chunk: 120 s minimum, room for a slow line', () => {
  const { chunkTimeoutMs, MIN_UPLOAD_BYTES_PER_S } = require('../lib/uploader');
  assert.equal(chunkTimeoutMs(1024), 120_000);
  assert.equal(chunkTimeoutMs(32 * 1024 * 1024), Math.ceil(32 * 1024 * 1024 / MIN_UPLOAD_BYTES_PER_S) * 1000);
  assert.ok(chunkTimeoutMs(64 * 1024 * 1024) >= 1000 * 1000, 'a 64 MiB chunk gets over 16 minutes');
});

test('an oversized answer from the VPS is cut off, not read into memory', async () => {
  const http = require('http');
  const { MAX_ANSWER_BYTES } = require('../lib/vps-client');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const chunk = Buffer.alloc(64 * 1024, 0x20);
    let sent = 0;
    const pump = () => { while (sent <= MAX_ANSWER_BYTES * 2) { sent += chunk.length; if (!res.write(chunk)) return res.once('drain', pump); } res.end(); };
    pump();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const client = makeClient({ baseUrl: `http://127.0.0.1:${server.address().port}/api/yt/`, key: KEY });
    await assert.rejects(client.get('ping'), e => e.network === true && /larger than any real one/.test(e.message));
  } finally {
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
  }
});
