'use strict';

// The job store and state machine of the YouTube server downloads (table yt_jobs).
//
//   queued ──claim──▶ running ──upload/init──▶ uploading ──complete──▶ ready ──TTL──▶ expired
//     │                 │                         │
//     └─cancel─▶ cancelled                        └──── fail / verify error / timeouts ──▶ failed
//
// One state machine for both engines: the home worker claims over HTTPS (routes/yt-worker.js)
// and the in-process dispatcher for yt-server claims with engine 'vps' (lib/yt-engine-vps.js).
// A claimed job carries a random lease; every later call must present it, and a job that was
// requeued or ended answers lease_lost (heartbeat: cancel: true while the lease still matches an
// ended job), so a stale worker drops it.
//
// Charging (lib/yt-codes.js): one download is charged when the job is accepted, in the same
// BEGIN IMMEDIATE as the insert, and refunded exactly once when the job ends failed or is
// cancelled while queued (charged = 1 AND refunded = 0 guard). A ready job is never refunded.
// A cache hit is a job that is ready at once; it costs one download too.
//
// Timeouts (sweep(), every few seconds):
//   - queued → failed worker_timeout once queueTimeoutMin have passed since BOTH the job was
//     queued AND an engine was last seen working. "Working" = the home worker polled or called
//     (yt_worker.last_seen, engine home only) or any claimed job sent a heartbeat. So a job that
//     waits behind other jobs while the engine is busy or idle-polling never times out; one that
//     waits while nothing is there to take it does. Both times are in the database, so a
//     restart does not reset the clock.
//   - no heartbeat for heartbeatStaleMs → requeued once, then failed worker_timeout;
//   - running (or uploading) longer than maxRuntimeMin → failed timeout;
//   - ready past its link TTL → expired.
// A job being finished (finalize, or a vps stream ingest) is left alone by the heartbeat and
// runtime checks until twice maxRuntimeMin, a bound for a stream that never ends.
// Ended rows are deleted 7 days after they ended.
//
// Upload after a backend restart: staging/ is emptied at start, so a resumed upload/init finds
// no staging file and starts the upload over (received: []); a chunk or complete that arrives
// for an upload whose staging file is gone answers 409 restart_upload, which tells the worker
// to call upload/init again.
//
// complete answers within completeWaitMs: { ok } / 422 when finalize is done by then, else
// 202 { pending: true } while it carries on in the background. The worker calls complete again;
// the same lease then gets the stored outcome (kept 30 min), or pending again. A large file can
// need minutes to hash, longer than nginx's proxy timeout. While a job is finishing, upload/init,
// chunk and fail answer 409 busy, so no write can change the file being checked.

const crypto = require('crypto');
const { EventEmitter } = require('events');
const { refundJobInTx, immediate } = require('./yt-codes');
const { specExt, watchUrl } = require('./yt-options');
const { GiB, INVISIBLE_RE } = require('./yt-files');

const ACTIVE = ['queued', 'running', 'uploading'];
const ENDED = ['failed', 'cancelled', 'expired'];
const PHASES = ['info', 'download', 'convert', 'upload'];
const ROW_KEEP_MS = 7 * 86_400_000;
const MiB = 1024 * 1024;
const ID_RE = /^[0-9a-f]{32}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

const WORKER_CODES = ['video_refused', 'youtube_blocked', 'video_unavailable', 'too_large', 'timeout', 'tool_missing', 'ytdlp_error'];
const MESSAGES = {
  worker_timeout: 'The downloader did not finish this job in time.',
  timeout: 'The download took too long and was stopped.',
  incomplete: 'The file did not arrive complete.',
  size_mismatch: 'The file did not arrive complete.',
  hash_mismatch: 'The file was damaged on the way.',
  bad_type: 'The file is not the expected media type.',
  too_large: 'The file is larger than this server accepts.',
  disk_full: 'The server has no room for this file right now.',
  engine_down: 'The download server stopped responding.',
};

const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const cleanText = (s, n) => String(s ?? '').replace(INVISIBLE_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const sameSecret = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length
  && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const err = (status, code) => ({ ok: false, status, code });

function makeYtJobs({
  db, codes, files, getSettings, now = Date.now, scrub = s => s, heartbeatStaleMs = 90_000, maxAttempts = 2, workerOnlineMs = 90_000,
  completeWaitMs = 20_000,
}) {
  const events = new EventEmitter();
  events.setMaxListeners(0);
  const finishing = new Map();         // job id → promise of the finish outcome (complete or a vps ingest)
  const outcomes = new Map();          // job id → { lease, result, at }: what a repeated complete answers
  const OUTCOME_KEEP_MS = 30 * 60_000;

  const getQ = db.prepare('SELECT rowid AS rid, * FROM yt_jobs WHERE id = ?');
  const get = id => (typeof id === 'string' && ID_RE.test(id) ? getQ.get(id) || null : null);
  const parse = s => { try { return JSON.parse(s); } catch { return null; } };

  function position(row) {
    return db.prepare(`SELECT COUNT(*) AS n FROM yt_jobs WHERE state = 'queued'
      AND (created < ? OR (created = ? AND rowid < ?))`).get(row.created, row.created, row.rid).n + 1;
  }

  /** The requester's view of a job. */
  function view(row) {
    const j = { id: row.id, state: row.state };
    if (row.state === 'queued') j.position = position(row);
    if (row.state === 'running' || row.state === 'uploading') {
      if (row.phase) j.phase = row.phase;
      if (row.progress !== null) j.progress = row.progress;
    }
    if (row.state === 'ready') {
      j.filename = `${cleanText(row.title, 150).replace(/["\\/:*?<>|]/g, '') || 'download'}.${row.ext}`;
      j.size = row.size;
      j.fileUrl = `file?id=${row.id}`;
      j.expiresAt = row.expires;
    }
    if (row.state === 'failed' || row.state === 'cancelled' || row.state === 'expired') {
      if (row.error_code) j.error = { code: row.error_code, message: row.error_msg || '' };
      j.refunded = Boolean(row.refunded);
    }
    return j;
  }

  const counts = () => {
    const r = db.prepare(`SELECT SUM(state = 'queued') AS q, SUM(state IN ('running','uploading')) AS r FROM yt_jobs`).get();
    return { queued: Number(r.q || 0), running: Number(r.r || 0) };
  };

  function workerOnline() {
    const r = db.prepare('SELECT last_seen FROM yt_worker WHERE id = 1').get();
    return Boolean(r?.last_seen && r.last_seen >= now() - workerOnlineMs);
  }

  // ── Submit (one transaction: caps, charge, insert) ──

  function submit({ codeId = null, whoKey, videoId, spec, cacheKey, cached = null }) {
    const s = getSettings();
    const t = now();
    const id = crypto.randomBytes(16).toString('hex');
    const active = `state IN ('queued','running','uploading')`;
    const out = immediate(db, () => {
      if (!cached) {
        if (db.prepare(`SELECT COUNT(*) AS n FROM yt_jobs WHERE state = 'queued'`).get().n >= s.maxQueued) return err(503, 'queue_full');
        if (codeId !== null && db.prepare(`SELECT COUNT(*) AS n FROM yt_jobs WHERE code_id = ? AND ${active}`).get(codeId).n >= s.maxActivePerCode) return err(429, 'too_many_active');
        if (db.prepare(`SELECT COUNT(*) AS n FROM yt_jobs WHERE who_key = ? AND ${active}`).get(whoKey).n >= s.maxActivePerVisitor) return err(429, 'too_many_active');
      }
      if (codeId !== null) {
        const bad = codes.chargeInTx(codeId);
        if (bad) return err(403, bad);
      }
      const charged = codeId !== null ? 1 : 0;
      if (cached) {
        const expires = t + s.jobTtlHours * 3_600_000;
        db.prepare(`INSERT INTO yt_jobs (id, code_id, who_key, video_id, spec_json, cache_key, state, engine, title, ext, size,
          progress, charged, created, updated, expires) VALUES (?, ?, ?, ?, ?, ?, 'ready', 'cache', ?, ?, ?, 100, ?, ?, ?, ?)`)
          .run(id, codeId, whoKey, videoId, JSON.stringify(spec), cacheKey, cached.title, cached.ext, cached.size, charged, t, t, expires);
        files.touch(cacheKey, expires);
      } else {
        db.prepare(`INSERT INTO yt_jobs (id, code_id, who_key, video_id, spec_json, cache_key, state, charged, created, updated)
          VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`).run(id, codeId, whoKey, videoId, JSON.stringify(spec), cacheKey, charged, t, t);
      }
      return { ok: true };
    });
    if (!out.ok) return out;
    if (!cached) events.emit('queued');
    return { ok: true, row: get(id) };
  }

  // ── Worker side ──

  function claim(engine, { url = true } = {}) {
    const lease = crypto.randomBytes(16).toString('hex');
    const t = now();
    const row = immediate(db, () => {
      const next = db.prepare(`SELECT id FROM yt_jobs WHERE state = 'queued' ORDER BY created, rowid LIMIT 1`).get();
      if (!next) return null;
      db.prepare(`UPDATE yt_jobs SET state = 'running', engine = ?, lease = ?, attempts = attempts + 1, claimed_at = ?,
        heartbeat_at = ?, phase = 'info', progress = 0, updated = ? WHERE id = ? AND state = 'queued'`).run(engine, lease, t, t, t, next.id);
      return get(next.id);
    });
    if (!row) return null;
    const s = getSettings();
    const spec = parse(row.spec_json);
    return {
      id: row.id, lease, spec, row,
      url: url ? watchUrl(row.video_id) : undefined,
      limits: { maxDurationS: s.maxDurationMin * 60, maxFilesize: s.maxFileGB * GiB, maxRuntimeMs: s.maxRuntimeMin * 60_000 },
      chunkSize: s.chunkMiB * MiB,
    };
  }

  /** Resolves when a job may be waiting, or after `ms`; `signal` aborts the wait. */
  function waitForQueued(ms, signal) {
    return new Promise(resolve => {
      let timer = null;
      const done = () => { clearTimeout(timer); events.off('queued', done); signal?.removeEventListener?.('abort', done); resolve(); };
      timer = setTimeout(done, ms);
      events.on('queued', done);
      signal?.addEventListener?.('abort', done, { once: true });
    });
  }

  /** The row when `lease` holds it in an uploadable state; else an error answer. */
  function leased(id, lease, states = ['running', 'uploading']) {
    const row = get(id);
    if (!row || !sameSecret(row.lease, lease)) return { error: err(409, 'lease_lost') };
    if (!states.includes(row.state)) return { error: err(409, 'lease_lost'), row };
    return { row };
  }

  function heartbeat(id, lease, { phase, progress } = {}) {
    const l = leased(id, lease);
    if (l.error) return l.row ? { ok: true, cancel: true } : l.error;
    const ph = PHASES.includes(phase) ? phase : l.row.phase;
    const pr = Number.isFinite(progress) ? Math.max(0, Math.min(100, Math.round(progress))) : l.row.progress;
    db.prepare('UPDATE yt_jobs SET heartbeat_at = ?, phase = ?, progress = ?, updated = ? WHERE id = ?').run(now(), ph, pr, now(), id);
    return { ok: true, cancel: false };
  }

  function endJob(id, state, code, message, { lease = null } = {}) {
    let changed = false;
    immediate(db, () => {
      const cond = lease === null ? '' : ' AND lease = ?';
      const args = [state, code, message ? cleanText(scrub(message), 300) : (MESSAGES[code] || ''), now(), id];
      if (lease !== null) args.push(lease);
      const r = db.prepare(`UPDATE yt_jobs SET state = ?, error_code = ?, error_msg = ?, updated = ?, phase = NULL, upload_json = NULL
        WHERE id = ? AND state IN ('queued','running','uploading')${cond}`).run(...args);
      changed = r.changes === 1;
      if (changed) refundJobInTx(db, id);
    });
    if (changed) files.discardStaging(id);
    return changed;
  }

  function fail(id, lease, code, message) {
    const l = leased(id, lease);
    if (l.error) return l.error;
    if (finishing.has(id)) return err(409, 'busy');
    const c = WORKER_CODES.includes(code) ? code : 'ytdlp_error';
    endJob(id, 'failed', c, typeof message === 'string' ? message : '', { lease });
    return { ok: true };
  }

  function uploadInit(id, lease, meta = {}) {
    const l = leased(id, lease);
    if (l.error) return l.error;
    if (finishing.has(id)) return err(409, 'busy');
    const row = l.row;
    const s = getSettings();
    const size = meta.size;
    if (!Number.isSafeInteger(size) || size < 1) return err(400, 'bad_request');
    if (typeof meta.sha256 !== 'string' || !SHA_RE.test(meta.sha256)) return err(400, 'bad_request');
    if (meta.ext !== specExt(parse(row.spec_json) || {})) return err(400, 'bad_ext');
    if (size > s.maxFileGB * GiB) { endJob(id, 'failed', 'too_large', '', { lease }); return err(413, 'too_large'); }
    const prev = parse(row.upload_json);
    if (prev && prev.size === size && prev.sha256 === meta.sha256 && prev.ext === meta.ext) {
      if (files.hasStaging(id, size)) {
        db.prepare('UPDATE yt_jobs SET heartbeat_at = ?, updated = ? WHERE id = ?').run(now(), now(), id);
        return { ok: true, chunkSize: prev.chunkSize, chunks: prev.chunks, received: prev.received };
      }
      // The staging file is gone (the backend restarted and emptied staging/): start over.
      files.openStaging(id, size, true);
      const up = { ...prev, received: [] };
      db.prepare('UPDATE yt_jobs SET upload_json = ?, progress = 0, heartbeat_at = ?, updated = ? WHERE id = ?').run(JSON.stringify(up), now(), now(), id);
      return { ok: true, chunkSize: up.chunkSize, chunks: up.chunks, received: [] };
    }
    if (!files.hasSpace(size, { maxAgeMs: s.cacheMaxAgeDays * 86_400_000 })) { endJob(id, 'failed', 'disk_full', '', { lease }); return err(507, 'disk_full'); }
    const chunkSize = s.chunkMiB * MiB;
    const up = { size, sha256: meta.sha256, ext: meta.ext, chunkSize, chunks: Math.ceil(size / chunkSize), received: [], started: now() };
    files.openStaging(id, size, true);
    const durationS = Number.isFinite(meta.durationS) ? Math.round(meta.durationS) : null;
    db.prepare(`UPDATE yt_jobs SET state = 'uploading', phase = 'upload', upload_json = ?, title = ?, ext = ?, size = ?,
      heartbeat_at = ?, updated = ? WHERE id = ?`).run(JSON.stringify({ ...up, durationS }), cleanText(meta.title, 200), meta.ext, size, now(), now(), id);
    return { ok: true, chunkSize, chunks: up.chunks, received: [] };
  }

  /** Expected length of chunk i, or null when i is out of range. */
  function chunkLength(up, i) {
    if (!Number.isInteger(i) || i < 0 || i >= up.chunks) return null;
    return i === up.chunks - 1 ? up.size - i * up.chunkSize : up.chunkSize;
  }

  /** For the route: the upload a chunk belongs to (to bound the body it reads). */
  function uploadFor(id, lease) {
    const l = leased(id, lease, ['uploading']);
    if (l.error) return l.error;
    if (finishing.has(id)) return err(409, 'busy');
    const up = parse(l.row.upload_json);
    if (!up || !files.hasStaging(id, up.size)) return err(409, 'restart_upload');
    return { ok: true, upload: up };
  }

  function uploadChunk(id, lease, i, buf, shaHex) {
    const l = leased(id, lease, ['uploading']);
    if (l.error) return l.error;
    if (finishing.has(id)) return err(409, 'busy');
    const up = parse(l.row.upload_json);
    if (!up || !files.hasStaging(id, up.size)) return err(409, 'restart_upload');
    const want = chunkLength(up, i);
    if (want === null) return err(400, 'bad_index');
    if (!Buffer.isBuffer(buf) || buf.length !== want) return err(400, 'bad_length');
    if (typeof shaHex !== 'string' || !SHA_RE.test(shaHex.toLowerCase()) || sha256(buf) !== shaHex.toLowerCase()) return err(400, 'hash_mismatch');
    files.writeChunk(id, i * up.chunkSize, buf);
    if (!up.received.includes(i)) { up.received.push(i); up.received.sort((a, b) => a - b); }
    db.prepare(`UPDATE yt_jobs SET upload_json = ?, heartbeat_at = ?, progress = ?, updated = ? WHERE id = ? AND state = 'uploading'`)
      .run(JSON.stringify(up), now(), Math.floor((up.received.length / up.chunks) * 100), now(), id);
    return { ok: true, received: up.received };
  }

  async function finish(row, lease, meta) {
    const s = getSettings();
    const expires = now() + s.jobTtlHours * 3_600_000;
    const spec = parse(row.spec_json);
    let r;
    try {
      r = await files.finalize(row.id, { ...meta, key: row.cache_key, videoId: row.video_id, spec, pinUntil: expires });
    } catch {
      r = { ok: false, code: 'incomplete' };
    }
    if (!r.ok) {
      endJob(row.id, 'failed', r.code, '', { lease });
      return err(422, r.code);
    }
    const done = db.prepare(`UPDATE yt_jobs SET state = 'ready', ext = ?, size = ?, title = ?, phase = NULL, progress = 100,
      upload_json = NULL, expires = ?, updated = ? WHERE id = ? AND lease = ? AND state IN ('running','uploading')`)
      .run(meta.ext, meta.size, cleanText(meta.title, 200), expires, now(), row.id, lease);
    if (done.changes !== 1) return err(409, 'lease_lost');
    files.evict({ maxBytes: s.cacheMaxGB * GiB, maxAgeMs: s.cacheMaxAgeDays * 86_400_000 });
    events.emit('ready', row.id);
    return { ok: true };
  }

  const PENDING = Object.freeze({ ok: true, pending: true });

  /** Runs `work` as the job's one finish step; its outcome is kept for a repeated complete. */
  function startFinish(id, lease, work) {
    const p = (async () => {
      try { return await work(); } catch {
        try { endJob(id, 'failed', 'incomplete', '', { lease }); } catch { /* the sweep ends it */ }
        return err(422, 'incomplete');
      }
    })();
    finishing.set(id, p);
    p.then(result => { outcomes.set(id, { lease, result, at: now() }); finishing.delete(id); });
    return p;
  }

  /** `p`, or PENDING when it is not settled within `ms`. */
  function within(p, ms) {
    let t = null;
    const late = new Promise(resolve => { t = setTimeout(() => resolve(PENDING), ms); t.unref?.(); });
    return Promise.race([p, late]).finally(() => clearTimeout(t));
  }

  async function uploadComplete(id, lease, { waitMs = completeWaitMs } = {}) {
    const known = outcomes.get(id);
    if (known && sameSecret(known.lease, lease)) return known.result;
    const l = leased(id, lease, ['uploading']);
    if (l.error) return l.error;
    let p = finishing.get(id);
    if (!p) {
      const up = parse(l.row.upload_json);
      if (!up || up.stream) return err(409, 'lease_lost');
      if (!files.hasStaging(id, up.size)) return err(409, 'restart_upload');
      if (up.received.length !== up.chunks) { endJob(id, 'failed', 'incomplete', '', { lease }); return err(422, 'incomplete'); }
      p = startFinish(id, lease, () => finish(l.row, lease, { size: up.size, sha256: up.sha256, ext: up.ext, title: l.row.title }));
    }
    return within(p, waitMs);
  }

  /** The in-process engine hands over a whole stream instead of chunks. `size` is yt-server's
   *  own figure when it gave one: checked against the cap and the free disk before streaming. */
  async function ingestStream(id, lease, { ext, title, size }, readable) {
    const l = leased(id, lease);
    if (l.error) return l.error;
    if (finishing.has(id)) return err(409, 'busy');
    const s = getSettings();
    if (ext !== specExt(parse(l.row.spec_json) || {})) { endJob(id, 'failed', 'bad_type', '', { lease }); return err(422, 'bad_type'); }
    if (Number.isSafeInteger(size) && size > 0) {
      if (size > s.maxFileGB * GiB) { endJob(id, 'failed', 'too_large', '', { lease }); return err(422, 'too_large'); }
      if (!files.hasSpace(size, { maxAgeMs: s.cacheMaxAgeDays * 86_400_000 })) { endJob(id, 'failed', 'disk_full', '', { lease }); return err(507, 'disk_full'); }
    }
    db.prepare(`UPDATE yt_jobs SET state = 'uploading', phase = 'upload', heartbeat_at = ?, updated = ?, upload_json = ? WHERE id = ?`)
      .run(now(), now(), JSON.stringify({ started: now(), stream: true }), id);
    // The whole ingest (write + verify) counts as finishing, so the sweep does not requeue the
    // job while a large file is still being written and hashed.
    return startFinish(id, lease, async () => {
      let got;
      try {
        got = await files.writeStream(id, readable, s.maxFileGB * GiB);
      } catch (e) {
        const code = e.code === 'too_large' ? 'too_large' : e.code === 'ENOSPC' ? 'disk_full' : 'engine_down';
        endJob(id, 'failed', code, '', { lease });
        return err(422, code);
      }
      return finish(l.row, lease, { size: got.size, sha256: got.sha256, ext, title });
    });
  }

  // ── Requester side ──

  function cancel(id) {
    const row = get(id);
    if (!row) return err(404, 'not_found');
    if (row.state !== 'queued') return err(409, 'not_cancellable');
    let refunded = false;
    immediate(db, () => {
      const r = db.prepare(`UPDATE yt_jobs SET state = 'cancelled', error_code = 'cancelled', error_msg = '', updated = ? WHERE id = ? AND state = 'queued'`).run(now(), id);
      if (r.changes === 1) refunded = refundJobInTx(db, id);
    });
    const after = get(id);
    if (after.state !== 'cancelled') return err(409, 'not_cancellable');
    return { ok: true, row: after, refunded };
  }

  // ── Timeouts ──

  function requeue(row) {
    const r = db.prepare(`UPDATE yt_jobs SET state = 'queued', engine = NULL, lease = NULL, claimed_at = NULL, heartbeat_at = NULL,
      phase = NULL, progress = NULL, upload_json = NULL, updated = ? WHERE id = ? AND state IN ('running','uploading') AND lease = ?`)
      .run(now(), row.id, row.lease);
    if (r.changes === 1) { files.discardStaging(row.id); events.emit('queued'); }
  }

  /** Give a claimed job back without counting the attempt (the engine had no free slot). */
  function release(id, lease) {
    const r = db.prepare(`UPDATE yt_jobs SET state = 'queued', engine = NULL, lease = NULL, claimed_at = NULL, heartbeat_at = NULL,
      phase = NULL, progress = NULL, attempts = MAX(attempts - 1, 0), updated = ? WHERE id = ? AND state = 'running' AND lease = ?`)
      .run(now(), id, lease);
    return r.changes === 1;
  }

  function sweep() {
    const s = getSettings();
    const t = now();
    // The queue clock runs only while no engine is working (see the header).
    const lastWork = Math.max(
      s.engine === 'home' ? Number(db.prepare('SELECT last_seen FROM yt_worker WHERE id = 1').get()?.last_seen || 0) : 0,
      Number(db.prepare(`SELECT MAX(heartbeat_at) AS h FROM yt_jobs WHERE state IN ('running','uploading')`).get()?.h || 0),
    );
    const queueCut = t - s.queueTimeoutMin * 60_000;
    if (lastWork <= queueCut) {
      for (const r of db.prepare(`SELECT id FROM yt_jobs WHERE state = 'queued' AND updated <= ?`).all(queueCut)) {
        endJob(r.id, 'failed', 'worker_timeout', '');
      }
    }
    const maxRun = s.maxRuntimeMin * 60_000;
    for (const row of db.prepare(`SELECT * FROM yt_jobs WHERE state IN ('running','uploading')`).all()) {
      const up = parse(row.upload_json);
      const startedAt = row.state === 'uploading' && up?.started ? up.started : row.claimed_at;
      if (finishing.has(row.id)) {
        if (startedAt !== null && startedAt <= t - 2 * maxRun) endJob(row.id, 'failed', 'timeout', '');
        continue;
      }
      if (startedAt !== null && startedAt <= t - maxRun) { endJob(row.id, 'failed', 'timeout', ''); continue; }
      if (row.heartbeat_at !== null && row.heartbeat_at <= t - heartbeatStaleMs) {
        if (row.attempts < maxAttempts) requeue(row);
        else endJob(row.id, 'failed', 'worker_timeout', '');
      }
    }
    db.prepare(`UPDATE yt_jobs SET state = 'expired', updated = ? WHERE state = 'ready' AND expires <= ?`).run(t, t);
    db.prepare(`DELETE FROM yt_jobs WHERE state IN (${ENDED.map(() => '?').join(',')}) AND updated <= ?`).run(...ENDED, t - ROW_KEEP_MS);
    files.evict({ maxBytes: s.cacheMaxGB * GiB, maxAgeMs: s.cacheMaxAgeDays * 86_400_000 });
    for (const [id, o] of outcomes) if (o.at <= t - OUTCOME_KEEP_MS) outcomes.delete(id);
  }

  return {
    events, get, view, counts, workerOnline, submit, claim, waitForQueued, heartbeat, fail, uploadInit, uploadFor,
    uploadChunk, uploadComplete, ingestStream, cancel, sweep, chunkLength, endJob, release,
    isFinishing: id => finishing.has(id),
  };
}

module.exports = { makeYtJobs, ACTIVE, ENDED, PHASES, WORKER_CODES, ID_RE, MiB };
