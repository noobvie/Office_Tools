'use strict';

// The admin audit log (table admin_audit; ts in unix ms).
//
//   record(db, { action: 'tool.state', target: 'word-counter', before, after, ip }) → row id
//   list(db, { limit, beforeId })                                                  → rows, newest first
//
// Every admin write calls record(), ideally in the same transaction as the write so a
// change can never land without its row. It THROWS on a bad entry rather than writing a
// partial one: an audit that silently drops rows is worse than a failed request.
//
// Secrets never reach the log: any key whose name looks like a credential (password,
// hash, secret, token, cookie, …) is replaced by "[redacted]" at any depth before the
// before/after values are stored. The IP is stored in full (the operator's own log).

const ACTION_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const MAX_TARGET = 200;
const MAX_JSON = 16 * 1024;
const MAX_DEPTH = 6;
const SECRET_KEY_RE = /pass|secret|token|hash|cookie|api[_-]?key|private[_-]?key/i;

function redact(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[nested]';
  if (Array.isArray(value)) return value.map(v => redact(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SECRET_KEY_RE.test(k) ? '[redacted]' : redact(v, depth + 1);
  }
  return out;
}

/** JSON text for a before/after value, or null when there is none. Oversized values are
 *  stored as a marker plus a prefix, so one huge field cannot bloat the table. */
function toJson(value) {
  if (value === undefined || value === null) return null;
  const text = JSON.stringify(redact(value));
  if (text === undefined) return null;   // a function or symbol
  if (text.length <= MAX_JSON) return text;
  return JSON.stringify({ truncated: true, length: text.length, head: text.slice(0, MAX_JSON - 200) });
}

function record(db, { action, target = '', before, after, ip = '' } = {}, now = Date.now()) {
  if (typeof action !== 'string' || !ACTION_RE.test(action)) throw new Error('audit: bad action');
  if (typeof target !== 'string') throw new Error('audit: target must be a string');
  const r = db.prepare(`INSERT INTO admin_audit (ts, action, target, before_json, after_json, ip)
                        VALUES (?, ?, ?, ?, ?, ?)`)
    .run(now, action, target.slice(0, MAX_TARGET), toJson(before), toJson(after), String(ip ?? '').slice(0, 64));
  return Number(r.lastInsertRowid);
}

/** Newest first. `beforeId` pages backwards (pass the last id of the previous page). */
function list(db, { limit = 50, beforeId } = {}) {
  const n = Math.min(500, Math.max(1, Math.floor(Number(limit)) || 50));
  const rows = Number.isSafeInteger(beforeId)
    ? db.prepare('SELECT * FROM admin_audit WHERE id < ? ORDER BY id DESC LIMIT ?').all(beforeId, n)
    : db.prepare('SELECT * FROM admin_audit ORDER BY id DESC LIMIT ?').all(n);
  return rows.map(r => ({
    id: r.id, ts: r.ts, action: r.action, target: r.target, ip: r.ip,
    before: r.before_json === null ? null : JSON.parse(r.before_json),
    after: r.after_json === null ? null : JSON.parse(r.after_json),
  }));
}

module.exports = { record, list, redact, ACTION_RE };
