'use strict';

// lib/yt-settings.js — engine settings validation and the write-only, encrypted proxy URL.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const s = require('../lib/yt-settings');
const { makeDb, SECRET } = require('./helpers/yt-harness');

test('engine settings: defaults, partial merge, refusals', () => {
  const db = makeDb();
  assert.deepEqual(s.readEngineSettings(db), s.DEFAULTS);
  const r = s.validateEngineSettings({ engine: 'vps', chunkMiB: 8 }, s.readEngineSettings(db));
  assert.equal(r.ok, true);
  assert.equal(r.value.engine, 'vps');
  assert.equal(r.value.maxHeight, 1080);
  s.writeEngineSettings(db, r.value);
  assert.equal(s.readEngineSettings(db).chunkMiB, 8);
  assert.equal(s.validateEngineSettings({ chunkMiB: 65 }).ok, false);
  assert.equal(s.validateEngineSettings({ chunkMiB: 1.5 }).ok, false);
  assert.equal(s.validateEngineSettings({ engine: 'cloud' }).ok, false);
  assert.equal(s.validateEngineSettings({ codesRequired: 'false' }).ok, false);
  assert.match(s.validateEngineSettings({ bogus: 1 }).errors[0], /unknown setting/);
  assert.equal(s.validateEngineSettings([]).ok, false);
  // A broken stored field reads as its default, the rest is kept.
  db.prepare("UPDATE admin_settings SET value_json = ? WHERE key = 'yt_engine'").run(JSON.stringify({ ...r.value, maxHeight: 'x' }));
  assert.equal(s.readEngineSettings(db).maxHeight, 1080);
  assert.equal(s.readEngineSettings(db).engine, 'vps');
  db.close();
});

test('proxy URL validation: schemes, no path/query/whitespace, length', () => {
  for (const ok of ['http://p.example:3128', 'https://u:p%40ss@p.example:443/', 'socks5://10.0.0.1:1080', 'socks5h://u:p@p.example:1080']) {
    assert.equal(s.validateProxyUrl(ok).ok, true, ok);
  }
  assert.equal(s.validateProxyUrl('ftp://p.example').error, 'proxy_scheme');
  assert.equal(s.validateProxyUrl('http://p.example/path').error, 'proxy_path');
  assert.equal(s.validateProxyUrl('http://p.example?x=1').error, 'proxy_path');
  assert.equal(s.validateProxyUrl('http://p.example#f').error, 'proxy_path');
  assert.equal(s.validateProxyUrl('http://p.exa mple').error, 'proxy_invalid');
  assert.equal(s.validateProxyUrl('http://' + 'a'.repeat(510)).error, 'proxy_too_long');
  assert.equal(s.validateProxyUrl('').error, 'proxy_required');
});

test('the proxy is encrypted at rest, decrypts with the secret only, and reads back as set / not_set', () => {
  const db = makeDb();
  const url = 'socks5h://alice:s3cr%40t@proxy.example:1080';
  assert.equal(s.proxyState(db), 'not_set');
  assert.deepEqual(s.writeProxy(db, SECRET, url), { ok: true });
  const raw = db.prepare("SELECT value_json FROM admin_settings WHERE key = 'yt_proxy'").get().value_json;
  assert.ok(!raw.includes('alice') && !raw.includes('s3cr') && !raw.includes('proxy.example'), 'no plaintext at rest');
  assert.equal(s.proxyState(db), 'set');
  assert.equal(s.readProxy(db, SECRET), url);
  assert.equal(s.readProxy(db, 'z'.repeat(48)), null, 'another secret cannot read it');
  s.clearProxy(db);
  assert.equal(s.proxyState(db), 'not_set');
  assert.equal(s.readProxy(db, SECRET), null);
  db.close();
});

test('scrubSecrets removes the URL, the password raw and decoded, and the user', () => {
  const url = 'http://alice:s3cr%40t@proxy.example:3128';
  const text = `failed via ${url}/ user alice pass s3cr@t raw s3cr%40t host proxy.example:3128`;
  const out = s.scrubSecrets(text, s.proxySecrets(url));
  for (const leak of ['alice', 's3cr', 'proxy.example']) assert.ok(!out.includes(leak), `${leak} leaked: ${out}`);
  assert.equal(s.scrubSecrets('plain', s.proxySecrets(null)), 'plain');
});

test('deriveKey refuses a short secret and separates labels', () => {
  assert.throws(() => s.deriveKey('short', 'x'), /at least 32/);
  assert.notDeepEqual(s.deriveKey(SECRET, 'a'), s.deriveKey(SECRET, 'b'));
});

test('proxy URL: the admin accepts exactly what yt-server accepts (one corpus through both validators)', () => {
  const core = require('../../yt-server/ytdlp-core');
  const corpus = [
    'http://p.example:3128', 'https://u:p%40ss@p.example:443/', 'socks5://10.0.0.1:1080', 'socks5h://u:p@p.example:1080',
    'http://u:pa"ss@p.example:1', "http://u:pa'ss@p.example:1", 'http://u:pa\\ss@p.example:1', 'http://u:pa`ss@p.example:1',
    'http://p.example#f', 'http://p.example?x=1', 'http://p.example/path', 'http://p.exa mple', 'http://p.example\t',
    'http://p.example\u00e9', 'ftp://p.example', 'http://', 'nonsense', 'http://u:p;x@p.example:8080', 'http://[::1]:8080',
    'http://' + 'a'.repeat(510),
  ];
  for (const raw of corpus) {
    const backend = s.validateProxyUrl(raw).ok;
    const server = !core.checkProxyUrl(raw).error;
    assert.equal(backend, server, `${JSON.stringify(raw)}: admin ${backend}, yt-server ${server}`);
  }
});
