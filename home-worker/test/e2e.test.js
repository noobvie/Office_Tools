'use strict';

// End to end: the real API server (backend/office-tools-server.js, YouTube routes from
// routes/yt-mount.js) and the real worker (worker.js) as separate processes on 127.0.0.1, with
// home-worker/fixtures/fake-ytdlp-big.js as yt-dlp. A small proxy sits between the worker and the server so
// the test can see every chunk and kill the worker in the middle of an upload.
//
// Covered: a queued job is claimed, uploaded in several 1 MiB chunks and becomes ready; the
// requester downloads identical bytes and the code lost one download; the same request again is
// a cache hit (no second yt-dlp run); a failing video is refunded; a queued job cancelled is
// refunded; a worker killed mid-upload resumes with only the missing chunks after a restart.
// Every process started here is killed (whole tree) in after(), and checked to be gone.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..', '..');
const BACKEND = path.join(REPO, 'backend');
const { DatabaseSync } = require('node:sqlite');
const schema = require(path.join(BACKEND, 'db', 'schema'));
const { writeEngineSettings, DEFAULTS } = require(path.join(BACKEND, 'lib', 'yt-settings'));
const { rotateWorkerKey } = require(path.join(BACKEND, 'lib', 'yt-worker-auth'));
const { makeYtCodes } = require(path.join(BACKEND, 'lib', 'yt-codes'));
const { mediaFor } = require('../fixtures/fake-media');

const FAKE = path.join(__dirname, '..', 'fixtures', 'fake-ytdlp-big.js');
const WORKER = path.join(__dirname, '..', 'worker.js');
const SECRET = crypto.randomBytes(32).toString('hex');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-hw-e2e-'));
const ytLog = path.join(dir, 'fake-ytdlp.log');
const started = [];     // every child pid this file started
let backend = null, worker = null, proxy = null, apiPort = 0, proxyPort = 0, key = '', code = '';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function request(port, method, p, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const h = { ...headers };
    if (data) { h['content-type'] = 'application/json'; h['content-length'] = data.length; }
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: h, agent: false }, res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(parts);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { /* binary */ }
        resolve({ status: res.statusCode, headers: res.headers, buf, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const api = (method, p, opts) => request(apiPort, method, `/api/yt/${p}`, opts);

async function waitFor(cond, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await sleep(100); }
  throw new Error(`timed out waiting for ${what}`);
}

async function submit(videoId, extra = {}) {
  return api('POST', 'jobs', { body: { url: `https://youtu.be/${videoId}`, code, downloadMode: 'auto', videoQuality: '720', audioFormat: 'mp3', audioBitrate: '128', ...extra } });
}

async function settle(id, ms = 60_000) {
  let job = null;
  await waitFor(async () => {
    const r = await api('GET', `job?id=${id}`);
    job = r.json?.job;
    return job && ['ready', 'failed', 'cancelled', 'expired'].includes(job.state);
  }, ms, `job ${id.slice(0, 8)} to settle`);
  return job;
}

async function remaining() {
  const r = await api('POST', 'code', { body: { code } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.remaining;
}

function ytCalls(videoId) {
  if (!fs.existsSync(ytLog)) return 0;
  return fs.readFileSync(ytLog, 'utf8').split('\n').filter(l => l.includes(`v=${videoId}`)).length;
}

// The proxy between worker and server. chunkGate(i) → 'forward' | 'kill'; chunks[] records
// { i, status } for every chunk the server answered.
const chunks = [];
let chunkGate = () => 'forward';
function startProxy() {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      const isChunk = u.pathname === '/api/yt/worker/chunk';
      const i = Number(u.searchParams.get('i'));
      if (isChunk && chunkGate(i) === 'kill') {
        killTree(worker);
        req.socket.destroy();
        return;
      }
      const up = http.request({ host: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers: req.headers, agent: false }, ures => {
        if (isChunk) chunks.push({ i, status: ures.statusCode, id: u.searchParams.get('id') });
        res.writeHead(ures.statusCode, ures.headers);
        ures.pipe(res);
      });
      up.on('error', () => { try { res.destroy(); } catch { /* gone */ } });
      req.pipe(up);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function startWorker() {
  const child = spawn(process.execPath, [WORKER, '--config', path.join(dir, 'worker.json')], {
    env: { ...process.env, FAKE_YTDLP_LOG: ytLog }, stdio: 'ignore', windowsHide: true,
  });
  started.push(child.pid);
  return child;
}

before(async () => {
  const dbFile = path.join(dir, 'tools.db');
  const db = new DatabaseSync(dbFile);
  schema.init(db);
  writeEngineSettings(db, { ...DEFAULTS, chunkMiB: 1 });
  key = rotateWorkerKey(db);
  code = makeYtCodes({ db, secret: SECRET }).create({ downloads: 10 }).code;
  db.close();

  apiPort = await freePort();
  const env = { ...process.env, HOST: '127.0.0.1', PORT: String(apiPort), TOOLS_DB: dbFile, UPLOADS_DIR: path.join(dir, 'uploads'),
    YT_SECRET: SECRET, YT_DATA_DIR: path.join(dir, 'yt-cache'), YT_ACCEL_PREFIX: '', YT_ENGINE_SECRET: '' };
  fs.mkdirSync(path.join(dir, 'yt-cache'));
  backend = spawn(process.execPath, [path.join(BACKEND, 'office-tools-server.js')], { env, cwd: dir, stdio: 'ignore', windowsHide: true });
  started.push(backend.pid);
  await waitFor(async () => {
    if (backend.exitCode !== null) throw new Error(`the server exited (${backend.exitCode})`);
    try { return (await api('GET', 'status')).status === 200; } catch { return false; }
  }, 20_000, 'the API server');

  proxy = await startProxy();
  proxyPort = proxy.address().port;
  fs.writeFileSync(path.join(dir, 'worker.json'), JSON.stringify({
    vpsUrl: `http://127.0.0.1:${proxyPort}/api/yt/`, workerKey: key, ytdlp: [process.execPath, FAKE],
    workDir: path.join(dir, 'worker', 'jobs'), logDir: path.join(dir, 'worker', 'logs'), heartbeatMs: 2000,
  }));
  worker = startWorker();
  await waitFor(async () => (await api('GET', 'status')).json?.available === true, 20_000, 'the worker to come online');
});

after(async () => {
  killTree(worker);
  killTree(backend);
  if (proxy) { proxy.closeAllConnections?.(); proxy.close(); }
  await waitFor(() => started.every(pid => !alive(pid)), 10_000, 'started processes to exit');
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('home worker end to end', () => {
  let firstFile = null;

  it('queued → claimed → multi-chunk upload → ready; the requester gets identical bytes', async () => {
    const before = await remaining();
    const r = await submit('e2efiveMiB1');
    assert.equal(r.status, 202, JSON.stringify(r.json));
    assert.equal(r.json.status, 'queued');
    const job = await settle(r.json.job.id);
    assert.equal(job.state, 'ready', JSON.stringify(job));
    assert.equal(await remaining(), before - 1);
    const got = chunks.filter(c => c.id === job.id);
    assert.ok(got.length >= 5 && got.every(c => c.status === 200), `chunks: ${JSON.stringify(got)}`);
    const f = await api('GET', job.fileUrl);
    assert.equal(f.status, 200);
    assert.equal(sha(f.buf), sha(mediaFor('e2efiveMiB1')));
    assert.equal(f.buf.length, job.size);
    firstFile = f.buf;
  });

  it('the same request again is a cache hit: ready at once, no yt-dlp run, one download charged', async () => {
    const runs = ytCalls('e2efiveMiB1');
    const before = await remaining();
    const r = await submit('e2efiveMiB1');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.status, 'ready');
    assert.equal(r.json.remaining, before - 1);
    const f = await api('GET', r.json.job.fileUrl);
    assert.ok(f.buf.equals(firstFile));
    await sleep(500);
    assert.equal(ytCalls('e2efiveMiB1'), runs);
  });

  it('a failing video ends failed with the worker code and is refunded', async () => {
    const before = await remaining();
    const r = await submit('unavailabl1');
    assert.equal(r.status, 202);
    const job = await settle(r.json.job.id);
    assert.equal(job.state, 'failed');
    assert.equal(job.error.code, 'video_unavailable');
    assert.equal(job.refunded, true);
    assert.equal(await remaining(), before);
  });

  it('a worker killed mid-upload resumes after a restart; a queued job cancelled is refunded', async () => {
    let passed = 0;
    chunkGate = i => {
      if (passed < 2) { passed += 1; return 'forward'; }
      return 'kill';
    };
    const r = await submit('e2eresume01');
    assert.equal(r.status, 202);
    const id = r.json.job.id;
    await waitFor(() => worker.exitCode !== null || worker.signalCode !== null, 30_000, 'the worker to be killed mid-upload');
    chunkGate = () => 'forward';
    const before = chunks.filter(c => c.id === id && c.status === 200).map(c => c.i);
    assert.deepEqual(before, [0, 1]);
    const runs = ytCalls('e2eresume01');
    assert.equal((await api('GET', `job?id=${id}`)).json.job.state, 'uploading');

    // While no worker runs, a queued job can be cancelled and its download comes back.
    const left = await remaining();
    const q = await submit('okokokokok1');
    assert.equal(q.status, 202, JSON.stringify(q.json));
    assert.equal(await remaining(), left - 1);
    const c = await api('POST', 'job/cancel', { body: { id: q.json.job.id } });
    assert.equal(c.status, 200, JSON.stringify(c.json));
    assert.equal(c.json.job.state, 'cancelled');
    assert.equal(c.json.refunded, true);
    assert.equal(await remaining(), left);

    worker = startWorker();
    const job = await settle(id);
    assert.equal(job.state, 'ready', JSON.stringify(job));
    const after = chunks.filter(x => x.id === id && x.status === 200).map(x => x.i).slice(before.length);
    assert.deepEqual(after, [2, 3, 4, 5], 'only the missing chunks were sent');
    assert.equal(ytCalls('e2eresume01'), runs, 'the file was not downloaded again');
    const f = await api('GET', job.fileUrl);
    assert.equal(sha(f.buf), sha(mediaFor('e2eresume01')));
  });

  it('the worker log never holds the key or a video URL', () => {
    const logs = path.join(dir, 'worker', 'logs');
    const text = fs.readdirSync(logs).map(n => fs.readFileSync(path.join(logs, n), 'utf8')).join('\n');
    assert.match(text, /uploaded, ready on the server/);
    assert.ok(!text.includes(key));
    assert.ok(!/youtube\.com|youtu\.be/.test(text));
  });
});
