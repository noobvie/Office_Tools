'use strict';

// lib/cf-purge.js with an injected fetch: what is sent, and that every outcome is a
// result (never a throw, never the token).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { purgeToolUrls, purgeFiles, originFromEnv, NOT_CONFIGURED } = require('../lib/cf-purge');

const TOKEN = 'tok_SECRET_value_123';
const ZONE = '0123456789abcdef0123456789abcdef';
const BASE = { token: TOKEN, zoneId: ZONE, origin: 'https://tools.example', toolId: 'dns-lookup' };
const FILES = ['https://tools.example/tools/dns-lookup/', 'https://tools.example/', 'https://tools.example/sitemap.xml'];

function fakeFetch(respond) {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url, init }); return respond(url, init); };
  fn.calls = calls;
  return fn;
}
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('purge files: the tool URL, the hub and the sitemap', () => {
  assert.deepEqual(purgeFiles('https://tools.example', 'dns-lookup'), FILES);
  assert.deepEqual(purgeFiles('https://tools.example/some/path?q', 'a-b'), [
    'https://tools.example/tools/a-b/', 'https://tools.example/', 'https://tools.example/sitemap.xml']);
  assert.throws(() => purgeFiles('https://tools.example', '../x'));
  assert.throws(() => purgeFiles('javascript:alert(1)', 'x'));
});

test('not configured: nothing is sent and the admin gets the warning', async () => {
  const f = fakeFetch(() => json(200, { success: true }));
  for (const o of [{ token: '' }, { zoneId: '' }, { token: '  ' }]) {
    const r = await purgeToolUrls({ ...BASE, ...o, fetchImpl: f });
    assert.equal(r.ok, false);
    assert.equal(r.skipped, true);
    assert.equal(r.message, NOT_CONFIGURED);
    assert.deepEqual(r.files, FILES);
  }
  assert.equal((await purgeToolUrls({ ...BASE, zoneId: 'not-a-zone', fetchImpl: f })).skipped, true);
  assert.equal((await purgeToolUrls({ ...BASE, origin: null, fetchImpl: f })).skipped, true);
  assert.equal(f.calls.length, 0);
});

test('success: one POST to the fixed API host with the files and the bearer token', async () => {
  const f = fakeFetch(() => json(200, { success: true, errors: [], result: { id: 'x' } }));
  const r = await purgeToolUrls({ ...BASE, fetchImpl: f });
  assert.deepEqual(r, { ok: true, skipped: false, files: FILES, status: 200, message: 'Cloudflare cache purged.' });
  assert.equal(f.calls.length, 1);
  const { url, init } = f.calls[0];
  assert.equal(url, `https://api.cloudflare.com/client/v4/zones/${ZONE}/purge_cache`);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(init.body), { files: FILES });
  assert.ok(init.signal instanceof AbortSignal);
});

test('refusals, timeouts and crashes come back as results without the token', async () => {
  const cases = [
    [() => json(403, { success: false, errors: [{ code: 10000, message: 'Authentication error\n' }] }), /refused the purge: 10000 Authentication error/],
    [() => json(500, null), /HTTP 500/],
    [() => json(200, { success: false, errors: [] }), /HTTP 200/],
    [() => { const e = new Error('aborted'); e.name = 'TimeoutError'; throw e; }, /did not answer in time/],
    [() => { throw new TypeError(`fetch failed for Bearer ${'x'}`); }, /Purge failed/],
    [() => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } }), /HTTP 200/],
  ];
  for (const [respond, re] of cases) {
    const r = await purgeToolUrls({ ...BASE, fetchImpl: fakeFetch(respond) });
    assert.equal(r.ok, false);
    assert.equal(r.skipped, false);
    assert.match(r.message, re);
    assert.ok(!JSON.stringify(r).includes(TOKEN));
  }
  const r = await purgeToolUrls({ ...BASE, toolId: 'BAD ID', fetchImpl: fakeFetch(() => json(200, { success: true })) });
  assert.equal(r.ok, false, 'a bad id is a result too');
});

test('the site origin comes from CORS_ORIGINS (first https entry)', () => {
  assert.equal(originFromEnv({ CORS_ORIGINS: 'http://localhost:8080, https://tools.example ,https://x.example' }), 'https://tools.example');
  assert.equal(originFromEnv({ CORS_ORIGINS: 'http://localhost:8080' }), null);
  assert.equal(originFromEnv({}), null);
});
