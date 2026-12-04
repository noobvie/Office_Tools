'use strict';

// tools/yt-downloader/yt-library.js (window.YtLibrary): the Offline library tab treats
// /offline-library/manifest.json as untrusted. These tests feed validateManifest hostile
// manifests and check that a download link is only ever built from a validated base plus a
// validated topic/name, that the browser copies of the name rules equal the server's
// (backend/lib/library-manifest.js), and that a manifest the real builder writes is accepted
// as-is. The file is loaded into a vm sandbox with only `window` and `URL`: it must neither
// fetch nor touch the DOM at load time.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const lib = require('../lib/library-manifest');

const FILE = path.join(__dirname, '..', '..', 'tools', 'yt-downloader', 'yt-library.js');
function load() {
  const sandbox = { window: {}, URL };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(FILE, 'utf8'), sandbox);
  return sandbox.window.YtLibrary;
}
const L = load();
const plain = v => JSON.parse(JSON.stringify(v));

const ITEM = {
  file: 'first-aid/cpr-basics.mp4', type: 'video', bytes: 123456789, title: 'CPR basics', duration_s: 754,
  source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', source_name: 'YouTube', author: 'Red Cross',
  licence: 'CC-BY-4.0', licence_label: 'CC BY 4.0', licence_url: 'https://creativecommons.org/licenses/by/4.0/',
  licence_note: '', description: 'How to do CPR.', lang: 'en', added: '2026-12-01',
};
const man = (items = [ITEM], extra = {}) => ({ version: 1, generated: '2026-12-01T10:00:00Z', base: '/offline-library/files/',
  topics: [{ id: 'first-aid', title: 'First aid', description: '', items }], ...extra });
const one = it => L.validateManifest(man([{ ...ITEM, ...it }]));

describe('module shape', () => {
  test('window.YtLibrary is frozen and exposes the helpers', () => {
    assert.ok(Object.isFrozen(L));
    assert.deepEqual(Object.keys(L).sort(), ['RULES', 'downloadHref', 'formatBytes', 'formatDuration', 'validateManifest']);
    assert.ok(Object.isFrozen(L.RULES));
  });
  test('loading the file does no fetch and needs no DOM', () => {
    const sandbox = { window: {}, URL, fetch: () => { throw new Error('fetched at load'); } };
    vm.createContext(sandbox);
    assert.doesNotThrow(() => vm.runInContext(fs.readFileSync(FILE, 'utf8'), sandbox));
  });
});

describe('name rules stay in sync with library-manifest.js', () => {
  test('NAME_RE, TOPIC_RE, the host base regex and the main base are identical', () => {
    assert.equal(L.RULES.NAME_RE, lib.NAME_RE.source);
    assert.equal(L.RULES.TOPIC_RE, lib.TOPIC_RE.source);
    assert.equal(L.RULES.MAIN_BASE, lib.MAIN_BASE);
    // The server keeps the host form inside validateBase; compare behaviour on a spread of inputs.
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'library-manifest.js'), 'utf8');
    const m = src.match(/const HOST_BASE_RE = \/(.+)\/;\n/);
    assert.ok(m, 'HOST_BASE_RE not found in library-manifest.js');
    assert.equal(L.RULES.HOST_BASE_RE, m[1]);
  });
  test('the page accepts exactly the bases the server accepts', () => {
    for (const b of ['/offline-library/files/', 'https://dl.grin.money/files/', 'https://a/files/', 'https://dl.grin.money/files',
      'http://dl.grin.money/files/', 'https://DL.grin.money/files/', 'https://-a.b/files/', 'https://a..b/files/', 'https://a.b:8443/files/',
      'https://u@a.b/files/', 'javascript:alert(1)//files/', '//evil.example/files/', '/offline-library/files', '', null, 5]) {
      const page = L.validateManifest(man(undefined, { base: b })).ok;
      assert.equal(page, lib.validateBase(b), String(b));
    }
  });
});

describe('validateManifest: whole-file failures', () => {
  test('not an object, wrong version, bad base, topics not an array', () => {
    for (const [m, err] of [[null, 'not_object'], ['x', 'not_object'], [[], 'not_object'], [man(undefined, { version: 2 }), 'bad_version'],
      [man(undefined, { version: '1' }), 'bad_version'], [man(undefined, { base: 'javascript:alert(1)' }), 'bad_base'],
      [man(undefined, { base: 'http://dl.example.org/files/' }), 'bad_base'], [man(undefined, { base: 'https://evil.example/' }), 'bad_base'],
      [man(undefined, { topics: {} }), 'bad_topics']]) {
      assert.deepEqual(plain(L.validateManifest(m)), { ok: false, error: err });
    }
  });
  test('an empty library is valid and empty', () => {
    assert.deepEqual(plain(L.validateManifest(man(undefined, { topics: [] }))), { ok: true, base: '/offline-library/files/', topics: [], count: 0, skipped: 0, hasZim: false });
  });
});

describe('validateManifest: items', () => {
  test('a good item passes through; type comes from the extension', () => {
    const v = one({ type: 'audio' });
    assert.equal(v.count, 1);
    assert.equal(v.skipped, 0);
    const it = v.topics[0].items[0];
    assert.equal(it.type, 'video');
    assert.equal(it.title, 'CPR basics');
    assert.equal(it.source_url, ITEM.source_url);
    assert.equal(it.licence_url, ITEM.licence_url);
  });
  test('bad file paths are skipped and counted', () => {
    for (const file of ['../x.mp4', 'first-aid/../x.mp4', 'a/b/c.mp4', 'first-aid/x.exe', 'first-aid/.hidden.mp4', 'first-aid/a..b.mp4',
      'first-aid/X.mp4', 'first-aid/x.mp4.meta.json', '/first-aid/x.mp4', 'first-aid\\x.mp4', 'x.mp4', 'other-topic/x.mp4',
      'first-aid/x%2f.mp4', 'first-aid/' + 'a'.repeat(152) + '.mp4', 5, null, undefined]) {
      const v = one({ file });
      assert.equal(v.count, 0, String(file));
      assert.equal(v.skipped, 1, String(file));
      assert.equal(v.topics.length, 0, String(file));
    }
  });
  test('bytes must be a non-negative safe integer; title and a licence are required', () => {
    for (const bad of [{ bytes: '123' }, { bytes: -1 }, { bytes: 1.5 }, { bytes: NaN }, { bytes: 2 ** 60 }, { bytes: undefined },
      { title: '' }, { title: undefined }, { title: 42 }, { title: '\u0000‮' }, { licence: '', licence_label: '' }, { licence: undefined, licence_label: undefined }]) {
      const v = one(bad);
      assert.equal(v.skipped, 1, JSON.stringify(bad));
      assert.equal(v.count, 0, JSON.stringify(bad));
    }
  });
  test('the real builder\'s absent fields (null duration, empty strings) are accepted', () => {
    const v = one({ duration_s: null, source_name: '', author: '', licence_note: '', description: '', lang: '', added: '', licence_url: '' });
    assert.equal(v.count, 1);
    const it = v.topics[0].items[0];
    assert.equal(it.duration_s, null);
    assert.equal(it.licence_url, '');
  });
  test('non-https and script URLs are dropped (rendered as text), never kept', () => {
    for (const u of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', ' https://x.example/', 'http://x.example/', 'data:text/html,<b>', '//x.example/',
      'https://user:pw@x.example/', 'https://', 'vbscript:x', 5, null]) {
      const it = one({ source_url: u, licence_url: u }).topics[0].items[0];
      assert.equal(it.source_url, '', String(u));
      assert.equal(it.licence_url, '', String(u));
    }
  });
  test('markup in strings stays text: controls and bidi stripped, lengths capped', () => {
    const it = one({ title: '<script>alert(1)</script>‮', description: 'x'.repeat(5000), author: '<img src=x onerror=alert(1)>' }).topics[0].items[0];
    assert.equal(it.title, '<script>alert(1)</script>');   // escaping is the renderer's job: it uses textContent
    assert.equal(it.description.length, 1000);
    assert.equal(it.author, '<img src=x onerror=alert(1)>');
  });
  test('duration, lang and added are checked, not trusted', () => {
    const it = one({ duration_s: '754', lang: 'en"><b', added: '2026-12-01<script>' }).topics[0].items[0];
    assert.equal(it.duration_s, null);
    assert.equal(it.lang, '');
    assert.equal(it.added, '');
    assert.equal(one({ duration_s: 86401 }).topics[0].items[0].duration_s, null);
  });
  test('a topic with a bad id drops all its items; titles fall back to the id', () => {
    const v = L.validateManifest({ version: 1, base: '/offline-library/files/', topics: [
      { id: '../etc', items: [ITEM, ITEM] }, { id: 'First Aid', items: [ITEM] }, 'x', null,
      { id: 'first-aid', title: 42, items: [ITEM] }] });
    assert.equal(v.count, 1);
    assert.equal(v.skipped, 3);
    assert.equal(v.topics[0].title, 'first-aid');
  });
  test('huge arrays are capped at 200 topics and 5,000 items, the rest counted', () => {
    const topics = Array.from({ length: 250 }, (_, i) => ({ id: `t${i}`, items: [{ ...ITEM, file: `t${i}/cpr-basics.mp4` }] }));
    const v = L.validateManifest({ version: 1, base: '/offline-library/files/', topics });
    assert.equal(v.topics.length, 200);
    assert.equal(v.skipped, 50);
    const big = L.validateManifest(man(Array.from({ length: 6000 }, () => ITEM)));
    assert.equal(big.count, 5000);
    assert.equal(big.skipped, 1000);
  });
  test('a repeated topic id is dropped and its items counted, so element ids stay unique', () => {
    const v = L.validateManifest({ version: 1, base: '/offline-library/files/', topics: [
      { id: 'first-aid', title: 'First', items: [ITEM] }, { id: 'first-aid', title: 'Again', items: [ITEM, ITEM] }] });
    assert.deepEqual(plain(v.topics.map(t => t.title)), ['First']);
    assert.equal(v.count, 1);
    assert.equal(v.skipped, 2);
  });
  test('hasZim is set when a .zim item survives validation', () => {
    assert.equal(one({ file: 'first-aid/wiki.zim' }).hasZim, true);
    assert.equal(one({}).hasZim, false);
  });
});

describe('downloadHref', () => {
  test('built from a validated base + topic/name only', () => {
    assert.equal(L.downloadHref('/offline-library/files/', 'first-aid/cpr-basics.mp4'), '/offline-library/files/first-aid/cpr-basics.mp4');
    assert.equal(L.downloadHref('https://dl.grin.money/files/', 'first-aid/cpr-basics.mp4'), 'https://dl.grin.money/files/first-aid/cpr-basics.mp4');
    for (const [b, f] of [['javascript:', 'first-aid/a.mp4'], ['http://dl.grin.money/files/', 'first-aid/a.mp4'], ['https://evil.example/', 'first-aid/a.mp4'],
      ['/offline-library/files/', '../a.mp4'], ['/offline-library/files/', 'a/b/c.mp4'], ['/offline-library/files/', 'first-aid/a.exe'], ['/offline-library/files/', null]]) {
      assert.equal(L.downloadHref(b, f), '', `${b} ${f}`);
    }
  });
});

describe('formatting', () => {
  test('formatBytes', () => {
    assert.equal(L.formatBytes(0), '0 B');
    assert.equal(L.formatBytes(1023), '1023 B');
    assert.equal(L.formatBytes(1536), '1.5 KB');
    assert.equal(L.formatBytes(123456789), '118 MB');
    assert.equal(L.formatBytes(5 * 1024 ** 3), '5.0 GB');
    assert.equal(L.formatBytes('5'), '');
    assert.equal(L.formatBytes(-1), '');
  });
  test('formatDuration', () => {
    assert.equal(L.formatDuration(754), '12:34');
    assert.equal(L.formatDuration(3725), '1:02:05');
    assert.equal(L.formatDuration(5), '0:05');
    assert.equal(L.formatDuration(null), '');
    assert.equal(L.formatDuration(1.5), '');
  });
});

describe('a manifest written by the real builder', () => {
  let scratch;
  before(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-ytlib-')); });
  after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  test('is accepted with every item and a working download link, for both base forms', () => {
    const files = path.join(scratch, 'files', 'first-aid');
    fs.mkdirSync(files, { recursive: true });
    fs.writeFileSync(path.join(files, 'cpr-basics.mp4'), 'x'.repeat(10));
    fs.writeFileSync(path.join(files, 'cpr-basics.mp4.meta.json'), JSON.stringify({ title: 'CPR basics', source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', licence: 'CC-BY-3.0' }));
    fs.writeFileSync(path.join(files, 'wiki.zim'), 'z');
    fs.writeFileSync(path.join(files, 'wiki.zim.meta.json'), JSON.stringify({ title: 'Wiki', source_url: 'https://example.org/', licence: 'permission', licence_note: 'Granted by the author' }));
    for (const base of ['/offline-library/files/', 'https://dl.grin.money/files/']) {
      const { manifest } = lib.build({ root: scratch, base });
      const v = L.validateManifest(JSON.parse(JSON.stringify(manifest)));
      assert.equal(v.ok, true);
      assert.equal(v.count, 2);
      assert.equal(v.skipped, 0);
      assert.equal(v.hasZim, true);
      for (const it of v.topics[0].items) assert.equal(L.downloadHref(v.base, it.file), base + it.file);
    }
  });
});
