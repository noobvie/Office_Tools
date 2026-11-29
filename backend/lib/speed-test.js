'use strict';

// The Internet Speed Test's three endpoints (tools/speed-test), kept out of
// office-tools-server.js so the tests can drive them without app.listen. The server
// mounts them behind its per-minute limiters; this module owns the input checks, the
// stream caps, the hourly data budgets and the per-request time limit.
//
//   const speed = makeSpeedTest();
//   app.get('/api/speed/ping', pingRL.middleware, speed.ping);    // 204, nothing else
//   app.get('/api/speed/down', xferRL.middleware, speed.down);    // ?bytes=N random bytes (HEAD too)
//   app.post('/api/speed/up',  xferRL.middleware, speed.up);      // octet-stream body → { bytes, ms }
//
// Every answer carries `Cache-Control: no-store, no-transform` (Cloudflare must neither
// cache nor recompress it) and `X-Content-Type-Options: nosniff`. `Content-Encoding` is
// never sent: the download is random bytes, so compression has nothing to gain, and an
// explicit `identity` would only make Cloudflare treat the response differently.
//
// Admission for down/up, in this order:
//   per-key open streams > maxPerKey      → 429 'Too many parallel streams'
//   all open streams     > maxStreams     → 503 { error: 'busy' }, Retry-After: 10
//   key's hourly MiB     > ipMbPerHour    → 429 'hourly test data limit reached', Retry-After
//   all hourly MiB       > globalMbPerHour → 503 { error: 'busy' }, Retry-After
// The data budget is charged up front (the requested size, or maxBytes for an upload
// without Content-Length) and never refunded: an aborted test still moved the bytes. A
// request that does not fit what is left of either budget is refused and charged nothing.
// A request older than maxReqMs is destroyed. Nothing is logged or stored.

const crypto = require('crypto');
const { once } = require('events');
const { Writable } = require('stream');
const { pipeline } = require('stream/promises');
const { makeRateLimiter } = require('./rate-limit');
const { clientIp, rateKey } = require('./client-ip');
const { makeInFlight, makeKeyedInFlight, watchClientClose, takeMany } = require('./outbound-guards');

const KIB = 1024;
const MIB = 1024 * KIB;
const HOUR_MS = 3_600_000;

const NO_STORE = 'no-store, no-transform';

function makeSpeedTest({
  maxBytes = 32 * MIB,
  minBytes = 64 * KIB,
  defaultBytes = 4 * MIB,
  poolBytes = 8 * MIB,
  sliceBytes = 64 * KIB,
  maxStreams = 32,
  maxPerKey = 8,
  maxReqMs = 30_000,
  ipMbPerHour = 5000,
  globalMbPerHour = 50_000,
  keyOf = req => rateKey(clientIp(req)),
} = {}) {
  const slots = makeInFlight(maxStreams);
  const perKey = makeKeyedInFlight(maxPerKey);
  const ipBudget = makeRateLimiter({ windowMs: HOUR_MS, max: ipMbPerHour });
  const globalBudget = makeRateLimiter({ windowMs: HOUR_MS, max: globalMbPerHour, maxKeys: 1 });

  // One random pool, created on the first download. Each response starts at a random
  // offset and writes subarray views of it (no copy); the pool is far larger than
  // gzip/brotli's match window, so the stream stays incompressible.
  let pool = null;
  const getPool = () => (pool ||= crypto.randomBytes(poolBytes));

  const mibOf = bytes => Math.max(1, Math.ceil(bytes / MIB));

  function baseHeaders(res) {
    res.setHeader('Cache-Control', NO_STORE);
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }

  function refuse(res, status, error, { retryAfter, close } = {}) {
    if (retryAfter) res.setHeader('Retry-After', String(retryAfter));
    if (close) res.setHeader('Connection', 'close');
    res.status(status).json({ error });
  }

  const secondsLeft = (limiter, key) => {
    const e = limiter.map.get(String(key || 'unknown'));
    return Math.max(1, Math.ceil(((e ? e.resetAt : Date.now() + HOUR_MS) - Date.now()) / 1000));
  };

  // MiB still free in a budget bucket this hour (a missing or expired bucket is full).
  const room = (limiter, key, max) => {
    const e = limiter.map.get(String(key || 'unknown'));
    return !e || Date.now() > e.resetAt ? max : max - e.count;
  };

  // Admits one transfer of `bytes`. Returns the release function, or null after having
  // answered the refusal itself.
  function admit(req, res, bytes, close) {
    const key = keyOf(req);
    const releaseKey = perKey.tryAcquire(key);
    if (!releaseKey) { refuse(res, 429, 'Too many parallel streams', { close }); return null; }
    const releaseSlot = slots.tryAcquire();
    if (!releaseSlot) { releaseKey(); refuse(res, 503, 'busy', { retryAfter: 10, close }); return null; }
    const release = () => { releaseSlot(); releaseKey(); };
    const mib = mibOf(bytes);
    // Both budgets are checked before either is charged, so a refused request costs nothing:
    // a global refusal does not eat the visitor's budget, and a request bigger than what is
    // left does not push the visitor's count past the limit.
    if (room(ipBudget, key, ipMbPerHour) < mib) {
      release();
      refuse(res, 429, 'hourly test data limit reached', { retryAfter: secondsLeft(ipBudget, key), close });
      return null;
    }
    if (room(globalBudget, 'all', globalMbPerHour) < mib) {
      release();
      refuse(res, 503, 'busy', { retryAfter: secondsLeft(globalBudget, 'all'), close });
      return null;
    }
    takeMany(ipBudget, key, mib);
    takeMany(globalBudget, 'all', mib);
    return release;
  }

  function ping(req, res) {
    baseHeaders(res);
    res.status(204).end();
  }

  async function down(req, res) {
    baseHeaders(res);
    const q = req.query?.bytes;
    let n = defaultBytes;
    if (q !== undefined) {
      if (typeof q !== 'string' || !/^\d{1,10}$/.test(q)) return refuse(res, 400, 'bytes must be a whole number');
      n = Math.min(maxBytes, Math.max(minBytes, Number(q)));
    }
    const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': String(n) };
    if (req.method === 'HEAD') { res.writeHead(200, headers); return res.end(); }

    const release = admit(req, res, n, false);
    if (!release) return;
    const gone = watchClientClose(res);
    const timer = setTimeout(() => res.destroy(), maxReqMs);
    try {
      const buf = getPool();
      let off = crypto.randomInt(0, buf.length);
      let left = n;
      res.writeHead(200, headers);
      while (left > 0 && !gone.closed() && !res.destroyed) {
        const len = Math.min(sliceBytes, left, buf.length - off);
        const chunk = buf.subarray(off, off + len);
        off = (off + len) % buf.length;
        left -= len;
        if (!res.write(chunk)) await once(res, 'drain', { signal: gone.signal });
      }
      if (!gone.closed() && !res.destroyed) res.end();
    } catch {
      // AbortError (client left / timed out) or a socket error: nothing more to send.
      res.destroy();
    } finally {
      clearTimeout(timer);
      gone.dispose();
      release();
    }
  }

  async function up(req, res) {
    baseHeaders(res);
    const cl = req.headers['content-length'];
    let declared = null;
    if (cl !== undefined) {
      if (!/^\d{1,10}$/.test(cl)) return refuse(res, 400, 'Bad Content-Length', { close: true });
      declared = Number(cl);
      if (declared > maxBytes) return refuse(res, 413, `Upload too large (max ${maxBytes} bytes)`, { close: true });
    }
    // Chunked (no Content-Length): reserve the whole cap, the most it can be.
    const release = admit(req, res, declared ?? maxBytes, true);
    if (!release) return;

    const tooBig = new Error('upload over the cap');
    const gone = watchClientClose(res);
    const timer = setTimeout(() => { req.destroy(); res.destroy(); }, maxReqMs);
    const t0 = performance.now();
    let got = 0;
    try {
      await pipeline(req, new Writable({
        write(chunk, _enc, cb) { got += chunk.length; cb(got > maxBytes ? tooBig : null); },
      }));
      if (gone.closed() || res.destroyed) return;
      res.json({ bytes: got, ms: Math.round(performance.now() - t0) });
    } catch {
      // Over the cap mid-stream, client abort or the time limit: drop the connection,
      // which is the only way to stop a chunked sender.
      req.socket?.destroy();
      res.destroy();
    } finally {
      clearTimeout(timer);
      gone.dispose();
      release();
    }
  }

  const stats = () => ({ streams: slots.count(), keys: perKey.keys() });

  return { ping, down, up, stats };
}

module.exports = { makeSpeedTest };
