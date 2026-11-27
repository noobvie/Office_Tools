'use strict';

// lib/bot-guard/turnstile.js — siteverify on the fixed host, fails CLOSED on every doubt.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { makeTurnstile, isConfigured, hostnamesFromEnv, SITEVERIFY_URL } = require('../lib/bot-guard/turnstile');

const KEYS = { siteKey: '0x4AAAA-site', secret: '0x4AAAA-secret' };
const req = (peer, headers = {}) => ({ socket: { remoteAddress: peer }, headers });

/** A fetch double that records its calls and answers with `reply(url, opts)`. */
function fakeFetch(reply) {
  const calls = [];
  const fn = async (url, opts) => { calls.push({ url, opts }); return reply(url, opts); };
  fn.calls = calls;
  return fn;
}
const jsonRes = (status, body) => ({ status, json: async () => body });

describe('turnstile provider', () => {
  test('isConfigured needs both keys; the factory refuses without them', () => {
    assert.equal(isConfigured(KEYS), true);
    assert.equal(isConfigured({ siteKey: 'x', secret: ' ' }), false);
    assert.equal(isConfigured({}), false);
    assert.throws(() => makeTurnstile({ siteKey: 'x' }), /required/);
  });

  test('issue() exposes only the site key', () => {
    const ts = makeTurnstile({ ...KEYS, fetch: fakeFetch(() => jsonRes(200, {})) });
    assert.deepEqual(ts.issue(), { siteKey: KEYS.siteKey });
  });

  test('posts secret + response + remoteip to the fixed siteverify URL', async () => {
    const f = fakeFetch(() => jsonRes(200, { success: true, hostname: 'tools.example' }));
    const ts = makeTurnstile({ ...KEYS, fetch: f });
    const r = await ts.verify({ 'cf-turnstile-response': 'tok' }, req('127.0.0.1', { 'x-real-ip': '203.0.113.9' }));
    assert.equal(r, 'ok');
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].url, SITEVERIFY_URL);
    assert.equal(SITEVERIFY_URL, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    const { opts } = f.calls[0];
    assert.equal(opts.method, 'POST');
    assert.equal(opts.redirect, 'error');
    assert.ok(opts.signal instanceof AbortSignal);
    const sent = new URLSearchParams(opts.body);
    assert.equal(sent.get('secret'), KEYS.secret);
    assert.equal(sent.get('response'), 'tok');
    assert.equal(sent.get('remoteip'), '203.0.113.9');
  });

  test('a missing or oversized response never reaches Cloudflare', async () => {
    const f = fakeFetch(() => jsonRes(200, { success: true }));
    const ts = makeTurnstile({ ...KEYS, fetch: f });
    assert.equal(await ts.verify({}, null), 'missing');
    assert.equal(await ts.verify({ 'cf-turnstile-response': 5 }, null), 'missing');
    assert.equal(await ts.verify({ 'cf-turnstile-response': 'x'.repeat(2049) }, null), 'bad');
    assert.equal(f.calls.length, 0);
  });

  test('Cloudflare saying no, or anything but success === true, is bad', async () => {
    for (const body of [{ success: false, 'error-codes': ['invalid-input-response'] }, { success: 'true' }, {}, null, 'yes']) {
      const ts = makeTurnstile({ ...KEYS, fetch: fakeFetch(() => jsonRes(200, body)) });
      assert.equal(await ts.verify({ 'cf-turnstile-response': 't' }, null), 'bad', JSON.stringify(body));
    }
  });

  test('network error, non-200 and a non-JSON body all fail closed (unavailable)', async () => {
    const cases = [
      () => { throw new Error('ECONNRESET'); },
      () => jsonRes(500, { success: true }),
      () => jsonRes(302, { success: true }),
      () => ({ status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } }),
      () => null,
    ];
    for (const reply of cases) {
      const ts = makeTurnstile({ ...KEYS, fetch: fakeFetch(reply) });
      assert.equal(await ts.verify({ 'cf-turnstile-response': 't' }, null), 'unavailable');
    }
  });

  test('a hung siteverify is cut off by the timeout and fails closed', async () => {
    const hang = (_url, opts) => new Promise((_res, rej) => {
      opts.signal.addEventListener('abort', () => rej(opts.signal.reason));
    });
    const ts = makeTurnstile({ ...KEYS, fetch: hang, timeoutMs: 30 });
    const t0 = Date.now();
    assert.equal(await ts.verify({ 'cf-turnstile-response': 't' }, null), 'unavailable');
    assert.ok(Date.now() - t0 < 2000);
  });

  test('the default timeout is 5 s', () => {
    assert.equal(require('../lib/bot-guard/turnstile').TURNSTILE_TIMEOUT_MS, 5000);
  });

  test('the own host names of the site come from the https origins in CORS_ORIGINS; none set means no restriction', () => {
    assert.deepEqual(hostnamesFromEnv({ CORS_ORIGINS: 'https://tools.example' }), ['tools.example']);
    assert.deepEqual(hostnamesFromEnv({ CORS_ORIGINS: 'https://a.example, http://localhost:3000 ,junk,https://b.example/path' }), ['a.example', 'b.example']);
    assert.deepEqual(hostnamesFromEnv({}), []);
    assert.deepEqual(hostnamesFromEnv({ CORS_ORIGINS: '' }), []);
  });

  test('an optional hostname list rejects a token solved on another site', async () => {
    const f = fakeFetch(() => jsonRes(200, { success: true, hostname: 'evil.example' }));
    const ts = makeTurnstile({ ...KEYS, fetch: f, hostnames: ['Tools.Example'] });
    assert.equal(await ts.verify({ 'cf-turnstile-response': 't' }, null), 'hostname');
    const ok = makeTurnstile({ ...KEYS, hostnames: ['tools.example'],
      fetch: fakeFetch(() => jsonRes(200, { success: true, hostname: 'TOOLS.example' })) });
    assert.equal(await ok.verify({ 'cf-turnstile-response': 't' }, null), 'ok');
  });
});
