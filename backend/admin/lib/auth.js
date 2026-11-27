'use strict';

// Admin password: scrypt hashing and the login lockout.
//
//   await setPassword(db, pw)                        (break-glass CLI; throws on a weak password)
//   await attemptLogin(db, { password, ip, trusted }) → { ok: true }
//        | { ok: false, reason: 'locked', scope: 'ip'|'global', retryAfterMs }
//        | { ok: false, reason: 'bad' }  | { ok: false, reason: 'no_password' }
//   lockoutState(db, ip, { trusted })                → { locked, scope, retryAfterMs }
//   clearFailures(db [, rateKey])                    (break-glass "unlock"): marks rows cleared, keeps them
//
// Hash string: "scrypt$<N>$<r>$<p>$<salt b64url>$<hash b64url>". The cost parameters live
// in the string, so raising the defaults later never breaks an existing hash.
//
// There is one user, so the only secret is the password; there is no second factor by
// operator decision. What stands in front of it: the network gate, the bot check, a
// 16-character minimum and this lockout.
//
// Lockout (table login_failures, one row per failed attempt, times in unix ms; a row with
// cleared = 1 no longer counts but stays as the operator's security log until pruneFailures):
//   - per source: 5 failures in 15 min per rateKey(ip) (IPv6 folded to its /64, so one
//     subscriber cannot rotate through their /64 for fresh attempts);
//   - global soft lock: 50 failures in an hour from anywhere. "Soft": a source that the
//     gate admitted through the CIDR list (`trusted`) is not bound by it, so an attacker
//     spread over many networks cannot lock the operator out of their own allow-listed
//     address. It lifts by itself an hour after the burst, and the CLI can clear it.
//   - trusted cap: a trusted source is not unlimited either. An allow-listed range is
//     shared by everyone inside it (an ISP block, a VPN) and each address or /64 there
//     has its own per-source budget, so without an aggregate bound the range as a whole
//     would be an unlimited guessing budget. The cap counts EVERY failure row of the hour
//     (untrusted ones too) against a higher limit (100 vs 50). Untrusted rows stop at 50
//     because that lock then bites, so an untrusted flood alone never reaches 100 and
//     cannot lock the operator out; an attacker inside the allow-list is stopped once
//     the hour holds 100 failures, leaving the operator a margin of ~50 typos.
//   - While locked, the password is not checked and no row is added: checking would turn
//     the lock into a free oracle, and adding rows would extend the lock forever.
//
// Concurrency: the failure row is written BEFORE the (async, ~100 ms) scrypt runs and
// marked cleared on success. Recording only after a wrong answer would let a burst of parallel
// requests all pass the lockout check before the first failure lands.

const crypto = require('crypto');
const { promisify } = require('util');
const { rateKey } = require('../../lib/client-ip');

const scrypt = promisify(crypto.scrypt);

const SCRYPT_DEFAULTS = Object.freeze({ N: 2 ** 15, r: 8, p: 1, keylen: 32 });   // 32 MiB, ~100 ms
const MIN_LEN = 16;
const MAX_LEN = 1024;       // code points; bounds the work an absurd paste can cause
// Length alone passes "passwordpassword" and "1234567890123456". Not a strength meter, only a
// refusal of the first things an attacker with a word list tries.
const MIN_DISTINCT = 8;
const WEAK_PARTS = ['password', 'qwerty', 'letmein', 'iloveyou', 'administrator', '0123456789', '1234567890', '9876543210', 'abcdefghij'];
const LOCKOUT = Object.freeze({
  ipMax: 5, ipWindowMs: 15 * 60_000,
  globalMax: 50, globalWindowMs: 60 * 60_000,
  trustedMax: 100,   // same window as the global lock
});
const HASH_RE = /^scrypt\$(\d{1,8})\$(\d{1,2})\$(\d{1,2})\$([A-Za-z0-9_-]{22,128})\$([A-Za-z0-9_-]{22,128})$/;

/** NFC so the same password typed on two keyboards (composed vs decomposed accents) matches. */
const norm = pw => pw.normalize('NFC');

/** null when acceptable, else a message for the person setting it. */
function validateNewPassword(pw) {
  if (typeof pw !== 'string') return 'Password must be text.';
  const n = [...norm(pw)].length;
  if (n < MIN_LEN) return `Password must be at least ${MIN_LEN} characters.`;
  if (n > MAX_LEN) return `Password must be at most ${MAX_LEN} characters.`;
  if (/[\u0000-\u001f\u007f]/.test(pw)) return 'Password must not contain control characters.';
  if (new Set(norm(pw).toLowerCase()).size < MIN_DISTINCT) return `Password must use at least ${MIN_DISTINCT} different characters.`;
  const flat = norm(pw).toLowerCase().replace(/[\s_-]+/g, '');
  if (WEAK_PARTS.some(w => flat.includes(w))) return 'Password contains a very common word or sequence; pick something less guessable.';
  return null;
}

function scryptOpts({ N, r, p }) {
  return { N, r, p, maxmem: 256 * N * r };   // 2x the 128*N*r scrypt needs
}

async function hashPassword(pw, params = SCRYPT_DEFAULTS) {
  const { N, r, p, keylen } = { ...SCRYPT_DEFAULTS, ...params };
  const salt = crypto.randomBytes(16);
  const key = await scrypt(norm(pw), salt, keylen, scryptOpts({ N, r, p }));
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

/** Parse a stored hash. Throws on a malformed one: a corrupted row must surface as an
 *  error for the operator, not read as "wrong password" and silently lock them out. */
function parseHash(stored) {
  const m = typeof stored === 'string' ? stored.match(HASH_RE) : null;
  if (!m) throw new Error('auth: stored password hash is malformed');
  const [N, r, p] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const salt = Buffer.from(m[4], 'base64url');
  const key = Buffer.from(m[5], 'base64url');
  const okN = N >= 2 ** 10 && N <= 2 ** 20 && (N & (N - 1)) === 0;
  if (!okN || r < 1 || r > 32 || p < 1 || p > 16 || salt.length < 16 || key.length < 16 || key.length > 64) {
    throw new Error('auth: stored password hash has out-of-range parameters');
  }
  return { N, r, p, salt, key };
}

async function verifyPassword(pw, stored) {
  const { N, r, p, salt, key } = parseHash(stored);
  if (typeof pw !== 'string') return false;
  const got = await scrypt(norm(pw), salt, key.length, scryptOpts({ N, r, p }));
  return crypto.timingSafeEqual(got, key);
}

function getHash(db) {
  return db.prepare('SELECT pass_hash FROM admin_user WHERE id = 1').get()?.pass_hash ?? null;
}

function hasPassword(db) { return getHash(db) !== null; }

async function setPassword(db, pw, { now = Date.now(), params } = {}) {
  const err = validateNewPassword(pw);
  if (err) throw new Error(err);
  const hash = await hashPassword(pw, params);
  db.prepare(`INSERT INTO admin_user (id, pass_hash, updated) VALUES (1, ?, ?)
              ON CONFLICT(id) DO UPDATE SET pass_hash = excluded.pass_hash, updated = excluded.updated`)
    .run(hash, now);
}

/** ts of the n-th most recent row matching (`where`, args) inside the window, or null. */
function nthRecent(db, where, args, since, n) {
  const row = db.prepare(`SELECT ts FROM login_failures WHERE cleared = 0 AND ${where} ts > ? ORDER BY ts DESC LIMIT 1 OFFSET ?`)
    .get(...args, since, n - 1);
  return row ? row.ts : null;
}

function lockoutState(db, ip, { trusted = false, now = Date.now(), limits = LOCKOUT } = {}) {
  const key = rateKey(ip);
  const ipHit = nthRecent(db, 'rate_key = ? AND', [key], now - limits.ipWindowMs, limits.ipMax);
  if (ipHit !== null) return { locked: true, scope: 'ip', retryAfterMs: Math.max(0, ipHit + limits.ipWindowMs - now) };
  const cap = trusted ? (limits.trustedMax ?? LOCKOUT.trustedMax) : limits.globalMax;
  const gHit = nthRecent(db, '', [], now - limits.globalWindowMs, cap);
  if (gHit !== null) return { locked: true, scope: 'global', retryAfterMs: Math.max(0, gHit + limits.globalWindowMs - now) };
  return { locked: false, scope: null, retryAfterMs: 0 };
}

// Compared against when no password is set yet, so that case costs the same scrypt time.
let dummyHash = null;

async function attemptLogin(db, { password, ip, trusted = false, now = Date.now(), limits = LOCKOUT } = {}) {
  const state = lockoutState(db, ip, { trusted, now, limits });
  if (state.locked) return { ok: false, reason: 'locked', scope: state.scope, retryAfterMs: state.retryAfterMs };

  const key = rateKey(ip);
  // Synchronous with the check above: no other request can run in between.
  db.prepare('INSERT INTO login_failures (ip, rate_key, ts) VALUES (?, ?, ?)').run(String(ip ?? ''), key, now);

  const stored = getHash(db);
  const plausible = typeof password === 'string' && password.length <= MAX_LEN * 4;
  if (!stored) {
    dummyHash ??= await hashPassword('dummy-password-for-timing-only');
    if (plausible) await verifyPassword(password, dummyHash);
    return { ok: false, reason: 'no_password' };
  }
  if (!plausible || !(await verifyPassword(password, stored))) return { ok: false, reason: 'bad' };

  clearFailures(db, key);   // includes the row written above (kept, no longer counted)
  return { ok: true };
}

/** Mark failure rows cleared (they stop counting toward a lock but stay in the table as the
 *  security log): one rate key, or every row when `key` is omitted. Returns how many rows
 *  were still counting. */
function clearFailures(db, key) {
  const r = key === undefined
    ? db.prepare('UPDATE login_failures SET cleared = 1 WHERE cleared = 0').run()
    : db.prepare('UPDATE login_failures SET cleared = 1 WHERE cleared = 0 AND rate_key = ?').run(String(key));
  return Number(r.changes);
}

/** Drop rows older than `keepMs` (they are the operator's security log, so kept a while). */
function pruneFailures(db, { now = Date.now(), keepMs = 30 * 24 * 3600_000 } = {}) {
  return Number(db.prepare('DELETE FROM login_failures WHERE ts < ?').run(now - keepMs).changes);
}

module.exports = {
  validateNewPassword, hashPassword, verifyPassword, parseHash,
  setPassword, hasPassword, lockoutState, attemptLogin, clearFailures, pruneFailures,
  SCRYPT_DEFAULTS, LOCKOUT, MIN_LEN, MAX_LEN,
};
