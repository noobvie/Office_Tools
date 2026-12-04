'use strict';

// admin/lib/settings.js — gate lists stored normalised, fail-closed reads, Turnstile
// refused without keys, PoW difficulty clamped.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../db/schema');
const { makeSettings, KEYS, POW_BITS_MAX } = require('../admin/lib/settings');

function setup(opts) {
  const db = new DatabaseSync(':memory:');
  schema.migrate(db);
  return { db, s: makeSettings(db, opts) };
}

describe('admin settings', () => {
  test('gate lists: empty by default, stored normalised, nothing written on a bad entry', () => {
    const { s } = setup();
    assert.deepEqual(s.gateLists(), { allowCidrs: [], allowCountries: [] });
    const r = s.setGateLists({ allowCidrs: ['203.0.113.7', '2001:db8::/48'], allowCountries: ['vn', 'VN', 'de'] });
    assert.equal(r.ok, true);
    assert.deepEqual(s.gateLists(), { allowCidrs: ['203.0.113.7/32', '2001:db8::/48'], allowCountries: ['VN', 'DE'] });
    const bad = s.setGateLists({ allowCidrs: ['203.0.113.0/24', 'nope'], allowCountries: [] });
    assert.equal(bad.ok, false);
    assert.deepEqual(s.gateLists().allowCidrs, ['203.0.113.7/32', '2001:db8::/48'], 'unchanged');
    assert.equal(s.addCidr('198.51.100.0/24').ok, true);
    assert.equal(s.gateLists().allowCidrs.length, 3);
  });

  test('a wide CIDR is refused by the settings and saved only with allowWide', () => {
    const { s } = setup();
    assert.equal(s.addCidr('10.0.0.0/8').ok, false);
    assert.equal(s.setGateLists({ allowCidrs: ['2001:db8::/16'], allowCountries: [] }).ok, false);
    assert.deepEqual(s.gateLists().allowCidrs, []);
    assert.equal(s.addCidr('10.0.0.0/8', { allowWide: true }).ok, true);
    assert.deepEqual(s.gateLists().allowCidrs, ['10.0.0.0/8']);
  });

  test('a corrupt gate row reads as two empty lists (deny everyone)', () => {
    const { db, s } = setup();
    db.prepare("INSERT INTO admin_settings (key, value_json) VALUES ('gate', '{not json')").run();
    assert.deepEqual(s.gateLists(), { allowCidrs: [], allowCountries: [] });
  });

  test('bot provider: pow by default, turnstile refused without keys, unknown names refused', () => {
    const { s } = setup();
    assert.equal(s.botProvider('login'), 'pow');
    assert.equal(s.setBotProvider('login', 'turnstile').ok, false);
    assert.equal(s.setBotProvider('login', 'none').ok, false);
    assert.equal(s.setBotProvider('nowhere', 'pow').ok, false);
    assert.equal(s.setBotProvider('reviews', 'captcha').ok, true);
    assert.equal(s.botProvider('reviews'), 'captcha');
    assert.equal(s.botProvider('login'), 'pow');
    const withKeys = setup({ turnstileConfigured: true }).s;
    assert.equal(withKeys.setBotProvider('login', 'turnstile').ok, true);
    assert.equal(withKeys.botProvider('login'), 'turnstile');
  });

  test('PoW difficulty is clamped to 8..POW_BITS_MAX (24), on write and on read', () => {
    const { s } = setup();
    assert.equal(POW_BITS_MAX, 24);
    assert.equal(s.powBits(), 18);
    assert.equal(s.setPowBits(2), 8);
    assert.equal(s.setPowBits(99), 24);
    assert.equal(s.setPowBits(32), 24);
    assert.equal(s.powBits(), 24);
    s.write(KEYS.powBits, 32);           // a row written by older code or by hand
    assert.equal(s.powBits(), 24);
  });

  test('resetLoginBotCheck puts the login back on pow at the default bits, other surfaces untouched', () => {
    const { s } = setup({ turnstileConfigured: true });
    s.setBotProvider('login', 'turnstile');
    s.setBotProvider('reviews', 'captcha');
    s.setPowBits(24);
    const r = s.resetLoginBotCheck();
    assert.deepEqual(r, { before: { provider: 'turnstile', powBits: 24 }, after: { provider: 'pow', powBits: 18 } });
    assert.equal(s.botProvider('login'), 'pow');
    assert.equal(s.botProvider('reviews'), 'captcha');
    assert.equal(s.powBits(), 18);
  });
});
