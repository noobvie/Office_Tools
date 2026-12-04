'use strict';

// Shared plumbing for the bot-guard tokens: an HMAC-signed, dot-separated token and a
// bounded single-use memory. Same construction as lib/captcha.js, factored here so the
// proof-of-work token and the form stamp (index.js) do not each carry a copy.
//
//   const s = makeSigner(secret, 'pow');
//   const t = s.sign(['1700000000000', 'abc…']);   → base64url("<f1>.<f2>.<mac>")
//   s.open(t, 2)                                     → ['1700000000000', 'abc…'] | null
//
// The `kind` is part of every MAC input, so a token minted for one purpose never
// verifies as another even when two signers share a secret.
//
// makeReplayMemory: a nonce that was accepted once is remembered until its expiry.
// When the memory is full of unexpired nonces, add() refuses (fail closed) instead of
// forgetting one — forgetting would make an already-used token valid again.

const crypto = require('crypto');

const MAX_TOKEN_LEN = 512;
const FIELD_RE = /^[A-Za-z0-9_-]{1,64}$/;

function toKey(secret) {
  const key = Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret ?? ''), 'utf8');
  if (key.length < 16) throw new Error('bot-guard: secret must be at least 16 bytes');
  return key;
}

function makeSigner(secret, kind) {
  const key = toKey(secret);
  if (!FIELD_RE.test(kind)) throw new Error('bot-guard: bad signer kind');

  function mac(fields) {
    return crypto.createHmac('sha256', key).update(`${kind}.${fields.join('.')}`).digest();
  }

  function sign(fields) {
    for (const f of fields) if (!FIELD_RE.test(String(f))) throw new Error('bot-guard: bad token field');
    const body = fields.map(String);
    return Buffer.from(`${body.join('.')}.${mac(body).toString('base64url')}`).toString('base64url');
  }

  /** The fields, or null when the token is malformed, has the wrong field count or a bad MAC. */
  function open(token, nFields) {
    if (typeof token !== 'string' || token === '' || token.length > MAX_TOKEN_LEN) return null;
    if (!/^[A-Za-z0-9_-]+$/.test(token)) return null;
    const parts = Buffer.from(token, 'base64url').toString('utf8').split('.');
    if (parts.length !== nFields + 1) return null;
    const fields = parts.slice(0, nFields);
    if (!fields.every(f => FIELD_RE.test(f))) return null;
    const given = Buffer.from(parts[nFields], 'base64url');
    const want = mac(fields);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;
    return fields;
  }

  return { sign, open };
}

function makeReplayMemory({ maxUsed = 100_000, now = Date.now } = {}) {
  const used = new Map();   // nonce → expiry ms

  function sweep(t = now()) {
    for (const [n, exp] of used) if (exp <= t) used.delete(n);
  }

  function has(nonce) {
    const exp = used.get(nonce);
    return exp !== undefined && exp > now();
  }

  /** Remember `nonce` until `exp`. false when it is already used or the memory is full. */
  function add(nonce, exp) {
    if (has(nonce)) return false;
    if (used.size >= maxUsed) {
      sweep();
      if (used.size >= maxUsed) return false;
    }
    used.set(nonce, exp);
    return true;
  }

  const timer = setInterval(() => sweep(), 60_000);
  timer.unref?.();

  return { has, add, sweep, get size() { return used.size; } };
}

/** Parse a decimal ms timestamp field; null unless it is a plain integer string. */
function msField(s) {
  return /^\d{1,16}$/.test(s) ? Number(s) : null;
}

module.exports = { makeSigner, makeReplayMemory, msField, MAX_TOKEN_LEN };
