'use strict';

// Sends a finished file to the VPS: upload/init → PUT chunk for every index the VPS does not
// have yet → complete (backend routes/yt-worker.js). init is idempotent: the same size, sha256
// and ext resume the upload and answer the indexes already received, so a worker restarted in
// the middle sends only what is missing.
//
// Every chunk carries its own sha256 (X-Chunk-Sha256) and is retried with backoff on a network
// error, a 5xx, a 429, a 409 busy or a damaged chunk (hash_mismatch). When the retries run out
// the error is thrown with .network = true; the caller keeps the finished file and tries again
// later, so a VPS outage costs time, not the job.
//
// A chunk's time limit grows with its size: at least 120 s, and enough for the chunk at
// MIN_UPLOAD_BYTES_PER_S, so a slow home line is not cut off in the middle of every chunk.
//
// 409 restart_upload (a chunk or complete): the VPS restarted and lost the partial upload. The
// whole plan starts again with upload/init (at most MAX_RESTARTS times per upload).
//
// complete may answer 202 { pending }: the VPS is still verifying a large file. It is asked
// again every COMPLETE_POLL_MS until it answers the outcome (up to COMPLETE_MAX_MS).
//
//   makeUploader({ client, log, sleep, backoffMs, completePollMs })
//     .upload({ id, lease, file, size, sha256, ext, title, durationS, signal, onProgress }) →
//         { ok: true }                         the job is ready on the VPS
//       | { ok: false, lost: true }            lease lost (job requeued, cancelled or ended)
//       | { ok: false, ended: true, code }     the VPS ended the job itself (too_large, disk_full,
//                                              incomplete, size_mismatch, hash_mismatch, bad_type)
//       | { ok: false, report: code, message } a refusal the worker must report with `fail`
//   sha256File(file) → hex digest, streamed
//   chunkTimeoutMs(bytes) → the time limit of one chunk request

const fs = require('fs');
const crypto = require('crypto');
const { errorCode } = require('./vps-client');

const DEFAULT_BACKOFF = [1000, 2000, 4000, 8000, 16000, 30000];
const MIN_UPLOAD_BYTES_PER_S = 64 * 1024;     // about 0.5 Mbit/s
const MAX_RESTARTS = 3;
const COMPLETE_POLL_MS = 5000;
const COMPLETE_MAX_MS = 60 * 60_000;

const defaultSleep = (ms, signal) => new Promise(resolve => {
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

const chunkTimeoutMs = bytes => Math.max(120_000, Math.ceil(bytes / MIN_UPLOAD_BYTES_PER_S) * 1000);

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex')));
  });
}

function readChunk(fd, offset, length) {
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const n = fs.readSync(fd, buf, got, length - got, offset + got);
    if (n === 0) throw new Error('the file is shorter than announced');
    got += n;
  }
  return buf;
}

const retryable = r => r.status >= 500 || r.status === 429 || (r.status === 409 && errorCode(r.body) === 'busy');
const isRestart = r => r.status === 409 && errorCode(r.body) === 'restart_upload';

function makeUploader({ client, log, sleep = defaultSleep, backoffMs = DEFAULT_BACKOFF, completePollMs = COMPLETE_POLL_MS, completeMaxMs = COMPLETE_MAX_MS }) {
  // Calls `send` until it answers something final; network errors and retryable statuses wait
  // and try again. Throws (network) when every attempt failed.
  async function withRetry(what, send, signal, again = () => false) {
    let last = null;
    for (let attempt = 0; attempt <= backoffMs.length; attempt++) {
      if (signal?.aborted) { const e = new Error(`${what}: stopped`); e.aborted = true; throw e; }
      try {
        const r = await send();
        if (!retryable(r) && !again(r)) return r;
        last = new Error(`${what}: HTTP ${r.status}${errorCode(r.body) ? ` ${errorCode(r.body)}` : ''}`);
      } catch (e) {
        if (!e.network) throw e;
        last = e;
      }
      if (attempt < backoffMs.length) {
        const wait = Math.round(backoffMs[attempt] * (0.75 + Math.random() * 0.5));
        log.warn(`${last.message} - retrying in ${Math.round(wait / 1000)} s`);
        await sleep(wait, signal);
      }
    }
    last.network = true;
    throw last;
  }

  // One pass: init, the missing chunks, complete. → a final result, or { restart: true }.
  async function attempt({ id, lease, file, size, sha256, ext, title, durationS, signal, onProgress }) {
    const tag = id.slice(0, 8);
    const init = await withRetry('upload/init', () => client.post('upload/init', { id, lease, size, sha256, ext, title, durationS }, { signal }), signal);
    if (init.status === 409) return { ok: false, lost: true };
    if (init.status === 413 || init.status === 507) return { ok: false, ended: true, code: errorCode(init.body) || String(init.status) };
    if (init.status !== 200 || !init.body) return { ok: false, report: 'ytdlp_error', message: `The server refused the upload (${errorCode(init.body) || init.status}).` };
    const { chunkSize, chunks } = init.body;
    const have = new Set(Array.isArray(init.body.received) ? init.body.received : []);
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunks !== Math.ceil(size / chunkSize)) {
      return { ok: false, report: 'ytdlp_error', message: 'The server answered an upload plan that does not fit the file.' };
    }
    if (have.size) log.info(`job ${tag}: resuming the upload, ${have.size}/${chunks} chunks already on the server`);
    onProgress(Math.floor((have.size / chunks) * 100));

    const fd = fs.openSync(file, 'r');
    try {
      for (let i = 0; i < chunks; i++) {
        if (have.has(i)) continue;
        const offset = i * chunkSize;
        const length = Math.min(chunkSize, size - offset);
        const r = await withRetry(`chunk ${i}`, () => {
          const buf = readChunk(fd, offset, length);
          const digest = crypto.createHash('sha256').update(buf).digest('hex');
          return client.put('chunk', { id, lease, i }, buf, { 'X-Chunk-Sha256': digest }, { signal, timeout: chunkTimeoutMs(length) });
        }, signal, x => x.status === 400 && errorCode(x.body) === 'hash_mismatch');
        if (isRestart(r)) return { restart: true };
        if (r.status === 409) return { ok: false, lost: true };
        if (r.status !== 200) return { ok: false, report: 'ytdlp_error', message: `The server refused a chunk (${errorCode(r.body) || r.status}).` };
        have.add(i);
        onProgress(Math.floor((have.size / chunks) * 100));
      }
    } finally {
      fs.closeSync(fd);
    }

    const deadline = Date.now() + completeMaxMs;
    for (;;) {
      const done = await withRetry('complete', () => client.post('complete', { id, lease }, { signal, timeout: 120_000 }), signal);
      if (done.status === 202 && done.body?.pending) {
        if (Date.now() >= deadline) return { ok: false, report: 'ytdlp_error', message: 'The server did not finish checking the upload in time.' };
        await sleep(completePollMs, signal);
        if (signal?.aborted) { const e = new Error('complete: stopped'); e.aborted = true; throw e; }
        continue;
      }
      if (done.status === 200) return { ok: true };
      if (isRestart(done)) return { restart: true };
      if (done.status === 409) return { ok: false, lost: true };
      if (done.status === 422) return { ok: false, ended: true, code: errorCode(done.body) || 'incomplete' };
      return { ok: false, report: 'ytdlp_error', message: `The server refused to finish the upload (${errorCode(done.body) || done.status}).` };
    }
  }

  async function upload({ onProgress = () => {}, ...job }) {
    for (let n = 0; ; n++) {
      const r = await attempt({ ...job, onProgress });
      if (!r.restart) return r;
      if (n >= MAX_RESTARTS) return { ok: false, report: 'ytdlp_error', message: 'The server kept losing the upload; giving up.' };
      log.warn(`job ${job.id.slice(0, 8)}: the server lost the partial upload (it restarted); starting the upload again`);
    }
  }

  return { upload };
}

module.exports = { makeUploader, sha256File, defaultSleep, chunkTimeoutMs, MIN_UPLOAD_BYTES_PER_S };
