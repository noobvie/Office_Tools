'use strict';

// lib/keyed-hash.js — voter and ban keys: HMAC over rateKey(ip), never the raw address.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { makeKeyedHash } = require('../lib/keyed-hash');

const SECRET = 'a'.repeat(64);

describe('keyed-hash', () => {
  test('a short or missing secret is refused', () => {
    assert.throws(() => makeKeyedHash(), /at least 32 bytes/);
    assert.throws(() => makeKeyedHash('short'), /at least 32 bytes/);
    assert.throws(() => makeKeyedHash(Buffer.alloc(31)), /at least 32 bytes/);
    assert.doesNotThrow(() => makeKeyedHash(crypto.randomBytes(32)));
  });

  test('voterKey is HMAC-SHA256(secret, tool + ":" + rateKey(ip)) in hex', () => {
    const kh = makeKeyedHash(SECRET);
    const want = crypto.createHmac('sha256', SECRET).update('word-counter:203.0.113.7').digest('hex');
    assert.equal(kh.voterKey('word-counter', '203.0.113.7'), want);
    assert.match(kh.voterKey('word-counter', '203.0.113.7'), /^[0-9a-f]{64}$/);
  });

  test('banKey is HMAC-SHA256(secret, rateKey(ip)) and differs from every voterKey', () => {
    const kh = makeKeyedHash(SECRET);
    const want = crypto.createHmac('sha256', SECRET).update('203.0.113.7').digest('hex');
    assert.equal(kh.banKey('203.0.113.7'), want);
    assert.notEqual(kh.banKey('203.0.113.7'), kh.voterKey('word-counter', '203.0.113.7'));
  });

  test('IPv6 addresses inside one /64 share a key; another /64 does not', () => {
    const kh = makeKeyedHash(SECRET);
    const a = kh.voterKey('qr-code', '2001:db8:1:2::1');
    assert.equal(kh.voterKey('qr-code', '2001:db8:1:2:ffff:eeee:dddd:cccc'), a);
    assert.notEqual(kh.voterKey('qr-code', '2001:db8:1:3::1'), a);
    assert.equal(kh.banKey('2001:db8:1:2::1'), kh.banKey('2001:db8:1:2:aaaa::9'));
  });

  test('IPv4-mapped IPv6 hashes as the IPv4 address', () => {
    const kh = makeKeyedHash(SECRET);
    assert.equal(kh.banKey('::ffff:198.51.100.4'), kh.banKey('198.51.100.4'));
  });

  test('different tools and different secrets give different keys', () => {
    const kh = makeKeyedHash(SECRET);
    assert.notEqual(kh.voterKey('a', '1.2.3.4'), kh.voterKey('b', '1.2.3.4'));
    assert.notEqual(makeKeyedHash('b'.repeat(64)).banKey('1.2.3.4'), kh.banKey('1.2.3.4'));
  });

  test('a non-IP or a malformed tool id throws instead of sharing a placeholder key', () => {
    const kh = makeKeyedHash(SECRET);
    for (const bad of ['', 'unknown', 'localhost', undefined, null, '1.2.3']) {
      assert.throws(() => kh.banKey(bad), /not an IP/);
    }
    for (const bad of ['', 'Word', 'a:b', 'x'.repeat(65), 7]) {
      assert.throws(() => kh.voterKey(bad, '1.2.3.4'), /bad tool id/);
    }
  });

  test('the secret Buffer is copied, so later mutation by the caller changes nothing', () => {
    const buf = Buffer.alloc(32, 7);
    const kh = makeKeyedHash(buf);
    const before = kh.banKey('1.2.3.4');
    buf.fill(0);
    assert.equal(kh.banKey('1.2.3.4'), before);
  });

  test('netKey names the network: an IPv4 /24 or an IPv6 /48, namespaced away from banKey', () => {
    const kh = makeKeyedHash(SECRET);
    assert.equal(kh.netKey('203.0.113.1'), kh.netKey('203.0.113.250'));
    assert.notEqual(kh.netKey('203.0.113.1'), kh.netKey('203.0.114.1'));
    assert.equal(kh.netKey('2001:db8:abcd:1::1'), kh.netKey('2001:db8:abcd:ffff:1:2:3:4'));      // 65,536 /64s, one key
    assert.notEqual(kh.netKey('2001:db8:abcd:1::1'), kh.netKey('2001:db8:abce:1::1'));
    assert.equal(kh.netKey('::ffff:203.0.113.9'), kh.netKey('203.0.113.77'));
    assert.match(kh.netKey('203.0.113.1'), /^[0-9a-f]{64}$/);
    assert.notEqual(kh.netKey('203.0.113.1'), kh.banKey('203.0.113.1'));
    assert.equal(kh.netKey('203.0.113.1'), crypto.createHmac('sha256', SECRET).update('net:203.0.113.0/24').digest('hex'));
    assert.throws(() => kh.netKey('nope'), /not an IP/);
  });
});
