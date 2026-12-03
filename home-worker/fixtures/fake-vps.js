'use strict';

// A stand-in for the VPS worker API (backend routes/yt-worker.js), bound to 127.0.0.1 on an
// ephemeral port, for the uploader and loop tests. Behaviour knobs on the returned object:
//   queue            jobs handed out by claim (FIFO)
//   jobs             id → { job, beats, failed, done, cancel, lost, upload }
//   chunkHook(i, n)  optional; return { status, body } to answer chunk i's n-th attempt instead
//   claimStatus      optional fixed status for claim (e.g. 503, 401)
//   calls            every request: { method, route, query, body }
//   loseUploadAtChunk  optional index: when that chunk arrives the partial upload is dropped (a
//                    backend restart) and the chunk answers 409 restart_upload, once
//   completePending  optional count: complete answers 202 { pending } that many times first

const http = require('http');
const crypto = require('crypto');

const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

async function makeFakeVps({ key, chunkSize = 1024, claimWaitMs = 100 } = {}) {
  const vps = { queue: [], jobs: new Map(), calls: [], chunkAttempts: new Map(), chunkHook: null, claimStatus: null };

  const json = (res, status, body) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
    res.end(data);
  };
  const fail = (res, status, code) => json(res, status, { status: 'error', error: { code } });

  function leased(b) {
    const j = vps.jobs.get(b.id);
    if (!j || j.job.lease !== b.lease || j.lost) return null;
    return j;
  }

  async function handle(req, res, body) {
    const u = new URL(req.url, 'http://x');
    const route = u.pathname.replace(/^\/api\/yt\/worker\//, '');
    const q = Object.fromEntries(u.searchParams);
    let b = {};
    if (req.method === 'POST') { try { b = JSON.parse(body.toString('utf8') || '{}'); } catch { b = {}; } }
    vps.calls.push({ method: req.method, route, query: q, body: req.method === 'POST' ? b : { length: body.length } });
    if (req.headers.authorization !== `Bearer ${key}`) return fail(res, 401, 'bad_key');
    if (req.method === 'POST' && b.protocol !== 1) return fail(res, 426, 'upgrade_required');

    if (route === 'ping') return json(res, 200, { ok: true, engine: 'home' });
    if (route === 'claim') {
      if (vps.claimStatus) return fail(res, vps.claimStatus, 'x');
      vps.lastClaim = b;
      const deadline = Date.now() + claimWaitMs;
      while (!vps.queue.length && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
      const job = vps.queue.shift();
      if (!job) { res.writeHead(204); return res.end(); }
      vps.jobs.set(job.id, vps.jobs.get(job.id) || { job, beats: [], failed: null, done: false, cancel: false, lost: false, upload: null });
      return json(res, 200, { job });
    }
    if (route === 'heartbeat') {
      const j = vps.jobs.get(b.id);
      if (!j || j.job.lease !== b.lease || j.lost) return fail(res, 409, 'lease_lost');
      j.beats.push({ phase: b.phase, progress: b.progress });
      return json(res, 200, { ok: true, cancel: j.cancel });
    }
    if (route === 'fail') {
      const j = leased(b);
      if (!j) return fail(res, 409, 'lease_lost');
      j.failed = { code: b.code, message: b.message };
      return json(res, 200, { ok: true });
    }
    if (route === 'upload/init') {
      const j = leased(b);
      if (!j) return fail(res, 409, 'lease_lost');
      if (j.upload && j.upload.size === b.size && j.upload.sha256 === b.sha256) {
        return json(res, 200, { chunkSize, chunks: j.upload.chunks, received: [...j.upload.received].sort((x, y) => x - y) });
      }
      j.upload = { size: b.size, sha256: b.sha256, ext: b.ext, title: b.title, chunks: Math.ceil(b.size / chunkSize), received: new Set(), data: Buffer.alloc(b.size) };
      return json(res, 200, { chunkSize, chunks: j.upload.chunks, received: [] });
    }
    if (route === 'chunk') {
      const j = leased(q);
      if (!j || !j.upload) return fail(res, 409, 'lease_lost');
      const i = Number(q.i);
      const n = (vps.chunkAttempts.get(i) || 0) + 1;
      vps.chunkAttempts.set(i, n);
      if (vps.loseUploadAtChunk === i) {
        vps.loseUploadAtChunk = null;
        j.upload = null;
        return fail(res, 409, 'restart_upload');
      }
      const over = vps.chunkHook?.(i, n);
      if (over) return over.status === 'drop' ? res.destroy() : json(res, over.status, over.body);
      const want = i === j.upload.chunks - 1 ? j.upload.size - i * chunkSize : chunkSize;
      if (body.length !== want) return fail(res, 400, 'bad_length');
      if (sha256(body) !== req.headers['x-chunk-sha256']) return fail(res, 400, 'hash_mismatch');
      body.copy(j.upload.data, i * chunkSize);
      j.upload.received.add(i);
      return json(res, 200, { received: [...j.upload.received] });
    }
    if (route === 'complete') {
      const j = leased(b);
      if (!j || !j.upload) return fail(res, 409, 'lease_lost');
      if (vps.completePending > 0) { vps.completePending--; return json(res, 202, { ok: true, pending: true }); }
      if (j.upload.received.size !== j.upload.chunks) return fail(res, 422, 'incomplete');
      if (sha256(j.upload.data) !== j.upload.sha256) return fail(res, 422, 'hash_mismatch');
      j.done = true;
      return json(res, 200, { ok: true });
    }
    return fail(res, 404, 'not_found');
  }

  const server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', d => parts.push(d));
    req.on('end', () => { handle(req, res, Buffer.concat(parts)).catch(() => { try { res.destroy(); } catch { /* gone */ } }); });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  vps.url = `http://127.0.0.1:${server.address().port}/api/yt/`;
  vps.close = () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); });
  return vps;
}

/** A job as the VPS hands it out. */
function makeJob(videoId, spec = { mode: 'video', height: 720 }, extra = {}) {
  return {
    id: crypto.randomBytes(16).toString('hex'),
    lease: crypto.randomBytes(16).toString('hex'),
    url: `https://www.youtube.com/watch?v=${videoId}`,
    spec,
    limits: { maxDurationS: 3600, maxFilesize: 4 * 1024 ** 3, maxRuntimeMs: 60_000 },
    chunkSize: 1024,
    ...extra,
  };
}

module.exports = { makeFakeVps, makeJob };
