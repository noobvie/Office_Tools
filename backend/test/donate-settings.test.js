'use strict';

// The donate-page wallet: lib/donate-settings.js validation, the admin PUT /settings/donate,
// and the public GET /api/donate that pages/donate.html reads.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { setupAdmin, OK_IP } = require('./helpers/admin-harness');
const { validateDonate, KEY } = require('../lib/donate-settings');

const A1 = 'grin16fevn3sr48j8hp863qxknvhtuxc9geg8fpvlz0v9f3fgatzu5fasvz609j';
const A2 = 'grin1' + 'q'.repeat(58);

describe('validateDonate', () => {
  test('accepts a list with a valid active index and normalises case and spaces', () => {
    const r = validateDonate({ wallets: [{ label: ' Main ', address: ` ${A1.toUpperCase()} ` }, { label: 'Spare', address: A2 }], active: 1 });
    assert.deepEqual(r, { ok: true, value: { wallets: [{ label: 'Main', address: A1 }, { label: 'Spare', address: A2 }], active: 1 } });
  });
  test('an empty list is valid (the page falls back to js/config.js)', () => {
    assert.deepEqual(validateDonate({ wallets: [], active: 5 }), { ok: true, value: { wallets: [], active: 0 } });
  });
  test('refuses bad addresses, testnet, duplicates, missing labels and a bad active index', () => {
    for (const bad of [
      { wallets: [{ label: 'x', address: 'grin1short' }], active: 0 },
      { wallets: [{ label: 'x', address: 't' + A1 }], active: 0 },
      { wallets: [{ label: 'x', address: A1.slice(0, -1) + 'b' }], active: 0 },
      { wallets: [{ label: 'x', address: A1 }, { label: 'y', address: A1 }], active: 0 },
      { wallets: [{ label: '', address: A1 }], active: 0 },
      { wallets: [{ label: 'x'.repeat(41), address: A1 }], active: 0 },
      { wallets: [{ label: 'x', address: A1 }], active: 1 },
      { wallets: [{ label: 'x', address: A1 }] },
      { wallets: Array.from({ length: 11 }, (_, i) => ({ label: `w${i}`, address: A1 })), active: 0 },
      null, [], { wallets: 'nope' },
    ]) assert.equal(validateDonate(bad).ok, false, JSON.stringify(bad));
  });
});

describe('donate wallet routes', () => {
  let ctx;
  before(async () => { ctx = await setupAdmin(); });
  after(async () => { await ctx.close(); });

  test('nothing saved: the admin sees an empty list and the public answer is null', async () => {
    const g = await ctx.req('GET', '/settings');
    assert.deepEqual(g.json.donate, { wallets: [], active: 0, maxWallets: 10 });
    const p = await ctx.pub('GET', '/api/donate');
    assert.equal(p.status, 200);
    assert.deepEqual(p.json, { address: null, label: null });
  });

  test('a save is audited and switches what the public route serves', async () => {
    const r = await ctx.req('PUT', '/settings/donate', { body: { wallets: [{ label: 'Main', address: A1 }, { label: 'Spare', address: A2 }], active: 0 } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.donate.active, 0);
    assert.deepEqual((await ctx.pub('GET', '/api/donate')).json, { address: A1, label: 'Main' });

    assert.equal((await ctx.req('PUT', '/settings/donate', { body: { wallets: r.json.donate.wallets, active: 1 } })).status, 200);
    assert.deepEqual((await ctx.pub('GET', '/api/donate')).json, { address: A2, label: 'Spare' });

    const a = ctx.db.prepare("SELECT * FROM admin_audit WHERE action = 'settings.donate' ORDER BY id").all();
    assert.equal(a.length, 2);
    assert.equal(JSON.parse(a[1].before_json).active, 0);
    assert.equal(JSON.parse(a[1].after_json).active, 1);
    assert.equal(a[1].ip, OK_IP);
  });

  test('an invalid save is refused and changes nothing', async () => {
    const r = await ctx.req('PUT', '/settings/donate', { body: { wallets: [{ label: 'Bad', address: 'grin1nope' }], active: 0 } });
    assert.equal(r.status, 400);
    assert.ok(Array.isArray(r.json.errors) && r.json.errors.length);
    assert.deepEqual((await ctx.pub('GET', '/api/donate')).json, { address: A2, label: 'Spare' });
  });

  test('a hand-broken row reads as no wallet, never as a malformed address', async () => {
    ctx.db.prepare('UPDATE admin_settings SET value_json = ? WHERE key = ?').run(JSON.stringify({ wallets: [{ label: 'x', address: '<script>' }], active: 0 }), KEY);
    assert.deepEqual((await ctx.pub('GET', '/api/donate')).json, { address: null, label: null });
  });

  test('the admin route needs a session', async () => {
    const r = await ctx.req('PUT', '/settings/donate', { cookie: null, body: { wallets: [], active: 0 } });
    assert.notEqual(r.status, 200);
  });
});
