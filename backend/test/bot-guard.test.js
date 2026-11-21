'use strict';

// lib/bot-guard/index.js (registry, honeypot, signed min-fill stamp), token.js and the
// captcha adapter.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { makeBotGuard, FIELDS } = require('../lib/bot-guard');
const { makePow, solve } = require('../lib/bot-guard/pow');
const { makeCaptchaProvider } = require('../lib/bot-guard/captcha-adapter');
const { makeSigner, makeReplayMemory } = require('../lib/bot-guard/token');
const { makeCaptcha } = require('../lib/captcha');

function clock(start = 1_800_000_000_000) {
  const c = { t: start, now: () => c.t };
  return c;
}

/** A provider double: verify answers `answer` and counts calls. */
function stub(answer = 'ok') {
  const p = { calls: 0, issue: () => ({ stub: true }), verify: async () => { p.calls++; return answer; } };
  return p;
}

function tamperField(token, index, value) {
  const parts = Buffer.from(token, 'base64url').toString('utf8').split('.');
  parts[index] = String(value);
  return Buffer.from(parts.join('.')).toString('base64url');
}

describe('bot-guard token helpers', () => {
  test('a token signed for one kind does not open as another, even with one secret', () => {
    const secret = Buffer.alloc(32, 1);
    const a = makeSigner(secret, 'pow');
    const b = makeSigner(secret, 'stamp');
    const t = a.sign(['1', 'x']);
    assert.deepEqual(a.open(t, 2), ['1', 'x']);
    assert.equal(b.open(t, 2), null);
    assert.equal(a.open(t, 3), null);
  });

  test('a short secret and unsafe fields are refused', () => {
    assert.throws(() => makeSigner('short', 'pow'), /16 bytes/);
    const s = makeSigner(Buffer.alloc(32), 'pow');
    assert.throws(() => s.sign(['a.b']), /bad token field/);
    assert.throws(() => s.sign(['']), /bad token field/);
  });

  test('replay memory: add once, then refused until expiry', () => {
    const c = clock();
    const m = makeReplayMemory({ now: c.now });
    assert.equal(m.add('n1', c.t + 1000), true);
    assert.equal(m.add('n1', c.t + 1000), false);
    assert.equal(m.has('n1'), true);
    c.t += 1000;
    assert.equal(m.has('n1'), false);
  });
});

describe('bot-guard registry', () => {
  test('the default provider must be registered; a provider needs issue + verify', () => {
    assert.throws(() => makeBotGuard({ providers: {} }), /default provider/);
    assert.throws(() => makeBotGuard({ providers: { pow: { issue() {} } } }), /issue\(\) and verify\(\)/);
  });

  test('issue names the surface, provider, honeypot field and carries the provider challenge', () => {
    const g = makeBotGuard({ providers: { pow: makePow({ bits: 8 }) } });
    const ch = g.issue('login');
    assert.equal(ch.surface, 'login');
    assert.equal(ch.provider, 'pow');
    assert.equal(ch.honeypot, FIELDS.honeypot);
    assert.equal(ch.minFillMs, 3000);
    assert.equal(typeof ch.stamp, 'string');
    assert.equal(ch.challenge.bits, 8);
    assert.throws(() => g.issue('nope'), /unknown surface/);
  });

  test('per-surface provider choice; unknown or unconfigured names fall back to pow', () => {
    const providers = { pow: stub(), captcha: stub(), turnstile: null };
    let choice = { feedback: 'captcha', reviews: 'turnstile', login: 'bogus' };
    const g = makeBotGuard({ providers, surfaces: s => choice[s] });
    assert.equal(g.providerName('feedback'), 'captcha');
    assert.equal(g.providerName('reviews'), 'pow');    // turnstile has no keys
    assert.equal(g.providerName('login'), 'pow');      // unknown name never means "no check"
    assert.equal(g.providerName('__proto__'), 'pow');
    choice = { feedback: 'toString' };
    assert.equal(g.providerName('feedback'), 'pow');   // inherited names are not providers
    assert.equal('turnstile' in providers, true);      // the caller's object is not mutated
  });

  test('full pass with the real pow provider after the minimum fill time', async () => {
    const c = clock();
    const g = makeBotGuard({ providers: { pow: makePow({ bits: 8, now: c.now }) }, now: c.now });
    const ch = g.issue('reviews');
    const body = { bg_stamp: ch.stamp, website: '', pow_token: ch.challenge.token, pow_solution: solve(ch.challenge.token, 8) };
    c.t += 3000;
    assert.equal(await g.verify('reviews', body, null), 'ok');
  });

  test('a filled honeypot fails before the provider is asked', async () => {
    const c = clock();
    const p = stub();
    const g = makeBotGuard({ providers: { pow: p }, now: c.now });
    const ch = g.issue('feedback');
    c.t += 5000;
    assert.equal(await g.verify('feedback', { bg_stamp: ch.stamp, website: 'http://spam' }, null), 'honeypot');
    assert.equal(await g.verify('feedback', { bg_stamp: ch.stamp, website: 0 }, null), 'honeypot');
    assert.equal(p.calls, 0);
    assert.equal(await g.verify('feedback', { bg_stamp: ch.stamp, website: '' }, null), 'ok');
  });

  test('min fill time comes from the signed issue time', async () => {
    const c = clock();
    const p = stub();
    const g = makeBotGuard({ providers: { pow: p }, now: c.now });
    const ch = g.issue('login');
    c.t += 2999;
    assert.equal(await g.verify('login', { bg_stamp: ch.stamp }, null), 'too_fast');
    // Backdating iat by editing the stamp breaks its MAC.
    const backdated = tamperField(ch.stamp, 2, c.t - 60_000);
    assert.equal(await g.verify('login', { bg_stamp: backdated }, null), 'stamp_bad');
    assert.equal(p.calls, 0);
    c.t += 1;
    assert.equal(await g.verify('login', { bg_stamp: ch.stamp }, null), 'ok');
  });

  test('a stamp issued in the future (clock skew or forgery) is refused', async () => {
    const c = clock();
    const g = makeBotGuard({ providers: { pow: stub() }, now: c.now });
    c.t += 60_000;
    const ch = g.issue('login');
    c.t -= 60_000;
    assert.equal(await g.verify('login', { bg_stamp: ch.stamp }, null), 'stamp_bad');
  });

  test('a stamp minted for one surface does not work on another', async () => {
    const c = clock();
    const g = makeBotGuard({ providers: { pow: stub() }, now: c.now });
    const ch = g.issue('reviews');
    c.t += 5000;
    assert.equal(await g.verify('login', { bg_stamp: ch.stamp }, null), 'stamp_bad');
  });

  test('missing, garbage, expired and stale stamps', async () => {
    const c = clock();
    let choice = 'pow';
    const g = makeBotGuard({ providers: { pow: stub(), captcha: stub() }, surfaces: () => choice, now: c.now });
    assert.equal(await g.verify('login', {}, null), 'stamp_missing');
    assert.equal(await g.verify('login', null, null), 'stamp_missing');
    assert.equal(await g.verify('login', { bg_stamp: 'garbage' }, null), 'stamp_bad');
    assert.equal(await g.verify('nope', { bg_stamp: 'x' }, null), 'unknown_surface');
    const ch = g.issue('login');
    c.t += 15 * 60_000 + 1;
    assert.equal(await g.verify('login', { bg_stamp: ch.stamp }, null), 'expired');
    const ch2 = g.issue('login');
    c.t += 5000;
    choice = 'captcha';                                     // operator switched provider
    assert.equal(await g.verify('login', { bg_stamp: ch2.stamp }, null), 'stale');
  });

  test('the stamp is single use, burned only once the provider said ok', async () => {
    const c = clock();
    const p = stub('wrong');
    const g = makeBotGuard({ providers: { pow: p }, now: c.now });
    const ch = g.issue('reviews');
    c.t += 5000;
    assert.equal(await g.verify('reviews', { bg_stamp: ch.stamp }, null), 'wrong');
    p.verify = async () => 'ok';
    assert.equal(await g.verify('reviews', { bg_stamp: ch.stamp }, null), 'ok');
    assert.equal(await g.verify('reviews', { bg_stamp: ch.stamp }, null), 'replay');
  });

  test('provider reasons pass through unchanged', async () => {
    const c = clock();
    const g = makeBotGuard({ providers: { pow: stub('unavailable') }, now: c.now });
    const ch = g.issue('login');
    c.t += 5000;
    assert.equal(await g.verify('login', { bg_stamp: ch.stamp }, null), 'unavailable');
  });
});

describe('captcha adapter', () => {
  test('wraps the shared captcha instance: issue a+b, verify ans/ctoken, single use', async () => {
    const captcha = makeCaptcha();
    const p = makeCaptchaProvider({ captcha });
    const ch = p.issue();
    assert.ok(Number.isInteger(ch.a) && Number.isInteger(ch.b) && typeof ch.token === 'string');
    assert.equal(await p.verify({ ans: ch.a + ch.b + 1, ctoken: ch.token }), 'bad');
    assert.equal(await p.verify({ ans: String(ch.a + ch.b), ctoken: ch.token }), 'ok');
    assert.equal(captcha.verify(ch.a + ch.b, ch.token), 'bad');   // same memory as /api/captcha
    assert.equal(await p.verify({}), 'missing');
    assert.equal(await p.verify(undefined), 'missing');
  });

  test('refuses something that is not a captcha instance', () => {
    assert.throws(() => makeCaptchaProvider({ captcha: {} }), /makeCaptcha/);
  });

  test('works as a surface provider behind the guard', async () => {
    const c = clock();
    const g = makeBotGuard({ providers: { pow: makePow(), captcha: makeCaptchaProvider() }, surfaces: { feedback: 'captcha' }, now: c.now });
    const ch = g.issue('feedback');
    assert.equal(ch.provider, 'captcha');
    c.t += 4000;
    const body = { bg_stamp: ch.stamp, ans: ch.challenge.a + ch.challenge.b, ctoken: ch.challenge.token };
    assert.equal(await g.verify('feedback', body, null), 'ok');
  });
});
