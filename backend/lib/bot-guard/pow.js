'use strict';

// Self-hosted SHA-256 proof of work.
//
//   const pow = makePow({ bits: () => settings.powBits });
//   pow.issue()                → { token, bits, exp }
//   pow.verify(body)           → 'ok' | reason   (body.pow_token, body.pow_solution)
//
// The browser finds a decimal counter `solution` such that
//   sha256(token + ':' + solution)
// starts with at least `bits` zero bits (2^bits hashes expected), then posts both back.
//
// The token is stateless: base64url("<exp>.<bits>.<nonce>.<mac>"), HMAC-signed with a
// per-process random secret (lib/bot-guard/token.js). Because `bits` is inside the MAC,
// a client cannot lower its own difficulty; and a token issued before the operator
// raised the difficulty is refused at verify time ('weak'), so raising it takes effect
// at once instead of after every outstanding token has expired.
//
// Single use: an accepted nonce is remembered until its expiry, in the same bounded
// memory as lib/captcha.js (full → fail closed). A restart forgets the memory but also
// changes the secret, so no old token survives it.
//
// Reasons: missing | bad (malformed or tampered) | expired | weak (issued below the
// current difficulty) | wrong (hash misses the target) | replay | busy (memory full).

const crypto = require('crypto');
const { makeSigner, makeReplayMemory, msField } = require('./token');

const TTL_MS = 5 * 60_000;
const MIN_BITS = 8;
const MAX_BITS = 32;
const DEFAULT_BITS = 18;   // ~2^18 SHA-256 calls: about a second in a Web Worker on a mid phone

function clampBits(n) {
  const v = Math.floor(Number(n));
  if (!Number.isFinite(v)) return DEFAULT_BITS;
  return Math.min(MAX_BITS, Math.max(MIN_BITS, v));
}

/** Number of leading zero bits in a Buffer. */
function leadingZeroBits(buf) {
  let n = 0;
  for (const byte of buf) {
    if (byte === 0) { n += 8; continue; }
    return n + Math.clz32(byte) - 24;
  }
  return n;
}

function hashSolution(token, solution) {
  return crypto.createHash('sha256').update(`${token}:${solution}`).digest();
}

/** Normalise the posted solution to its decimal string, or null. */
function parseSolution(s) {
  if (typeof s === 'number') return Number.isSafeInteger(s) && s >= 0 ? String(s) : null;
  if (typeof s === 'string' && /^\d{1,16}$/.test(s)) return s;
  return null;
}

/** Brute-force solver (tests and tooling; the browser runs its own in a Web Worker). */
function solve(token, bits, limit = 2 ** 32) {
  for (let i = 0; i < limit; i++) {
    if (leadingZeroBits(hashSolution(token, i)) >= bits) return String(i);
  }
  return null;
}

function makePow({
  bits = DEFAULT_BITS,                 // number, or a function read on every issue/verify
  ttlMs = TTL_MS,
  maxUsed = 100_000,
  secret = crypto.randomBytes(32),
  now = Date.now,
} = {}) {
  const signer = makeSigner(secret, 'pow');
  const replay = makeReplayMemory({ maxUsed, now });
  const required = () => clampBits(typeof bits === 'function' ? bits() : bits);

  function issue() {
    const b = required();
    const exp = now() + ttlMs;
    const nonce = crypto.randomBytes(12).toString('base64url');
    return { token: signer.sign([exp, b, nonce]), bits: b, exp };
  }

  function verifyToken(token, solution) {
    if (token === undefined || token === null || token === '') return 'missing';
    if (solution === undefined || solution === null || solution === '') return 'missing';
    const fields = signer.open(token, 3);
    if (!fields) return 'bad';
    const [expStr, bitsStr, nonce] = fields;
    const exp = msField(expStr);
    const tokenBits = /^\d{1,2}$/.test(bitsStr) ? Number(bitsStr) : NaN;
    if (exp === null || !(tokenBits >= MIN_BITS && tokenBits <= MAX_BITS)) return 'bad';
    const t = now();
    if (exp <= t) return 'expired';
    if (exp > t + ttlMs) return 'bad';
    if (tokenBits < required()) return 'weak';

    const sol = parseSolution(solution);
    if (sol === null) return 'bad';
    if (leadingZeroBits(hashSolution(token, sol)) < tokenBits) return 'wrong';

    if (replay.has(nonce)) return 'replay';
    if (!replay.add(nonce, exp)) return 'busy';
    return 'ok';
  }

  // Provider interface (lib/bot-guard/index.js). `req` is unused: the work is the proof.
  async function verify(body) {
    return verifyToken(body?.pow_token, body?.pow_solution);
  }

  return { name: 'pow', ttlMs, issue, verify, verifyToken, required, replay };
}

module.exports = {
  makePow, solve, leadingZeroBits, hashSolution, clampBits,
  POW_TTL_MS: TTL_MS, MIN_BITS, MAX_BITS, DEFAULT_BITS,
};
