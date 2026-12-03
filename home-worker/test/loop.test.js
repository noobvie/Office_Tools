'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { makeClient } = require('../lib/vps-client');
const { makeRunner } = require('../lib/runner');
const { makeUploader } = require('../lib/uploader');
const { makeWorkerLoop } = require('../lib/loop');
const { makeFakeVps, makeJob } = require('../fixtures/fake-vps');
const { mediaFor, MiB } = require('../fixtures/fake-media');

const KEY = 'otw_' + 'L'.repeat(43);
const FAKE = path.join(__dirname, '..', 'fixtures', 'fake-ytdlp-big.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-hw-loop-'));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const lines = [];
const log = { info: m => lines.push(m), warn: m => lines.push(m), error: m => lines.push(m) };
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

async function waitFor(cond, ms = 20_000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await new Promise(r => setTimeout(r, 25)); }
  throw new Error(`timed out waiting for ${what}`);
}

let n = 0;
function makeWorker(vps, { workDir = path.join(root, `w${++n}`, 'jobs'), timing = {} } = {}) {
  const config = { vpsUrl: vps.url, workerKey: KEY, ytdlp: { cmd: process.execPath, args: [FAKE] }, ffmpeg: null, deno: null, workDir, heartbeatMs: 1000 };
  const client = makeClient({ baseUrl: vps.url, key: KEY });
  const loop = makeWorkerLoop({
    config, client, log, version: 'test',
    runner: makeRunner({ tools: config, log }),
    uploader: makeUploader({ client, log, backoffMs: [5, 5] }),
    timing: { netMin: 20, netMax: 50, off: 30, idle: 30, badKey: 30, upgrade: 30, ...timing },
  });
  const done = loop.start();
  return { loop, done, workDir, stop: async () => { loop.stop(); await done; } };
}

test('claim → run → upload → ready, versions reported, folders cleaned', async () => {
  const vps = await makeFakeVps({ key: KEY, chunkSize: MiB });
  const w = makeWorker(vps);
  try {
    const job = makeJob('e2efiveMiB1');
    vps.queue.push(job);
    await waitFor(() => vps.jobs.get(job.id)?.done, 20_000, 'upload');
    assert.equal(sha(vps.jobs.get(job.id).upload.data), sha(mediaFor('e2efiveMiB1')));
    assert.equal(vps.lastClaim.version, 'test');
    assert.equal(vps.lastClaim.ytdlp, '2099.01.01-fake');
    await waitFor(() => fs.readdirSync(w.workDir).length === 0, 5000, 'job folder removed');
  } finally { await w.stop(); await vps.close(); }
});

test('a failed job is reported with its code; the loop keeps going', async () => {
  const vps = await makeFakeVps({ key: KEY, chunkSize: MiB });
  const w = makeWorker(vps);
  try {
    const bad = makeJob('unavailabl1');
    const good = makeJob('okokokokok1', { mode: 'audio', format: 'm4a' });
    vps.queue.push(bad, good);
    await waitFor(() => vps.jobs.get(good.id)?.done, 20_000, 'second job');
    assert.equal(vps.jobs.get(bad.id).failed.code, 'video_unavailable');
    assert.equal(vps.jobs.get(good.id).upload.ext, 'm4a');
  } finally { await w.stop(); await vps.close(); }
});

test('cancel in a heartbeat answer kills the job without a failure report', async () => {
  const vps = await makeFakeVps({ key: KEY, chunkSize: MiB });
  const w = makeWorker(vps);
  try {
    const slow = makeJob('slowslowsl1');
    vps.queue.push(slow);
    await waitFor(() => vps.jobs.get(slow.id)?.beats.length >= 1, 10_000, 'a heartbeat');
    vps.jobs.get(slow.id).cancel = true;
    await waitFor(() => lines.some(l => /cancelled on the server/.test(l)), 10_000, 'cancel');
    const next = makeJob('okokokokok1');
    vps.queue.push(next);
    await waitFor(() => vps.jobs.get(next.id)?.done, 20_000, 'next job');
    assert.equal(vps.jobs.get(slow.id).failed, null);
    assert.ok(vps.jobs.get(slow.id).beats.some(b => b.phase === 'download'));
  } finally { await w.stop(); await vps.close(); }
});

test('an upload the VPS cannot take is resumed after a restart, sending only missing chunks', async () => {
  const vps = await makeFakeVps({ key: KEY, chunkSize: MiB });
  vps.chunkHook = i => (i >= 2 ? { status: 'drop' } : null);
  const workDir = path.join(root, 'restart', 'jobs');
  const job = makeJob('e2eresume01');
  let w2 = null;
  try {
    const w1 = makeWorker(vps, { workDir });
    try {
      vps.queue.push(job);
      await waitFor(() => vps.jobs.get(job.id)?.upload?.received.size === 2 && lines.some(l => /resumes when the server/.test(l)), 20_000, 'a stalled upload');
    } finally { await w1.stop(); }
    assert.ok(fs.existsSync(path.join(workDir, 'pending.json')), 'the finished file is remembered');
    vps.chunkHook = null;
    vps.calls.length = 0;
    w2 = makeWorker(vps, { workDir });
    await waitFor(() => vps.jobs.get(job.id)?.done, 20_000, 'the resumed upload');
    const sent = vps.calls.filter(c => c.route === 'chunk').map(c => Number(c.query.i));
    assert.deepEqual(sent, [2, 3, 4, 5]);
    assert.equal(vps.calls.filter(c => c.route === 'claim' && vps.calls.indexOf(c) < vps.calls.findIndex(x => x.route === 'complete')).length, 0, 'no claim before the resumed upload completed');
    assert.equal(sha(vps.jobs.get(job.id).upload.data), sha(mediaFor('e2eresume01')));
  } finally { if (w2) await w2.stop(); await vps.close(); }
});

test('a resume whose lease is gone deletes the file', async () => {
  const vps = await makeFakeVps({ key: KEY, chunkSize: MiB });
  vps.chunkHook = () => ({ status: 'drop' });
  const workDir = path.join(root, 'lost', 'jobs');
  const job = makeJob('e2eresume01');
  let w2 = null;
  try {
    const w1 = makeWorker(vps, { workDir });
    try {
      vps.queue.push(job);
      await waitFor(() => fs.existsSync(path.join(workDir, 'pending.json')), 20_000, 'pending');
    } finally { await w1.stop(); }
    vps.jobs.get(job.id).lost = true;
    vps.chunkHook = null;
    w2 = makeWorker(vps, { workDir });
    await waitFor(() => !fs.existsSync(path.join(workDir, 'pending.json')), 10_000, 'pending cleared');
    await waitFor(() => fs.readdirSync(workDir).length === 0, 5000, 'file removed');
  } finally { if (w2) await w2.stop(); await vps.close(); }
});

test('401 and 503 back off; a malformed job id is ignored', async () => {
  const vps = await makeFakeVps({ key: KEY });
  vps.claimStatus = 401;
  const w = makeWorker(vps);
  try {
    await waitFor(() => vps.calls.filter(c => c.route === 'claim').length >= 2, 5000, 'claims');
    assert.ok(lines.some(l => /refused the worker key/.test(l)));
    assert.ok(!lines.join('\n').includes(KEY));
    vps.claimStatus = 503;
    const before = vps.calls.length;
    await waitFor(() => vps.calls.length >= before + 2, 5000, 'claims after 503');
    vps.claimStatus = null;
    vps.queue.push({ ...makeJob('okokokokok1'), id: '..\\..\\evil' });
    await waitFor(() => lines.some(l => /malformed job/.test(l)), 5000, 'malformed');
    assert.ok(!fs.existsSync(path.join(w.workDir, '..', '..', 'evil')));
    assert.deepEqual(fs.readdirSync(w.workDir), []);
  } finally { await w.stop(); await vps.close(); }
});
