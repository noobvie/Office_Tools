'use strict';

// Admin sessions (table admin_session; times in unix ms).
//
//   const sessions = makeSessionStore(db, { secret });
//   const { id } = sessions.login(cookieId, { ip, ua })   → new id for the cookie
//   sessions.load(cookieId, { userAction: true|false })   → { idHash, created, last_active, ip, ua } | null
//   sessions.logout(cookieId) · sessions.endOthers(keepId) · sessions.endAll() · sessions.prune()
//   setCookie(id) / clearCookie() / readCookie(req.headers.cookie)
//
// The id is 256 random bits; only a hash of it is stored, so a leaked DB or backup cannot
// be replayed as a cookie. A 256-bit random id needs no slow hash: it cannot be guessed.
// With `secret` (the admin server passes ADMIN_SESSION_SECRET) the stored hash is
// HMAC-SHA256(secret, id) instead of sha256(id). That narrows one path only: code that can
// INSERT into this table (a write bug in the public API process, which shares the database)
// cannot compute a valid row for an id of its choosing without the key. It does NOT isolate
// the admin from that process: both run as the same user on the same tools.db, so the same
// bug could overwrite admin_user.pass_hash or the gate rows in admin_settings (no key is
// involved in those), and any code running as that user can read the admin process's
// environment. Real isolation would need its own user and database file.
//
// Fixation: login() never adopts an id the browser presented; it deletes that row (if
// any) and mints a fresh one, so an id planted before login is worthless after it.
//
// Idle timeout (30 min) counts USER actions only. load() requires the caller to say
// whether the request is one (`userAction`); a background poll passes false and so
// cannot keep an unattended session alive. There is no default on purpose: forgetting
// the flag throws instead of silently choosing.
// Absolute cap (12 h) from creation, whatever the activity.
//
// Cookie: __Host- prefix (the browser then insists on Secure, Path=/ and no Domain, so
// a sibling subdomain cannot set or shadow it), HttpOnly, SameSite=Strict.

const crypto = require('crypto');

const IDLE_MS = 30 * 60_000;
const ABSOLUTE_MS = 12 * 3600_000;
const MAX_SESSIONS = 10;           // one operator; the oldest is ended past this
const COOKIE_NAME = '__Host-ot_admin';
const ID_RE = /^[A-Za-z0-9_-]{43}$/;   // 32 bytes as base64url, no padding

const MIN_SECRET_BYTES = 32;

const hashId = id => crypto.createHash('sha256').update(id).digest('hex');

/** The stored-hash function: keyed when a secret is given, plain sha256 otherwise. */
function makeIdHasher(secret) {
  if (secret === undefined || secret === null) return hashId;
  const key = Buffer.isBuffer(secret) ? Buffer.from(secret) : Buffer.from(String(secret), 'utf8');
  if (key.length < MIN_SECRET_BYTES) throw new Error(`session: secret must be at least ${MIN_SECRET_BYTES} bytes`);
  return id => crypto.createHmac('sha256', key).update(id).digest('hex');
}

function makeSessionStore(db, {
  idleMs = IDLE_MS,
  absoluteMs = ABSOLUTE_MS,
  maxSessions = MAX_SESSIONS,
  now = Date.now,
  secret,
} = {}) {
  const hashKey = makeIdHasher(secret);
  const q = {
    get:    db.prepare('SELECT id_hash, created, last_active, ip, ua FROM admin_session WHERE id_hash = ?'),
    insert: db.prepare('INSERT INTO admin_session (id_hash, created, last_active, ip, ua) VALUES (?, ?, ?, ?, ?)'),
    touch:  db.prepare('UPDATE admin_session SET last_active = ? WHERE id_hash = ?'),
    del:    db.prepare('DELETE FROM admin_session WHERE id_hash = ?'),
    others: db.prepare('DELETE FROM admin_session WHERE id_hash <> ?'),
    all:    db.prepare('DELETE FROM admin_session'),
    live:   db.prepare('SELECT COUNT(*) AS n FROM admin_session WHERE created > ? AND last_active > ?'),
    expire: db.prepare('DELETE FROM admin_session WHERE created <= ? OR last_active <= ?'),
    excess: db.prepare(`DELETE FROM admin_session WHERE id_hash IN
                          (SELECT id_hash FROM admin_session ORDER BY created DESC LIMIT -1 OFFSET ?)`),
  };

  /** Stored hash of a well-formed id, else null (malformed cookies never reach the DB). */
  const hashOf = id => (typeof id === 'string' && ID_RE.test(id) ? hashKey(id) : null);

  function prune(t = now()) {
    return Number(q.expire.run(t - absoluteMs, t - idleMs).changes);
  }

  /** Start a session after a successful password check. `presentedId` is the cookie the
   *  browser sent, if any; it is ended, never reused. */
  function login(presentedId, { ip = '', ua = '' } = {}) {
    const old = hashOf(presentedId);
    if (old) q.del.run(old);
    const t = now();
    prune(t);
    const id = crypto.randomBytes(32).toString('base64url');
    const idHash = hashKey(id);
    q.insert.run(idHash, t, t, String(ip).slice(0, 64), String(ua).slice(0, 256));
    q.excess.run(maxSessions);
    return { id, idHash };
  }

  function load(id, { userAction } = {}) {
    if (typeof userAction !== 'boolean') throw new Error('session.load: pass { userAction: true|false }');
    const h = hashOf(id);
    if (!h) return null;
    const row = q.get.get(h);
    if (!row) return null;
    const t = now();
    if (t - row.created >= absoluteMs || t - row.last_active >= idleMs) {
      q.del.run(h);
      return null;
    }
    if (userAction) { q.touch.run(t, h); row.last_active = t; }
    return { idHash: row.id_hash, created: row.created, last_active: row.last_active, ip: row.ip, ua: row.ua };
  }

  /** Remaining ms before the session ends (the sooner of idle and absolute). */
  function remainingMs(session, t = now()) {
    return Math.max(0, Math.min(session.created + absoluteMs, session.last_active + idleMs) - t);
  }

  function logout(id) {
    const h = hashOf(id);
    return h ? Number(q.del.run(h).changes) : 0;
  }

  /** End every session except `keepId`'s (password change). */
  function endOthers(keepId) {
    const h = hashOf(keepId);
    return Number((h ? q.others.run(h) : q.all.run()).changes);
  }

  function endAll() { return Number(q.all.run().changes); }

  /** Sessions that have not yet expired (break-glass status). */
  function count(t = now()) { return Number(q.live.get(t - absoluteMs, t - idleMs).n); }

  return { login, load, logout, endOthers, endAll, prune, remainingMs, count };
}

// No Max-Age: a browser-session cookie does not outlive the browser on a shared machine; the
// server's own idle and 12 h limits still apply to the row.
function setCookie(id) {
  if (!ID_RE.test(String(id))) throw new Error('session: bad id');
  return `${COOKIE_NAME}=${id}; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

function clearCookie() {
  return `${COOKIE_NAME}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

/** The session id from a Cookie header, or null. Ignores every other cookie. */
function readCookie(header) {
  if (typeof header !== 'string' || header.length > 8192) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== COOKIE_NAME) continue;
    const v = part.slice(i + 1).trim();
    return ID_RE.test(v) ? v : null;
  }
  return null;
}

module.exports = {
  makeSessionStore, setCookie, clearCookie, readCookie, hashId, makeIdHasher,
  IDLE_MS, ABSOLUTE_MS, COOKIE_NAME, MAX_SESSIONS,
};
