'use strict';

// The home worker's key (table yt_worker, one row, id = 1).
//
//   generateKey()             → 'otw_' + 43 base64url chars (256 random bits)
//   rotateWorkerKey(db, now)  → the new key; only its sha256 is stored and the old key is dead at once.
//                               The admin shows the key once (call inside its audited transaction).
//   makeWorkerAuth({ db, now, badPerHour })
//     .verify(req)            → { ok: true } | { ok: false, status: 401 | 429, code: 'bad_key' | 'rate_limit' }
//                               Reads `Authorization: Bearer otw_…`; compares sha256 digests with
//                               timingSafeEqual. The right key always passes; a wrong one counts,
//                               and after 20 wrong keys an hour from one rate key every further
//                               wrong key answers 429 (so guessing from a shared address never
//                               locks the real worker out).
//     .touch(info?, ip?)      → last_seen = now (and the reported tool versions / the caller's
//                               address when given)
//     .status()               → { keySet, rotated, lastSeen, lastIp, info }
//
// A deliberately simple model: one worker, one key. Nothing here logs the key or a header.

const crypto = require('crypto');
const { clientIp, rateKey } = require('./client-ip');
const { makeRateLimiter } = require('./rate-limit');

const KEY_RE = /^otw_[A-Za-z0-9_-]{43}$/;
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

function generateKey() {
  return 'otw_' + crypto.randomBytes(32).toString('base64url');
}

function rotateWorkerKey(db, now = Date.now()) {
  const key = generateKey();
  db.prepare(`INSERT INTO yt_worker (id, key_hash, rotated) VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET key_hash = excluded.key_hash, rotated = excluded.rotated`).run(sha256(key), now);
  return key;
}

const INFO_FIELDS = ['version', 'ytdlp', 'ffmpeg', 'deno'];
function cleanInfo(src) {
  const out = {};
  for (const k of INFO_FIELDS) {
    const v = src?.[k];
    if (typeof v === 'string') out[k] = v.replace(/[^\w .:+()/-]/g, '').slice(0, 64);
  }
  return out;
}

function readRow(db) {
  return db.prepare('SELECT key_hash, rotated, last_seen, info_json, last_ip FROM yt_worker WHERE id = 1').get() || null;
}

const cleanIp = ip => (typeof ip === 'string' ? ip.replace(/[^0-9A-Fa-f:.]/g, '').slice(0, 45) : '');

function workerStatus(db) {
  const row = readRow(db);
  let info = {};
  try { info = JSON.parse(row?.info_json || '{}'); } catch { info = {}; }
  return { keySet: Boolean(row?.key_hash), rotated: row?.rotated ?? null, lastSeen: row?.last_seen ?? null, lastIp: row?.last_ip || null, info };
}

function makeWorkerAuth({ db, now = Date.now, badPerHour = 20 }) {
  const badRL = makeRateLimiter({ windowMs: 3_600_000, max: badPerHour, now });

  function verify(req) {
    const rk = `wkey:${rateKey(clientIp(req))}`;
    const h = req.headers?.authorization;
    const m = typeof h === 'string' ? /^Bearer (\S+)$/.exec(h) : null;
    const stored = readRow(db)?.key_hash;
    // Hash whatever was sent so a missing, malformed and wrong key all take the same path.
    const sent = Buffer.from(sha256(m && KEY_RE.test(m[1]) ? m[1] : 'otw_invalid'), 'hex');
    const want = Buffer.from(typeof stored === 'string' && /^[0-9a-f]{64}$/.test(stored) ? stored : '0'.repeat(64), 'hex');
    const match = crypto.timingSafeEqual(sent, want) && Boolean(stored) && Boolean(m && KEY_RE.test(m[1]));
    if (match) return { ok: true };
    if (!badRL.allow(rk)) return { ok: false, status: 429, code: 'rate_limit' };
    return { ok: false, status: 401, code: 'bad_key' };
  }

  function touch(info, ip) {
    const t = now();
    const addr = cleanIp(ip);
    if (addr) db.prepare('INSERT INTO yt_worker (id, last_ip) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_ip = excluded.last_ip').run(addr);
    if (info) {
      db.prepare(`INSERT INTO yt_worker (id, last_seen, info_json) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen, info_json = excluded.info_json`).run(t, JSON.stringify(cleanInfo(info)));
    } else {
      db.prepare('INSERT INTO yt_worker (id, last_seen) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen').run(t);
    }
  }

  return { verify, touch, status: () => workerStatus(db) };
}

module.exports = { makeWorkerAuth, generateKey, rotateWorkerKey, workerStatus, KEY_RE, cleanInfo };
