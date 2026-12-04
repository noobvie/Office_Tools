'use strict';

// Download codes for the YouTube server downloads (table yt_codes).
//
// A code is 80 random bits in Crockford base32, shown as XXXX-XXXX-XXXX-XXXX exactly once
// (when the operator creates it). Only HMAC-SHA256(key, normalised code) is stored, with a
// key derived from YT_SECRET, so the table is useless without the secret. Typing is forgiving:
// case, dashes and spaces are ignored, O reads as 0 and I/L as 1.
//
//   const codes = makeYtCodes({ db, secret, now });
//   codes.check(raw, ip)          → { ok: true, row, remaining, expiresAt }
//                                 | { ok: false, status, code }   400 missing_code, 403 invalid_code |
//                                   code_disabled | code_expired | code_exhausted, 429 code_locked
//   codes.chargeInTx(codeId)      → null | 'code_disabled' | 'code_expired' | 'code_exhausted' | 'invalid_code'
//                                   (call inside the transaction that inserts the job)
//   refundJobInTx(db, jobId)      → true once per charged job, false after (refunded = 1 guard)
//   codes.create / update / remove / list / view   admin CRUD, run inside the caller's audited transaction
//   immediate(db, fn)             → runs fn in BEGIN IMMEDIATE … COMMIT (joins an open transaction)
//
// Brute force: a wrong guess (unknown or malformed code) counts once per rate key (10 an hour)
// and once per network (/24, /48: 50 an hour). While either is over, every further wrong guess
// answers 429 code_locked instead of invalid_code. A real code always gets its true answer (ok,
// or code_disabled / code_expired / code_exhausted, which do not count), so a family retrying an
// exhausted code, or a noisy neighbour on the same carrier NAT, never locks out a valid code.
// The counters are in memory: a restart resets them. 80 bits make guessing hopeless anyway; the
// limit keeps the noise down.

const crypto = require('crypto');
const { rateKey, netPrefix } = require('./client-ip');
const { makeRateLimiter } = require('./rate-limit');
const { deriveKey } = require('./yt-settings');

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LEN = 16;
const CODE_RE = new RegExp(`^[${ALPHABET}]{${CODE_LEN}}$`);
const MAX_DOWNLOADS = 10000;
const MAX_EXPIRY_MS = 5 * 366 * 86_400_000;

function immediate(db, fn) {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  }
}

function generateCode() {
  const bytes = crypto.randomBytes(10);
  let bits = 0, acc = 0, out = '';
  for (const b of bytes) {
    acc = (acc << 8) | b; bits += 8;
    while (bits >= 5) { bits -= 5; out += ALPHABET[(acc >> bits) & 31]; }
  }
  return out.match(/.{4}/g).join('-');
}

function normalizeCode(raw) {
  if (typeof raw !== 'string' || raw.length > 64) return null;
  const s = raw.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return CODE_RE.test(s) ? s : null;
}

function refundJobInTx(db, jobId) {
  const r = db.prepare('UPDATE yt_jobs SET refunded = 1 WHERE id = ? AND charged = 1 AND refunded = 0').run(jobId);
  if (r.changes !== 1) return false;
  db.prepare('UPDATE yt_codes SET used = used - 1 WHERE id = (SELECT code_id FROM yt_jobs WHERE id = ?) AND used > 0').run(jobId);
  return true;
}

function stateOf(row, t) {
  if (!row.enabled) return 'disabled';
  if (row.expires !== null && row.expires <= t) return 'expired';
  if (row.used >= row.total) return 'exhausted';
  return 'active';
}

const cleanLabel = v => String(v ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 60);

function makeYtCodes({ db, secret, now = Date.now, perKeyPerHour = 10, perNetPerHour = 50 }) {
  const key = deriveKey(secret, 'yt-code');
  const hashOf = norm => crypto.createHmac('sha256', key).update(norm).digest('hex');
  const keyRL = makeRateLimiter({ windowMs: 3_600_000, max: perKeyPerHour, now });
  const netRL = makeRateLimiter({ windowMs: 3_600_000, max: perNetPerHour, now });

  const byHashQ = db.prepare('SELECT * FROM yt_codes WHERE code_hash = ?');
  const byIdQ = db.prepare('SELECT * FROM yt_codes WHERE id = ?');

  function view(row) {
    const t = now();
    return {
      id: row.id, hint: row.hint, label: row.label, total: row.total, used: row.used,
      remaining: Math.max(0, row.total - row.used), enabled: Boolean(row.enabled),
      expiresAt: row.expires, created: row.created, lastUsed: row.last_used, state: stateOf(row, t),
    };
  }

  function check(raw, ip) {
    if (typeof raw !== 'string' || !raw.trim()) return { ok: false, status: 400, code: 'missing_code' };
    const rk = `code:${rateKey(ip)}`, nk = `codenet:${netPrefix(ip)}`;
    // Only a wrong guess counts, and only a wrong guess is refused while locked.
    const wrong = () => {
      if (keyRL.blocked(rk) || netRL.blocked(nk)) return { ok: false, status: 429, code: 'code_locked' };
      keyRL.allow(rk); netRL.allow(nk);
      return { ok: false, status: 403, code: 'invalid_code' };
    };
    const norm = normalizeCode(raw);
    if (!norm) return wrong();
    const h = hashOf(norm);
    const row = byHashQ.get(h);
    // The lookup is by an indexed keyed hash; the compare below keeps the final match constant-time.
    if (!row || !crypto.timingSafeEqual(Buffer.from(row.code_hash, 'hex'), Buffer.from(h, 'hex'))) return wrong();
    const st = stateOf(row, now());
    if (st !== 'active') return { ok: false, status: 403, code: `code_${st}` };
    return { ok: true, row, remaining: row.total - row.used, expiresAt: row.expires };
  }

  function chargeInTx(codeId) {
    const t = now();
    const r = db.prepare(`UPDATE yt_codes SET used = used + 1, last_used = ?
      WHERE id = ? AND enabled = 1 AND used < total AND (expires IS NULL OR expires > ?)`).run(t, codeId, t);
    if (r.changes === 1) return null;
    const row = byIdQ.get(codeId);
    return row ? `code_${stateOf(row, t)}` : 'invalid_code';
  }

  const remainingOf = codeId => {
    const row = codeId === null || codeId === undefined ? null : byIdQ.get(codeId);
    return row ? Math.max(0, row.total - row.used) : null;
  };

  // ── Admin CRUD (inside the caller's transaction) ──

  function validExpiry(v) {
    if (v === null || v === undefined) return { ok: true, value: null };
    const t = now();
    if (!Number.isInteger(v) || v <= t || v > t + MAX_EXPIRY_MS) return { ok: false, error: 'expiresAt must be a future time (unix ms) within 5 years, or null.' };
    return { ok: true, value: v };
  }

  function create({ downloads, label, expiresAt } = {}) {
    if (!Number.isInteger(downloads) || downloads < 1 || downloads > MAX_DOWNLOADS) return { ok: false, error: `downloads must be a whole number from 1 to ${MAX_DOWNLOADS}.` };
    const exp = validExpiry(expiresAt);
    if (!exp.ok) return exp;
    const code = generateCode();
    const norm = normalizeCode(code);
    const r = db.prepare('INSERT INTO yt_codes (code_hash, hint, label, total, expires, created) VALUES (?, ?, ?, ?, ?, ?)')
      .run(hashOf(norm), norm.slice(-4), cleanLabel(label), downloads, exp.value, now());
    return { ok: true, code, row: view(byIdQ.get(Number(r.lastInsertRowid))) };
  }

  function update(id, patch = {}) {
    const row = byIdQ.get(id);
    if (!row) return { ok: false, error: 'not_found' };
    const allowed = ['enabled', 'label', 'addDownloads', 'expiresAt'];
    const unknown = Object.keys(patch).filter(k => !allowed.includes(k));
    if (unknown.length) return { ok: false, error: `unknown field "${unknown[0].slice(0, 40)}".` };
    const next = { enabled: row.enabled, label: row.label, total: row.total, expires: row.expires };
    if ('enabled' in patch) {
      if (typeof patch.enabled !== 'boolean') return { ok: false, error: 'enabled must be true or false.' };
      next.enabled = patch.enabled ? 1 : 0;
    }
    if ('label' in patch) next.label = cleanLabel(patch.label);
    if ('addDownloads' in patch) {
      const n = patch.addDownloads;
      if (!Number.isInteger(n) || n < 1 || row.total + n > MAX_DOWNLOADS) return { ok: false, error: `addDownloads must be a whole number that keeps the total at most ${MAX_DOWNLOADS}.` };
      next.total = row.total + n;
    }
    if ('expiresAt' in patch) {
      const exp = validExpiry(patch.expiresAt);
      if (!exp.ok) return exp;
      next.expires = exp.value;
    }
    db.prepare('UPDATE yt_codes SET enabled = ?, label = ?, total = ?, expires = ? WHERE id = ?').run(next.enabled, next.label, next.total, next.expires, id);
    return { ok: true, before: view(row), row: view(byIdQ.get(id)) };
  }

  // Jobs keep their code_id; a later refund of such a job finds no code row and changes nothing.
  function remove(id) {
    const row = byIdQ.get(id);
    if (!row) return { ok: false, error: 'not_found' };
    db.prepare('DELETE FROM yt_codes WHERE id = ?').run(id);
    return { ok: true, before: view(row) };
  }

  function list() {
    return db.prepare('SELECT * FROM yt_codes ORDER BY id DESC').all().map(view);
  }

  return { check, chargeInTx, remainingOf, create, update, remove, list, view, hashOf, get: id => byIdQ.get(id) };
}

module.exports = { makeYtCodes, generateCode, normalizeCode, refundJobInTx, immediate, ALPHABET, MAX_DOWNLOADS };
