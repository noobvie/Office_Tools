'use strict';

// admin/lib/gate.js — CIDR list always allows, else the country list; unknown fails closed.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const gate = require('../admin/lib/gate');

const S = (allowCidrs = [], allowCountries = []) => ({ allowCidrs, allowCountries });

describe('admin gate', () => {
  test('empty lists deny everyone, whatever the country', () => {
    assert.equal(gate.decide('203.0.113.7', 'VN', S()), 'deny');
    assert.equal(gate.decide('203.0.113.7', 'VN', {}), 'deny');
    assert.equal(gate.decide('203.0.113.7', 'VN', undefined), 'deny');
  });

  test('IPv4 CIDR and bare address entries allow regardless of country', () => {
    const s = S(['198.51.100.0/24', '203.0.113.7'], []);
    assert.deepEqual(gate.explain('198.51.100.200', '', s), { allow: true, via: 'cidr' });
    assert.equal(gate.decide('203.0.113.7', 'XX', s), 'allow');
    assert.equal(gate.decide('203.0.113.8', '', s), 'deny');
    assert.equal(gate.decide('198.51.101.1', '', s), 'deny');
  });

  test('an IPv6 /64 entry covers its /64 and nothing next to it', () => {
    const s = S(['2001:db8:1:2::/64']);
    assert.equal(gate.decide('2001:db8:1:2::1', '', s), 'allow');
    assert.equal(gate.decide('2001:db8:1:2:ffff:ffff:ffff:ffff', '', s), 'allow');
    assert.equal(gate.decide('2001:db8:1:3::1', '', s), 'deny');
    assert.equal(gate.decide('2001:db8:1:1:ffff:ffff:ffff:ffff', '', s), 'deny');
  });

  test('an IPv4-mapped IPv6 client matches an IPv4 entry (dotted and hex forms)', () => {
    const s = S(['10.20.0.0/16']);
    assert.equal(gate.decide('::ffff:10.20.3.4', '', s), 'allow');
    assert.equal(gate.decide('::FFFF:10.20.3.4', '', s), 'allow');
    assert.equal(gate.decide('::ffff:a14:304', '', s), 'allow');    // 10.20.3.4
    assert.equal(gate.decide('::ffff:10.21.3.4', '', s), 'deny');
  });

  test('a mapped-IPv4 entry is treated as the IPv4 subnet', () => {
    assert.deepEqual(gate.parseCidr('::ffff:10.0.0.0/104'), { address: '10.0.0.0', prefix: 8, family: 'ipv4' });
    assert.equal(gate.decide('10.9.9.9', '', S(['::ffff:10.0.0.0/104'])), 'allow');
    assert.equal(gate.parseCidr('::ffff:10.0.0.0/64'), null);
  });

  test('country list: allowed only when listed; codes compared case-insensitively', () => {
    const s = S([], ['vn', 'De']);
    assert.deepEqual(gate.explain('203.0.113.7', 'VN', s), { allow: true, via: 'country' });
    assert.equal(gate.decide('203.0.113.7', 'vn', s), 'allow');
    assert.equal(gate.decide('203.0.113.7', ' de ', s), 'allow');
    assert.equal(gate.decide('203.0.113.7', 'FR', s), 'deny');
  });

  test('an unknown, empty or malformed country fails closed (only the CIDR list can pass)', () => {
    const s = S([], ['VN', 'XX']);
    for (const c of ['', undefined, null, 'XX', 'xx', 'VNM', 'V', '../', 42, ['VN']]) {
      assert.equal(gate.decide('203.0.113.7', c, s), 'deny', String(c));
    }
    assert.equal(gate.decide('203.0.113.7', '', S(['203.0.113.0/24'], ['VN'])), 'allow');
  });

  test('an unparsable source address is denied even with a matching country', () => {
    const s = S(['0.0.0.1/32'], ['VN']);
    for (const ip of ['', undefined, 'unknown', '1.2.3', 'example.com']) {
      assert.equal(gate.decide(ip, 'VN', s), 'deny', String(ip));
    }
  });

  test('invalid list entries are skipped (fail closed), a /0 is never an allow', () => {
    const s = S(['0.0.0.0/0', '::/0', 'not-an-ip', '10.0.0.0/33', '1.2.3.4/abc', 7]);
    assert.equal(gate.decide('8.8.8.8', '', s), 'deny');
    assert.equal(gate.decide('2001:db8::1', '', s), 'deny');
    assert.equal(gate.parseCidr('0.0.0.0/0'), null);
    assert.equal(gate.parseCidr('10.0.0.0/33'), null);
    assert.equal(gate.parseCidr('2001:db8::/129'), null);
  });

  test('the compiled list follows the content, even when an array is edited in place', () => {
    const s = S(['198.51.100.0/24']);
    assert.equal(gate.decide('203.0.113.7', '', s), 'deny');
    s.allowCidrs.push('203.0.113.0/24');
    assert.equal(gate.decide('203.0.113.7', '', s), 'allow');
  });

  test('validateGateSettings normalises, de-duplicates and reports bad entries', () => {
    const ok = gate.validateGateSettings({ allowCidrs: ['10.0.0.0/16', ' 10.0.0.0/16 ', '2001:db8::1'], allowCountries: ['vn', 'VN', 'de'] });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.value, { allowCidrs: ['10.0.0.0/16', '2001:db8::1/128'], allowCountries: ['VN', 'DE'] });
    const bad = gate.validateGateSettings({ allowCidrs: ['0.0.0.0/0', 'x'], allowCountries: ['XX', 'USA'] });
    assert.equal(bad.ok, false);
    assert.equal(bad.errors.length, 4);
    assert.equal(gate.validateGateSettings({ allowCidrs: 'x' }).ok, false);
  });

  test('a saved entry may not be wider than IPv4 /16 or IPv6 /32 unless forced', () => {
    const v = (cidrs, opts) => gate.validateGateSettings({ allowCidrs: cidrs }, opts);
    for (const narrow of ['10.0.0.0/16', '10.0.0.0/17', '203.0.113.7', '2001:db8::/32', '2001:db8:1::/48', '2001:db8::1']) {
      assert.equal(v([narrow]).ok, true, narrow);
    }
    for (const wide of ['10.0.0.0/15', '10.0.0.0/8', '0.0.0.0/1', '128.0.0.0/1', '2001:db8::/31', '::/1', '8000::/1', '::ffff:10.0.0.0/104']) {
      const r = v([wide]);
      assert.equal(r.ok, false, wide);
      assert.match(r.errors[0], /is wider than a \/(16|32)/, wide);
      assert.deepEqual(r.value.allowCidrs, [], `${wide} is not kept`);
    }
    // One wide entry refuses the whole save (nothing half-applied), and the caller can force it.
    assert.equal(v(['203.0.113.0/24', '10.0.0.0/8']).ok, false);
    const forced = v(['203.0.113.0/24', '10.0.0.0/8', '::/1'], { allowWide: true });
    assert.equal(forced.ok, true);
    assert.deepEqual(forced.value.allowCidrs, ['203.0.113.0/24', '10.0.0.0/8', '::/1']);
    assert.equal(v(['0.0.0.0/0'], { allowWide: true }).ok, false, 'allow-all is still refused when forced');
    // A stored wide entry keeps working (the gate only judges what is being saved).
    assert.equal(gate.decide('10.9.9.9', '', { allowCidrs: ['10.0.0.0/8'], allowCountries: [] }), 'allow');
  });

  test('normalizeCountry', () => {
    assert.equal(gate.normalizeCountry('vn'), 'VN');
    assert.equal(gate.normalizeCountry('T1'), 'T1');
    assert.equal(gate.normalizeCountry('XX'), '');
    assert.equal(gate.normalizeCountry('vnm'), '');
  });
});
