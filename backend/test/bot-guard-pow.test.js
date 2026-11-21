'use strict';

// lib/bot-guard/pow.js — stateless proof-of-work token: expiry, difficulty, tampering, replay.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { makePow, solve, leadingZeroBits, hashSolution, clampBits, MIN_BITS } = require('../lib/bot-guard/pow');

function clock(start = 1_800_000_000_000) {
  const c = { t: start, now: () => c.t };
  return c;
}

/** Rewrite one field of a token and keep its old MAC (what a tamperer can do without the secret). */
function tamper(token, index, value) {
  const parts = Buffer.from(token, 'base64url').toString('utf8').split('.');
  parts[index] = String(value);
  return Buffer.from(parts.join('.')).toString('base64url');
}

describe('pow helpers', () => {
  test('leadingZeroBits counts bits, not bytes', () => {
    assert.equal(leadingZeroBits(Buffer.from([0xff])), 0);
    assert.equal(leadingZeroBits(Buffer.from([0x01])), 7);
    assert.equal(leadingZeroBits(Buffer.from([0x00, 0x80])), 8);
    assert.equal(leadingZeroBits(Buffer.from([0x00, 0x0f])), 12);
    assert.equal(leadingZeroBits(Buffer.from([0, 0])), 16);
  });

  test('clampBits keeps the difficulty inside 8..32 and defaults garbage', () => {
    assert.equal(clampBits(1), MIN_BITS);
    assert.equal(clampBits(99), 32);
    assert.equal(clampBits(16.9), 16);
    assert.equal(clampBits('x'), 18);
  });
});

describe('pow provider', () => {
  test('issue → solve → verify is ok, and the hash really meets the target', async () => {
    const pow = makePow({ bits: 8 });
    const ch = pow.issue();
    assert.equal(ch.bits, 8);
    const sol = solve(ch.token, ch.bits);
    assert.ok(leadingZeroBits(hashSolution(ch.token, sol)) >= 8);
    assert.equal(await pow.verify({ pow_token: ch.token, pow_solution: sol }), 'ok');
  });

  test('a solved token is single use (replay)', () => {
    const pow = makePow({ bits: 8 });
    const ch = pow.issue();
    const sol = solve(ch.token, 8);
    assert.equal(pow.verifyToken(ch.token, sol), 'ok');
    assert.equal(pow.verifyToken(ch.token, sol), 'replay');
    // Another valid solution to the same token is still the same token.
    let other = Number(sol) + 1;
    while (leadingZeroBits(hashSolution(ch.token, other)) < 8) other++;
    assert.equal(pow.verifyToken(ch.token, String(other)), 'replay');
  });

  test('a token is refused at and after its expiry', () => {
    const c = clock();
    const pow = makePow({ bits: 8, ttlMs: 60_000, now: c.now });
    const ch = pow.issue();
    const sol = solve(ch.token, 8);
    c.t += 60_000;
    assert.equal(pow.verifyToken(ch.token, sol), 'expired');
  });

  test('raising the difficulty refuses tokens issued below it (weak)', () => {
    let bits = 8;
    const pow = makePow({ bits: () => bits });
    const ch = pow.issue();
    const sol = solve(ch.token, 8);
    bits = 10;
    assert.equal(pow.verifyToken(ch.token, sol), 'weak');
    bits = 8;
    assert.equal(pow.verifyToken(ch.token, sol), 'ok');
  });

  test('a solution that misses the token\'s own difficulty is wrong', () => {
    const pow = makePow({ bits: 12 });
    const ch = pow.issue();
    let s = 0;
    for (;; s++) {   // meets 8 bits but not 12
      const z = leadingZeroBits(hashSolution(ch.token, s));
      if (z >= 8 && z < 12) break;
    }
    assert.equal(pow.verifyToken(ch.token, String(s)), 'wrong');
  });

  test('tampering with bits, expiry or nonce breaks the MAC', () => {
    const c = clock();
    const pow = makePow({ bits: 12, now: c.now });
    const ch = pow.issue();
    const lowered = tamper(ch.token, 1, 8);   // claim an easier difficulty
    assert.equal(pow.verifyToken(lowered, solve(lowered, 8)), 'bad');
    assert.equal(pow.verifyToken(tamper(ch.token, 0, ch.exp + 1), '1'), 'bad');
    assert.equal(pow.verifyToken(tamper(ch.token, 2, 'AAAAAAAAAAAAAAAA'), '1'), 'bad');
  });

  test('a token from another process (another secret) is bad', () => {
    const a = makePow({ bits: 8 });
    const b = makePow({ bits: 8 });
    const ch = a.issue();
    assert.equal(b.verifyToken(ch.token, solve(ch.token, 8)), 'bad');
  });

  test('missing and malformed input', () => {
    const pow = makePow({ bits: 8 });
    const ch = pow.issue();
    assert.equal(pow.verifyToken('', '1'), 'missing');
    assert.equal(pow.verifyToken(ch.token, undefined), 'missing');
    assert.equal(pow.verifyToken(ch.token, ''), 'missing');
    assert.equal(pow.verifyToken('not a token!', '1'), 'bad');
    assert.equal(pow.verifyToken('x'.repeat(600), '1'), 'bad');
    assert.equal(pow.verifyToken({}, '1'), 'bad');
    assert.equal(pow.verifyToken(ch.token, '-1'), 'bad');
    assert.equal(pow.verifyToken(ch.token, '1e3'), 'bad');
    assert.equal(pow.verifyToken(ch.token, '1'.repeat(17)), 'bad');
  });

  test('a numeric solution is accepted as its decimal string', () => {
    const pow = makePow({ bits: 8 });
    const ch = pow.issue();
    assert.equal(pow.verifyToken(ch.token, Number(solve(ch.token, 8))), 'ok');
  });

  test('the replay memory fails closed when full of unexpired nonces', () => {
    const c = clock();
    const pow = makePow({ bits: 8, maxUsed: 1, ttlMs: 60_000, now: c.now });
    const a = pow.issue();
    const b = pow.issue();
    assert.equal(pow.verifyToken(a.token, solve(a.token, 8)), 'ok');
    const solB = solve(b.token, 8);
    assert.equal(pow.verifyToken(b.token, solB), 'busy');
    c.t += 30_000;   // a's nonce still unexpired
    assert.equal(pow.verifyToken(b.token, solB), 'busy');
    const d = pow.issue();
    c.t += 30_000;   // a's nonce has expired → swept, room again
    assert.equal(pow.verifyToken(d.token, solve(d.token, 8)), 'ok');
  });
});
