'use strict';

// lib/library-manifest.js: names, sidecars, scanning, publish (incl. the cross-filesystem
// copy path), the manifest builder and its caps, and the CLI exit codes. Every fixture
// lives in a scratch directory under os.tmpdir() that is removed afterwards.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const lib = require('../lib/library-manifest');
const { isValidName, isValidTopic, itemPath, validateBase, validateSidecar, validateTopicMeta, scanFiles, publish, build, writeManifest, LICENCES } = lib;

const CLI = path.join(__dirname, '..', 'lib', 'library-manifest.js');
const SIDE = { title: 'CPR basics', source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', licence: 'CC-BY-4.0' };

let scratch;
before(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-library-')); });
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

let n = 0;
/** A fresh library root with incoming/ and files/. */
function mkRoot() {
  const root = path.join(scratch, `root${++n}`);
  fs.mkdirSync(path.join(root, 'incoming'), { recursive: true });
  fs.mkdirSync(path.join(root, 'files'), { recursive: true });
  return root;
}
/** Write <dir>/<topic>/<name> (content) and, unless sidecar === null, its sidecar. */
function put(dir, topic, name, sidecar = SIDE, content = 'x'.repeat(10)) {
  fs.mkdirSync(path.join(dir, topic), { recursive: true });
  fs.writeFileSync(path.join(dir, topic, name), content);
  if (sidecar !== null) fs.writeFileSync(path.join(dir, topic, `${name}.meta.json`), typeof sidecar === 'string' ? sidecar : JSON.stringify(sidecar));
}
/** Create a symlink, or return false when the OS refuses (Windows without the privilege). */
function trySymlink(target, link, type) {
  for (const t of type === 'dir' ? ['dir', 'junction'] : ['file']) {
    try { fs.symlinkSync(target, link, t); return true; } catch (e) { if (!['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(e.code)) throw e; }
  }
  return false;
}
const run = args => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 30_000 });

describe('names', () => {
  test('file names: the allow-list regex, no "..", no leading dot', () => {
    for (const ok of ['cpr-basics.mp4', 'a.mp3', 'con.mp4', 'x_y.v2.webm', 'w.zim', 'b.epub', 'p.pdf', 'o.opus', 'g.ogg', 'm.m4a', 'a' + 'b'.repeat(150) + '.mp4']) {
      assert.equal(isValidName(ok), true, ok);
    }
    for (const bad of ['../x.mp4', 'a/../../x.mp4', '.hidden.mp4', 'x.mp4.meta.json', 'Upper.mp4', 'has space.mp4', 'ünï.mp4', 'a..b.mp4',
      'x.exe', 'x.mp4 ', 'x.MP4', 'a' + 'b'.repeat(151) + '.mp4', '', 'x', 'a\\b.mp4', 'a/b.mp4', 'x.json', null, 5]) {
      assert.equal(isValidName(bad), false, String(bad));
    }
  });
  test('topic names', () => {
    for (const ok of ['first-aid', 'a', '0', 'a'.repeat(40)]) assert.equal(isValidTopic(ok), true, ok);
    for (const bad of ['', '-a', 'A', 'a_b', 'a.b', '..', 'a/b', 'a'.repeat(41), 'é']) assert.equal(isValidTopic(bad), false, bad);
  });
  test('itemPath returns <dir>/<topic>/<name> and refuses every escape', () => {
    const d = path.join(scratch, 'x');
    assert.equal(itemPath(d, 'first-aid', 'cpr.mp4'), path.join(d, 'first-aid', 'cpr.mp4'));
    assert.equal(itemPath(d, 'first-aid', 'cpr.mp4.meta.json'), path.join(d, 'first-aid', 'cpr.mp4.meta.json'));
    assert.equal(itemPath(d, 't', 'topic.meta.json'), path.join(d, 't', 'topic.meta.json'));
    for (const [t, f] of [['t', '../x.mp4'], ['t', 'a/../../x.mp4'], ['t', '../../x.mp4'], ['..', 'x.mp4'], ['t', '.hidden.mp4'],
      ['t', '/etc/x.mp4'], ['t', 'C:\\x.mp4'], ['t', 'a\\..\\x.mp4'], ['t', '../topic.meta.json'], ['t', 'x.mp4.meta.json.meta.json']]) {
      assert.throws(() => itemPath(d, t, f), Error, `${t}/${f}`);
    }
  });
  test('base: the main-domain path or https://<host>/files/', () => {
    for (const ok of ['/offline-library/files/', 'https://dl.example.org/files/', 'https://a/files/']) assert.equal(validateBase(ok), true, ok);
    for (const bad of ['javascript:alert(1)//files/', 'http://dl.example.org/files/', 'https://dl.example.org/files', 'https://dl.example.org/x/files/',
      'https://user@dl.example.org/files/', 'https://dl.example.org:8443/files/', 'https://.evil/files/', 'https://DL.example.org/files/',
      '//dl.example.org/files/', '/offline-library/', '', null]) assert.equal(validateBase(bad), false, String(bad));
  });
});

describe('validateSidecar', () => {
  test('a full sidecar validates and unknown keys are dropped', () => {
    const r = validateSidecar({ ...SIDE, source_name: 'YouTube', author: 'Red Cross', licence_note: '', description: 'How to', lang: 'EN',
      duration_s: 754, added: '2026-12-01', bytes: 999, evil: '<script>' });
    assert.deepEqual(r, { ok: true, value: { title: 'CPR basics', source_url: SIDE.source_url, source_name: 'YouTube', author: 'Red Cross',
      licence: 'CC-BY-4.0', licence_note: '', description: 'How to', lang: 'en', duration_s: 754, added: '2026-12-01' } });
  });
  test('the minimum is title, source_url and licence; absent optionals read as empty', () => {
    const r = validateSidecar(SIDE);
    assert.equal(r.ok, true);
    assert.equal(r.value.duration_s, null);
    assert.equal(r.value.author, '');
  });
  test('trims and strips C0/C1 controls and bidi overrides', () => {
    const r = validateSidecar({ ...SIDE, title: '  a\u0000b\u001Bc\u009Fd\u202Ee\u2066f\n  ', author: '\u202Dx' });
    assert.equal(r.value.title, 'abcdef');
    assert.equal(r.value.author, 'x');
  });
  test('every NC/ND licence is allowed and permission needs a note', () => {
    for (const l of ['CC-BY-NC-4.0', 'CC-BY-NC-SA-4.0', 'CC-BY-ND-4.0', 'CC-BY-NC-ND-4.0', 'CC0-1.0', 'public-domain', 'own-work']) {
      assert.equal(validateSidecar({ ...SIDE, licence: l }).ok, true, l);
    }
    assert.equal(validateSidecar({ ...SIDE, licence: 'permission' }).ok, false);
    assert.equal(validateSidecar({ ...SIDE, licence: 'permission', licence_note: '   ' }).ok, false);
    assert.equal(validateSidecar({ ...SIDE, licence: 'permission', licence_note: 'Granted by the author by email' }).ok, true);
  });
  test('refuses bad input', () => {
    for (const [label, bad] of [
      ['null', null], ['array', [SIDE]], ['string', 'x'],
      ['no title', { ...SIDE, title: undefined }], ['blank title', { ...SIDE, title: ' \u0000 ' }], ['long title', { ...SIDE, title: 'x'.repeat(201) }],
      ['numeric title', { ...SIDE, title: 5 }],
      ['no url', { ...SIDE, source_url: undefined }], ['http', { ...SIDE, source_url: 'http://example.org/' }],
      ['javascript', { ...SIDE, source_url: 'javascript:alert(1)' }], ['data', { ...SIDE, source_url: 'data:text/html,x' }],
      ['relative', { ...SIDE, source_url: '//evil.example/' }], ['long url', { ...SIDE, source_url: 'https://e.org/' + 'a'.repeat(2040) }],
      ['bad licence', { ...SIDE, licence: 'GPL' }], ['proto licence', { ...SIDE, licence: 'toString' }], ['no licence', { ...SIDE, licence: undefined }],
      ['lang', { ...SIDE, lang: 'e1' }], ['lang long', { ...SIDE, lang: 'english' }],
      ['duration float', { ...SIDE, duration_s: 1.5 }], ['duration neg', { ...SIDE, duration_s: -1 }], ['duration big', { ...SIDE, duration_s: 86401 }],
      ['duration string', { ...SIDE, duration_s: '754' }],
      ['added', { ...SIDE, added: '2026-02-30' }], ['added fmt', { ...SIDE, added: '1/2/2026' }],
      ['description', { ...SIDE, description: 'x'.repeat(1001) }], ['author type', { ...SIDE, author: {} }],
    ]) assert.equal(validateSidecar(bad).ok, false, label);
  });
  test('topic meta', () => {
    assert.deepEqual(validateTopicMeta({ title: ' First aid ', order: -2 }), { ok: true, value: { title: 'First aid', description: '', order: -2 } });
    for (const bad of [null, [], { order: 1.5 }, { order: 1001 }, { title: 'x'.repeat(101) }]) assert.equal(validateTopicMeta(bad).ok, false, JSON.stringify(bad));
  });
});

describe('scanFiles + build', () => {
  test('builds the manifest shape with stat sizes, licence labels and ordering', () => {
    const root = mkRoot();
    const f = path.join(root, 'files');
    put(f, 'first-aid', 'b.mp4', { ...SIDE, title: 'B', added: '2026-01-01', bytes: 1 }, 'x'.repeat(123));
    put(f, 'first-aid', 'a.mp4', { ...SIDE, title: 'A', added: '2026-01-01', licence: 'CC0-1.0' });
    put(f, 'first-aid', 'c.mp3', { ...SIDE, title: 'C', added: '2026-06-01', licence: 'permission', licence_note: 'by email' });
    put(f, 'first-aid', 'd.zim', { ...SIDE, title: 'D' });
    fs.writeFileSync(path.join(f, 'first-aid', 'topic.meta.json'), JSON.stringify({ title: 'First aid', description: 'Basics', order: 5 }));
    put(f, 'zz-early', 'x.pdf', { ...SIDE, title: 'X' });
    fs.writeFileSync(path.join(f, 'zz-early', 'topic.meta.json'), JSON.stringify({ order: -1 }));
    put(f, 'cooking', 'e.epub');
    fs.mkdirSync(path.join(f, 'empty'));

    const now = new Date('2026-12-01T10:00:00.123Z');
    const { manifest, count, warnings } = build({ root, base: '/offline-library/files/', now });
    assert.deepEqual(warnings, []);
    assert.equal(count, 6);
    assert.equal(manifest.version, 1);
    assert.equal(manifest.generated, '2026-12-01T10:00:00Z');
    assert.equal(manifest.base, '/offline-library/files/');
    assert.deepEqual(manifest.topics.map(t => t.id), ['zz-early', 'cooking', 'first-aid']);
    const fa = manifest.topics[2];
    assert.equal(fa.title, 'First aid');
    assert.equal(fa.description, 'Basics');
    assert.equal('order' in fa, false);
    assert.deepEqual(fa.items.map(i => i.file), ['first-aid/c.mp3', 'first-aid/a.mp4', 'first-aid/b.mp4', 'first-aid/d.zim']);
    const b = fa.items.find(i => i.file === 'first-aid/b.mp4');
    assert.equal(b.bytes, 123);
    assert.deepEqual(Object.keys(b), ['file', 'type', 'bytes', 'title', 'duration_s', 'source_url', 'source_name', 'author', 'licence',
      'licence_label', 'licence_url', 'licence_note', 'description', 'lang', 'added']);
    assert.equal(b.licence_label, 'CC BY 4.0');
    assert.equal(b.licence_url, 'https://creativecommons.org/licenses/by/4.0/');
    assert.equal(fa.items.find(i => i.file === 'first-aid/a.mp4').licence_url, 'https://creativecommons.org/publicdomain/zero/1.0/');
    assert.equal(fa.items.find(i => i.file === 'first-aid/c.mp3').type, 'audio');
    assert.equal(fa.items.find(i => i.file === 'first-aid/d.zim').type, 'zim');
    assert.equal(manifest.topics[1].title, 'cooking');
    assert.equal(manifest.topics[1].items[0].type, 'document');
  });
  test('every licence id maps to a label and an https creativecommons.org URL or none', () => {
    for (const [id, { label, url }] of Object.entries(LICENCES)) {
      assert.ok(label, id);
      if (id.startsWith('CC')) assert.match(url, /^https:\/\/creativecommons\.org\/(licenses|publicdomain)\/[a-z-]+\/\d\.\d\/$/, id);
      else assert.equal(url, '', id);
    }
  });
  test('refuses bad entries with reasons and keeps the good ones', () => {
    const root = mkRoot();
    const f = path.join(root, 'files');
    put(f, 'ok', 'good.mp4');
    put(f, 'ok', 'Bad Name.mp4');
    put(f, 'ok', 'nosidecar.mp4', null);
    put(f, 'ok', 'badside.mp4', { ...SIDE, licence: 'GPL' });
    put(f, 'ok', 'brokenjson.mp4', '{nope');
    put(f, 'ok', 'huge.mp4', JSON.stringify({ ...SIDE, pad: 'x'.repeat(70 * 1024) }));
    put(f, 'ok', 'x.exe', null);
    fs.writeFileSync(path.join(f, 'ok', 'orphan.mp4.meta.json'), JSON.stringify(SIDE));
    fs.writeFileSync(path.join(f, 'ok', '.hidden.mp4'), 'x');
    fs.mkdirSync(path.join(f, 'ok', 'nested.mp4'));
    fs.writeFileSync(path.join(f, 'ok', 'topic.meta.json'), '[]');
    fs.writeFileSync(path.join(f, 'top-level.mp4'), 'x');
    put(f, 'Bad_Topic', 'a.mp4');
    const { manifest, warnings } = build({ root, base: 'https://dl.example.org/files/' });
    assert.deepEqual(manifest.topics.map(t => t.items.map(i => i.file)), [['ok/good.mp4']]);
    const w = warnings.join('\n');
    for (const frag of ['ok/Bad Name.mp4: bad file name', 'ok/nosidecar.mp4: sidecar nosidecar.mp4.meta.json: missing', 'ok/badside.mp4: licence must be',
      'ok/brokenjson.mp4: sidecar brokenjson.mp4.meta.json: not valid JSON', 'ok/huge.mp4: sidecar huge.mp4.meta.json: larger than',
      'ok/x.exe: bad file name', 'ok/orphan.mp4.meta.json: sidecar without a media file', 'ok/.hidden.mp4: bad file name',
      'ok/nested.mp4: not a regular file', 'ok/topic.meta.json: topic meta must be', 'top-level.mp4: not inside a topic folder',
      'Bad_Topic: bad topic folder name']) assert.ok(w.includes(frag), `missing warning: ${frag}\n${w}`);
  });
  test('a missing files/ reads as an empty library', () => {
    const root = path.join(scratch, 'bare');
    fs.mkdirSync(root);
    assert.deepEqual(build({ root, base: '/offline-library/files/' }).manifest.topics, []);
  });
  test('a bad base and every cap throw', () => {
    const root = mkRoot();
    const f = path.join(root, 'files');
    put(f, 't1', 'a.mp4'); put(f, 't1', 'b.mp4'); put(f, 't2', 'c.mp4');
    assert.throws(() => build({ root, base: 'javascript:x' }), /base must be/);
    assert.throws(() => build({ root, base: '/offline-library/files/', limits: { maxItems: 2, maxTopics: 200, maxBytes: 1e6 } }), /cap of 2/);
    assert.throws(() => build({ root, base: '/offline-library/files/', limits: { maxItems: 10, maxTopics: 1, maxBytes: 1e6 } }), /cap of 1/);
    assert.throws(() => build({ root, base: '/offline-library/files/', limits: { maxItems: 10, maxTopics: 10, maxBytes: 200 } }), /bytes, more than the cap/);
    assert.equal(build({ root, base: '/offline-library/files/' }).count, 3);
  });
  test('a symlinked media file is refused', t => {
    const root = mkRoot();
    const f = path.join(root, 'files');
    put(f, 'ok', 'real.mp4');
    const secret = path.join(scratch, 'secret.txt');
    fs.writeFileSync(secret, 'shadow');
    fs.writeFileSync(path.join(f, 'ok', 'link.mp4.meta.json'), JSON.stringify(SIDE));
    if (!trySymlink(secret, path.join(f, 'ok', 'link.mp4'), 'file')) return t.skip('this OS refuses to create a symlink here');
    const { manifest, warnings } = build({ root, base: '/offline-library/files/' });
    assert.deepEqual(manifest.topics[0].items.map(i => i.file), ['ok/real.mp4']);
    assert.ok(warnings.some(w => w.startsWith('ok/link.mp4: symlink refused')), warnings.join('\n'));
  });
  test('a symlinked sidecar is refused', t => {
    const root = mkRoot();
    const f = path.join(root, 'files');
    put(f, 'ok', 'a.mp4', null);
    const side = path.join(scratch, `side${n}.json`);
    fs.writeFileSync(side, JSON.stringify(SIDE));
    if (!trySymlink(side, path.join(f, 'ok', 'a.mp4.meta.json'), 'file')) return t.skip('this OS refuses to create a symlink here');
    const { manifest, warnings } = build({ root, base: '/offline-library/files/' });
    assert.deepEqual(manifest.topics, []);
    assert.ok(warnings.some(w => w.includes('symlink refused')), warnings.join('\n'));
  });
  test('a symlinked topic directory is refused', t => {
    const root = mkRoot();
    const elsewhere = path.join(scratch, `elsewhere${n}`);
    put(elsewhere, 'x', 'a.mp4');
    if (!trySymlink(path.join(elsewhere, 'x'), path.join(root, 'files', 'linked'), 'dir')) return t.skip('this OS refuses to create a symlink here');
    const { manifest, warnings } = build({ root, base: '/offline-library/files/' });
    assert.deepEqual(manifest.topics, []);
    assert.deepEqual(warnings, ['linked: symlink refused']);
  });
  test('a symlinked files/ directory is refused outright', t => {
    const root = path.join(scratch, `lnroot${++n}`);
    fs.mkdirSync(root);
    const elsewhere = path.join(scratch, `elsewhere-files${n}`);
    fs.mkdirSync(elsewhere);
    if (!trySymlink(elsewhere, path.join(root, 'files'), 'dir')) return t.skip('this OS refuses to create a symlink here');
    assert.throws(() => build({ root, base: '/offline-library/files/' }), /not a plain directory/);
  });
  test('a hard-linked media file or sidecar is refused', () => {
    const root = mkRoot();
    const f = path.join(root, 'files');
    put(f, 'ok', 'real.mp4');
    const other = path.join(scratch, `other${++n}.bin`);
    fs.writeFileSync(other, 'root-only');
    fs.linkSync(other, path.join(f, 'ok', 'linked.mp4'));
    fs.writeFileSync(path.join(f, 'ok', 'linked.mp4.meta.json'), JSON.stringify(SIDE));
    fs.writeFileSync(path.join(f, 'ok', 'side.mp4'), 'x');
    const side = path.join(scratch, `side-hl${n}.json`);
    fs.writeFileSync(side, JSON.stringify(SIDE));
    fs.linkSync(side, path.join(f, 'ok', 'side.mp4.meta.json'));
    const { manifest, warnings } = build({ root, base: '/offline-library/files/' });
    assert.deepEqual(manifest.topics[0].items.map(i => i.file), ['ok/real.mp4']);
    assert.ok(warnings.some(w => w.startsWith('ok/linked.mp4: hard-linked file refused')), warnings.join('\n'));
    assert.ok(warnings.some(w => w.startsWith('ok/side.mp4: sidecar side.mp4.meta.json: hard-linked file refused')), warnings.join('\n'));
  });
});

describe('publish', () => {
  test('moves valid pairs, leaves bad ones with reasons, then the manifest lists them', () => {
    const root = mkRoot();
    const inc = path.join(root, 'incoming');
    put(inc, 'first-aid', 'cpr.mp4', SIDE, 'video');
    put(inc, 'first-aid', 'bad.mp4', { ...SIDE, source_url: 'http://x/' });
    fs.writeFileSync(path.join(inc, 'first-aid', 'topic.meta.json'), JSON.stringify({ title: 'First aid' }));
    put(inc, 'music', 'song.mp3');
    const r = publish({ root });
    assert.deepEqual(r.published.sort(), ['first-aid/cpr.mp4', 'music/song.mp3']);
    assert.equal(r.skipped.length, 1);
    assert.equal(r.skipped[0].path, 'first-aid/bad.mp4');
    assert.match(r.skipped[0].reasons[0], /https/);
    const dst = path.join(root, 'files', 'first-aid', 'cpr.mp4');
    assert.equal(fs.readFileSync(dst, 'utf8'), 'video');
    assert.ok(fs.existsSync(`${dst}.meta.json`));
    assert.ok(fs.existsSync(path.join(root, 'files', 'first-aid', 'topic.meta.json')));
    assert.equal(fs.existsSync(path.join(inc, 'first-aid', 'cpr.mp4')), false);
    assert.ok(fs.existsSync(path.join(inc, 'first-aid', 'bad.mp4')), 'a refused pair stays where it was');
    assert.equal(fs.existsSync(path.join(inc, 'music')), false, 'an emptied topic folder is removed');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(dst).mode & 0o777, 0o644);
      assert.equal(fs.statSync(path.join(root, 'files', 'first-aid')).mode & 0o777, 0o755);
    }
    const m = build({ root, base: '/offline-library/files/' }).manifest;
    assert.deepEqual(m.topics.map(t => [t.title, t.items.length]), [['First aid', 1], ['music', 1]]);
  });
  test('never overwrites without replace; replaces with it', () => {
    const root = mkRoot();
    const inc = path.join(root, 'incoming');
    put(inc, 't', 'a.mp4', SIDE, 'old');
    assert.deepEqual(publish({ root }).published, ['t/a.mp4']);
    put(inc, 't', 'a.mp4', { ...SIDE, title: 'New' }, 'new');
    const r = publish({ root });
    assert.deepEqual(r.published, []);
    assert.deepEqual(r.skipped, [{ path: 't/a.mp4', reasons: ['already published (use --replace)'] }]);
    assert.equal(fs.readFileSync(path.join(root, 'files', 't', 'a.mp4'), 'utf8'), 'old');
    assert.ok(fs.existsSync(path.join(inc, 't', 'a.mp4')));
    assert.deepEqual(publish({ root, replace: true }).published, ['t/a.mp4']);
    assert.equal(fs.readFileSync(path.join(root, 'files', 't', 'a.mp4'), 'utf8'), 'new');
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'files', 't', 'a.mp4.meta.json'), 'utf8')).title, 'New');
  });
  test('across filesystems (EXDEV) it copies, fsyncs, renames and removes the source', () => {
    const root = mkRoot();
    const inc = path.join(root, 'incoming');
    put(inc, 't', 'a.mp4', SIDE, 'bytes');
    const calls = { exdev: 0, fsync: 0 };
    const renameSync = (a, b) => {
      if (path.resolve(a).startsWith(path.resolve(inc))) { calls.exdev++; throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); }
      return fs.renameSync(a, b);
    };
    const fsyncSync = fd => { calls.fsync++; return fs.fsyncSync(fd); };
    const r = publish({ root, fsOps: { renameSync, fsyncSync } });
    assert.deepEqual(r.published, ['t/a.mp4']);
    assert.equal(calls.exdev, 2);
    assert.equal(calls.fsync, 2);
    assert.equal(fs.readFileSync(path.join(root, 'files', 't', 'a.mp4'), 'utf8'), 'bytes');
    assert.equal(fs.existsSync(path.join(inc, 't', 'a.mp4')), false);
    assert.deepEqual(fs.readdirSync(path.join(root, 'files', 't')).filter(x => x.startsWith('.')), [], 'no temp file left');
  });
  test('a failed copy leaves the source and no temp file', () => {
    const root = mkRoot();
    const inc = path.join(root, 'incoming');
    put(inc, 't', 'a.mp4');
    const renameSync = (a, b) => {
      if (path.resolve(a).startsWith(path.resolve(inc))) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
      return fs.renameSync(a, b);
    };
    const fsyncSync = () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
    const r = publish({ root, fsOps: { renameSync, fsyncSync } });
    assert.deepEqual(r.published, []);
    assert.match(r.skipped[0].reasons[0], /disk full/);
    assert.ok(fs.existsSync(path.join(inc, 't', 'a.mp4')));
    assert.ok(fs.existsSync(path.join(inc, 't', 'a.mp4.meta.json')));
    assert.deepEqual(fs.readdirSync(path.join(root, 'files', 't')), []);
  });
  test('--from may not be the files folder; a custom --from works', () => {
    const root = mkRoot();
    assert.throws(() => publish({ root, from: path.join(root, 'files') }), /must not be/);
    assert.throws(() => publish({ root, from: path.join(root, 'files', 't') }), /must not be/);
    const other = path.join(scratch, `home-incoming${n}`);
    put(other, 't', 'a.mp4');
    assert.deepEqual(publish({ root, from: other }).published, ['t/a.mp4']);
  });
  test('a symlink in incoming is refused, not moved', t => {
    const root = mkRoot();
    const inc = path.join(root, 'incoming');
    fs.mkdirSync(path.join(inc, 't'));
    const secret = path.join(scratch, `secret${n}.txt`);
    fs.writeFileSync(secret, 'shadow');
    fs.writeFileSync(path.join(inc, 't', 'a.mp4.meta.json'), JSON.stringify(SIDE));
    if (!trySymlink(secret, path.join(inc, 't', 'a.mp4'), 'file')) return t.skip('this OS refuses to create a symlink here');
    const r = publish({ root });
    assert.deepEqual(r.published, []);
    assert.deepEqual(r.skipped.map(s => [s.path, s.reasons[0]]), [['t/a.mp4', 'symlink refused']]);
    assert.equal(fs.existsSync(path.join(root, 'files', 't', 'a.mp4')), false);
  });
  test('a published symlink in the way is never replaced', t => {
    const root = mkRoot();
    put(path.join(root, 'incoming'), 't', 'a.mp4');
    fs.mkdirSync(path.join(root, 'files', 't'));
    const secret = path.join(scratch, `secret-b${n}.txt`);
    fs.writeFileSync(secret, 'shadow');
    if (!trySymlink(secret, path.join(root, 'files', 't', 'a.mp4'), 'file')) return t.skip('this OS refuses to create a symlink here');
    const r = publish({ root, replace: true });
    assert.deepEqual(r.published, []);
    assert.match(r.skipped[0].reasons[0], /not a regular file/);
    assert.equal(fs.readFileSync(secret, 'utf8'), 'shadow');
  });
  test('a hard-linked upload is refused at the scan and left in place', () => {
    const root = mkRoot();
    const inc = path.join(root, 'incoming');
    fs.mkdirSync(path.join(inc, 't'));
    const secret = path.join(scratch, `secret-hl${++n}.txt`);
    fs.writeFileSync(secret, 'shadow');
    fs.linkSync(secret, path.join(inc, 't', 'a.mp4'));
    fs.writeFileSync(path.join(inc, 't', 'a.mp4.meta.json'), JSON.stringify(SIDE));
    const r = publish({ root });
    assert.deepEqual(r.published, []);
    assert.match(r.skipped[0].reasons[0], /^hard-linked file refused/);
    assert.equal(fs.existsSync(path.join(root, 'files', 't', 'a.mp4')), false);
    assert.ok(fs.existsSync(path.join(inc, 't', 'a.mp4')));
  });

  /**
   * publish with a renameSync that swaps <incoming>/t/a.mp4 via `swap(src)` the moment the
   * media file is moved (after the scan), then either fails with EXDEV (copy path) or renames
   * for real (same filesystem). Every other incoming file gets EXDEV when `exdev` is set.
   */
  function publishWithSwap(swap, { exdev }) {
    const root = mkRoot();
    const inc = path.join(root, 'incoming');
    put(inc, 't', 'a.mp4', SIDE, 'video');
    const media = path.join(inc, 't', 'a.mp4');
    const opens = [];
    const renameSync = (a, b) => {
      const fromInc = path.resolve(a).startsWith(path.resolve(inc));
      if (fromInc && path.resolve(a) === path.resolve(media)) swap(media);
      if (fromInc && exdev) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
      return fs.renameSync(a, b);
    };
    const openSync = (p, flags, mode) => { opens.push([p, flags]); return fs.openSync(p, flags, mode); };
    const r = publish({ root, fsOps: { renameSync, openSync } });
    return { r, root, inc, media, opens, dst: path.join(root, 'files', 't', 'a.mp4') };
  }
  const leftovers = root => fs.readdirSync(path.join(root, 'files', 't')).filter(x => x.startsWith('.'));

  test('copy path: the bytes come from a no-follow descriptor of the scanned file', () => {
    const { r, media, opens, dst, root } = publishWithSwap(() => {}, { exdev: true });
    assert.deepEqual(r.published, ['t/a.mp4']);
    assert.equal(fs.readFileSync(dst, 'utf8'), 'video');
    const srcOpen = opens.find(([p]) => path.resolve(p) === path.resolve(media));
    assert.ok(srcOpen, 'the source is opened as a descriptor, not copied by path');
    if (fs.constants.O_NOFOLLOW !== undefined) assert.ok(srcOpen[1] & fs.constants.O_NOFOLLOW, 'opened with O_NOFOLLOW');
    assert.deepEqual(leftovers(root), []);
  });
  test('copy path: a file swapped in after the scan is refused, nothing published', () => {
    const outside = path.join(scratch, `swap-in${++n}.bin`);
    const { r, media, dst, root } = publishWithSwap(m => { fs.writeFileSync(outside, 'evil'); fs.renameSync(outside, m); }, { exdev: true });
    assert.deepEqual(r.published, []);
    assert.match(r.skipped[0].reasons[0], /changed since the scan/);
    assert.equal(fs.existsSync(dst), false);
    assert.equal(fs.readFileSync(media, 'utf8'), 'evil', 'the swapped file is left where it was');
    assert.deepEqual(leftovers(root), []);
  });
  test('copy path: a hard link swapped in after the scan is refused', () => {
    const secret = path.join(scratch, `swap-hl${++n}.txt`);
    fs.writeFileSync(secret, 'shadow');
    const { r, dst, root } = publishWithSwap(m => { fs.unlinkSync(m); fs.linkSync(secret, m); }, { exdev: true });
    assert.deepEqual(r.published, []);
    assert.match(r.skipped[0].reasons[0], /hard-linked file refused/);
    assert.equal(fs.existsSync(dst), false);
    assert.deepEqual(leftovers(root), []);
  });
  test('copy path: a symlink swapped in after the scan is refused, its target never copied', t => {
    const secret = path.join(scratch, `swap-ln${++n}.txt`);
    fs.writeFileSync(secret, 'shadow');
    let linked = true;
    const { r, dst, root } = publishWithSwap(m => { fs.unlinkSync(m); linked = trySymlink(secret, m, 'file'); if (!linked) fs.writeFileSync(m, 'video'); }, { exdev: true });
    if (!linked) return t.skip('this OS refuses to create a symlink here');
    assert.deepEqual(r.published, []);
    assert.match(r.skipped[0].reasons[0], /symlink refused/);
    assert.equal(fs.existsSync(dst), false);
    assert.deepEqual(leftovers(root), []);
  });
  test('same filesystem: a hard link swapped in during the move is removed, never chmod-ed', () => {
    const secret = path.join(scratch, `swap-rn${++n}.txt`);
    fs.writeFileSync(secret, 'shadow');
    if (process.platform !== 'win32') fs.chmodSync(secret, 0o600);
    const { r, dst } = publishWithSwap(m => { fs.unlinkSync(m); fs.linkSync(secret, m); }, { exdev: false });
    assert.deepEqual(r.published, []);
    assert.match(r.skipped[0].reasons[0], /hard-linked file refused .* while moving; removed/);
    assert.equal(fs.existsSync(dst), false);
    assert.equal(fs.readFileSync(secret, 'utf8'), 'shadow');
    if (process.platform !== 'win32') assert.equal(fs.statSync(secret).mode & 0o777, 0o600, 'the shared inode keeps its mode');
  });
});

describe('writeManifest', () => {
  test('writes manifest.json atomically and leaves no temp file', () => {
    const root = mkRoot();
    put(path.join(root, 'files'), 't', 'a.mp4');
    const { manifest } = build({ root, base: '/offline-library/files/' });
    writeManifest(root, manifest);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')), manifest);
    assert.deepEqual(fs.readdirSync(root).filter(x => x.startsWith('.')), []);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(root, 'manifest.json')).mode & 0o777, 0o644);
    assert.throws(() => writeManifest(root, manifest, { maxBytes: 10 }), /larger than/);
  });
});

describe('CLI', () => {
  test('usage errors exit 2', () => {
    const root = mkRoot();
    for (const args of [[], ['nope'], ['build', '--root', root], ['build', '--base', '/offline-library/files/'],
      ['build', '--root', root, '--base', 'http://x/files/'], ['list', '--root', root, '--replace'], ['publish', '--root'],
      ['build', '--root', root, '--base', '/offline-library/files/', 'extra']]) {
      const r = run(args);
      assert.equal(r.status, 2, `${args.join(' ')}\n${r.stderr}`);
      assert.match(r.stderr, /usage:/);
    }
  });
  test('build writes the manifest; --dry-run only prints it; a missing root exits 1', () => {
    const root = mkRoot();
    put(path.join(root, 'files'), 't', 'a.mp4');
    let r = run(['build', '--root', root, '--base', 'https://dl.example.org/files/', '--dry-run']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).base, 'https://dl.example.org/files/');
    assert.equal(fs.existsSync(path.join(root, 'manifest.json')), false);
    r = run(['build', '--root', root, '--base', 'https://dl.example.org/files/']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /1 item\(s\) in 1 topic\(s\)/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')).topics[0].items[0].file, 't/a.mp4');
    assert.equal(run(['build', '--root', path.join(root, 'nope'), '--base', '/offline-library/files/']).status, 1);
  });
  test('publish keeps the current base, exits 1 when anything was left behind, list prints items', () => {
    const root = mkRoot();
    const inc = path.join(root, 'incoming');
    assert.equal(run(['build', '--root', root, '--base', 'https://dl.example.org/files/']).status, 0);
    put(inc, 't', 'a.mp4');
    let r = run(['publish', '--root', root]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /published 1, skipped 0/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')).base, 'https://dl.example.org/files/');
    put(inc, 't', 'b.mp4', { ...SIDE, licence: 'GPL' });
    r = run(['publish', '--root', root]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /skipped t\/b\.mp4: licence must be/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')).topics[0].items.length, 1, 'the manifest is still rebuilt');
    r = run(['list', '--root', root]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^t\/a\.mp4\t1 KB\tCC-BY-4\.0\tCPR basics$/m);
  });
});
