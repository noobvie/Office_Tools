'use strict';

// The bot-check and network-gate settings routes (routes/settings.js) against the real admin app.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { setupAdmin, OK_IP } = require('./helpers/admin-harness');
const { POW_BITS_MAX } = require('../lib/bot-guard/settings-read');

const audits = (ctx, action) => ctx.db.prepare('SELECT * FROM admin_audit WHERE action = ? ORDER BY id').all(action);
const turnstileStub = { name: 'turnstile', issue: () => ({ siteKey: 'site-key-not-secret' }), verify: async () => 'ok' };

describe('admin settings routes (bot check)', () => {
  let ctx;
  before(async () => { ctx = await setupAdmin({ turnstile: turnstileStub }); });
  after(async () => { await ctx.close(); });

  const putBot = body => ctx.req('PUT', '/settings/bot', { body });

  test('the page data: three surfaces (feedback included), the difficulty range, whether Turnstile is set, and how this request got in', async () => {
    const r = await ctx.req('GET', '/settings');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.bot.surfaces.map(s => [s.name, s.provider, s.fixed, s.providers]), [
      ['login', 'pow', false, ['pow', 'turnstile']],
      ['reviews', 'pow', false, ['pow', 'turnstile']],
      ['feedback', 'pow', false, ['pow', 'turnstile']],
    ]);
    assert.deepEqual(r.json.bot.powBits, { value: 8, min: 8, max: POW_BITS_MAX, default: 18 });
    assert.deepEqual(r.json.bot.turnstile, { configured: true });
    assert.deepEqual(r.json.you, { ip: OK_IP, country: '', via: 'cidr' });
    assert.deepEqual(r.json.gate.allowCidrs, ['203.0.113.0/24']);
    assert.deepEqual(r.json.gate.minPrefix, { ipv4: 16, ipv6: 32 });
    assert.ok(!/secret|siteKey|site-key/i.test(r.text), 'no key material in the settings answer');
  });

  test('a provider change is stored, audited and live: the public challenge and the sign-in challenge follow it', async () => {
    const r = await putBot({ providers: { reviews: 'turnstile' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.bot.surfaces.find(s => s.name === 'reviews').provider, 'turnstile');
    assert.equal((await ctx.pub('GET', '/api/bot/challenge?surface=reviews')).json.provider, 'turnstile');
    const a = audits(ctx, 'settings.bot').at(-1);
    assert.deepEqual([JSON.parse(a.before_json).providers.reviews, JSON.parse(a.after_json).providers.reviews, a.ip], ['pow', 'turnstile', OK_IP]);

    const w = await putBot({ providers: { login: 'turnstile' } });
    assert.equal(w.status, 200);
    assert.equal(w.json.warnings.length, 1);
    assert.match(w.json.warnings[0], /Turnstile/);
    assert.equal((await ctx.req('GET', '/auth/challenge', { cookie: null })).json.provider, 'turnstile');
    const fb = await putBot({ providers: { feedback: 'turnstile' } });
    assert.equal(fb.status, 200, fb.text);
    assert.equal((await ctx.pub('GET', '/api/bot/challenge?surface=feedback')).json.provider, 'turnstile', 'the feedback form follows the admin choice');
    assert.equal((await ctx.pub('GET', '/api/bot/challenge?surface=reviews')).json.provider, 'turnstile');
    assert.equal((await putBot({ providers: { login: 'pow', reviews: 'pow', feedback: 'pow' } })).status, 200);
    assert.equal((await ctx.pub('GET', '/api/bot/challenge?surface=feedback')).json.provider, 'pow');
    assert.equal((await ctx.req('GET', '/auth/challenge', { cookie: null })).json.provider, 'pow');
  });

  test('what a surface cannot run is refused, with the stored value untouched', async () => {
    const before = ctx.db.prepare('SELECT COUNT(*) AS n FROM admin_audit').get().n;
    const cases = [
      [{ providers: { feedback: 'captcha' } }, 'bad_provider'],     // the feedback form uses the guard now, with no a+b provider
      [{ providers: { nope: 'pow' } }, 'unknown_surface'],
      [{ providers: { login: 'captcha' } }, 'bad_provider'],        // the admin server has no captcha provider
      [{ providers: { reviews: 'captcha' } }, 'bad_provider'],      // its challenge carries its own answer
      [{ providers: { reviews: 'carrier-pigeon' } }, 'bad_provider'],
      [{ providers: [] }, 'bad_request'],
      [{ providers: 'pow' }, 'bad_request'],
      [{}, 'bad_request'],
      [{ powBits: 7 }, 'bad_pow_bits'],
      [{ powBits: POW_BITS_MAX + 1 }, 'bad_pow_bits'],
      [{ powBits: 17.5 }, 'bad_pow_bits'],
      [{ powBits: '18' }, 'bad_pow_bits'],
      [{ providers: { reviews: 'turnstile' }, powBits: 99 }, 'bad_pow_bits'],   // all or nothing
    ];
    for (const [body, error] of cases) {
      const r = await putBot(body);
      assert.deepEqual([r.status, r.json.error], [400, error], JSON.stringify(body));
    }
    assert.equal(ctx.settings.botProvider('reviews'), 'pow');
    assert.equal(ctx.settings.powBits(), 8);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM admin_audit').get().n, before);
  });

  test('difficulty: bounds inclusive, stored, and the guard issues it at once; the cap is the settings cap', async () => {
    assert.equal((await putBot({ powBits: POW_BITS_MAX })).json.bot.powBits.value, POW_BITS_MAX);
    assert.equal((await ctx.pub('GET', '/api/bot/challenge?surface=reviews')).json.challenge.bits, POW_BITS_MAX);
    const w = await putBot({ powBits: 21 });
    assert.match(w.json.warnings[0], /21 bits/);
    assert.equal((await putBot({ powBits: 8 })).json.bot.powBits.value, 8);
    assert.equal((await ctx.pub('GET', '/api/bot/challenge?surface=reviews')).json.challenge.bits, 8);
    assert.equal(audits(ctx, 'settings.bot').at(-1).target, 'bot-guard');
  });
});

describe('a captcha setting stored before it was withdrawn', () => {
  let ctx;
  before(async () => { ctx = await setupAdmin(); });
  after(async () => { await ctx.close(); });

  test('the page shows what the guard runs (pow), and the public challenge is pow', async () => {
    ctx.db.prepare("INSERT INTO admin_settings (key, value_json) VALUES ('bot_providers', ?)").run(JSON.stringify({ reviews: 'captcha', login: 'captcha' }));
    const r = await ctx.req('GET', '/settings');
    assert.deepEqual(r.json.bot.surfaces.map(s => [s.name, s.provider]), [['login', 'pow'], ['reviews', 'pow'], ['feedback', 'pow']]);
    const c = (await ctx.pub('GET', '/api/bot/challenge?surface=reviews')).json;
    assert.deepEqual([c.provider, c.challenge.a], ['pow', undefined], 'no challenge carries its own answer');
  });
});

describe('admin settings routes (network gate)', () => {
  let ctx;
  before(async () => { ctx = await setupAdmin(); });
  after(async () => { await ctx.close(); });

  const putGate = (body, o = {}) => ctx.req('PUT', '/settings/gate', { body, ...o });
  const lists = () => ctx.settings.gateLists();

  test('lists are validated, normalised, stored and audited', async () => {
    const r = await putGate({ allowCidrs: ['203.0.113.0/24', '198.51.100.9', '203.0.113.0/24'], allowCountries: ['vn', 'US', 'vn'] });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.gate.allowCidrs, ['203.0.113.0/24', '198.51.100.9/32']);
    assert.deepEqual(r.json.gate.allowCountries, ['VN', 'US']);
    assert.deepEqual(lists(), { allowCidrs: ['203.0.113.0/24', '198.51.100.9/32'], allowCountries: ['VN', 'US'] });
    const a = audits(ctx, 'settings.gate').at(-1);
    assert.deepEqual(JSON.parse(a.before_json), { allowCidrs: ['203.0.113.0/24'], allowCountries: [] });
    assert.deepEqual(JSON.parse(a.after_json).allowCountries, ['VN', 'US']);
  });

  test('a change that would not admit this very request is refused and nothing is stored', async () => {
    const before = lists();
    for (const body of [
      { allowCidrs: [], allowCountries: [] },
      { allowCidrs: ['192.0.2.0/24'], allowCountries: [] },
      { allowCidrs: ['192.0.2.0/24'], allowCountries: ['VN'] },        // the country is not this request's
    ]) {
      const r = await putGate(body);
      assert.deepEqual([r.status, r.json.error], [400, 'would_lock_out'], JSON.stringify(body));
      assert.ok(r.json.detail.includes(OK_IP));
    }
    assert.deepEqual(lists(), before);
  });

  test('a request admitted by country can keep its country, and losing the trusted network is warned about', async () => {
    const r = await putGate({ allowCidrs: [], allowCountries: ['VN'] }, { headers: { 'x-ot-country': 'vn' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.you.via, 'country');
    assert.ok(r.json.warnings.some(w => /country only/.test(w)));
    assert.ok(r.json.warnings.some(w => /No trusted network/.test(w)));
    assert.deepEqual(lists(), { allowCidrs: [], allowCountries: ['VN'] });
    ctx.settings.setGateLists({ allowCidrs: ['203.0.113.0/24'], allowCountries: [] });   // as the break-glass CLI would
  });

  test('a prefix wider than the minimum never gets in through the web, whatever the body says', async () => {
    const before = lists();
    for (const cidr of ['203.0.0.0/8', '203.0.0.0/15', '0.0.0.0/0', '2001:db8::/16']) {
      const r = await putGate({ allowCidrs: [cidr, '203.0.113.0/24'], allowCountries: [], allowWide: true, force: true });
      assert.deepEqual([r.status, r.json.error], [400, 'invalid'], cidr);
      assert.match(r.json.detail, /wider than a|not a valid/);
    }
    assert.deepEqual(lists(), before);
    const ok = await putGate({ allowCidrs: ['203.0.0.0/16'], allowCountries: [] });
    assert.equal(ok.status, 200, 'the minimum itself is fine');
    ctx.settings.setGateLists(before);
  });

  test('bad shapes and bad entries are refused', async () => {
    for (const body of [{}, { allowCidrs: [] }, { allowCidrs: 'x', allowCountries: [] }, { allowCidrs: [], allowCountries: {} }]) {
      assert.equal((await putGate(body)).json.error, 'bad_request', JSON.stringify(body));
    }
    const r = await putGate({ allowCidrs: ['not-an-ip', '203.0.113.0/24'], allowCountries: ['ZZZ', '1'] });
    assert.equal(r.json.error, 'invalid');
    assert.equal(r.json.errors.length, 3);
    assert.deepEqual(lists().allowCidrs, ['203.0.113.0/24']);
  });
});
