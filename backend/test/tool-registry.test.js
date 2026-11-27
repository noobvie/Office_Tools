'use strict';

// lib/tool-registry.js — the one OT_TOOLS parser — and the draft filter in js/common.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const registry = require('../lib/tool-registry');

const COMMON_JS = path.join(__dirname, '..', '..', 'js', 'common.js');
const wrap = body => `/* header */\nconst X = 1;\nconst OT_TOOLS = [\n${body}\n];\nwindow.after = OT_TOOLS.length;\n`;

describe('tool-registry.parse', () => {
  test('returns the normalised shape', () => {
    const [t] = registry.parse(wrap(`  { name: 'A', path: 'a', cat: '🧮 Calculators', icon: '🔢', desc: 'Adds' },`));
    assert.deepEqual(t, { name: 'A', path: 'a', cat: '🧮 Calculators', icon: '🔢', desc: 'Adds', isNew: false, release: null });
  });

  test('a comma, quotes and braces inside a desc do not break it', () => {
    const list = registry.parse(wrap([
      `  { name: 'One', path: 'one', cat: 'c', icon: 'i', desc: 'Trig, logs, "powers", {roots}; and [more]' },`,
      `  { name: 'Two', path: 'two', cat: 'c', icon: 'i', desc: "Ohm's Law, two of: watts, volts" },`,
    ].join('\n')));
    assert.equal(list.length, 2);
    assert.equal(list[0].desc, 'Trig, logs, "powers", {roots}; and [more]');
    assert.equal(list[1].desc, "Ohm's Law, two of: watts, volts");
  });

  test('isNew is true only for a literal true', () => {
    const list = registry.parse(wrap([
      `  { name: 'A', path: 'a', cat: 'c', icon: 'i', desc: 'd', isNew: true },`,
      `  { name: 'B', path: 'b', cat: 'c', icon: 'i', desc: 'd', isNew: 'yes' },`,
      `  { name: 'C', path: 'c', cat: 'c', icon: 'i', desc: 'd' },`,
    ].join('\n')));
    assert.deepEqual(list.map(t => t.isNew), [true, false, false]);
  });

  test('the release flag is passed through; absent means null', () => {
    const list = registry.parse(wrap([
      `  { name: 'A', path: 'a', cat: 'c', icon: 'i', desc: 'd', release: 'draft' },`,
      `  { name: 'B', path: 'b', cat: 'c', icon: 'i', desc: 'd' },`,
      `  { name: 'C', path: 'c', cat: 'c', icon: 'i', desc: 'd', release: 'beta' },`,
    ].join('\n')));
    assert.deepEqual(list.map(t => t.release), ['draft', null, 'beta']);
  });

  test('a missing field stays undefined so the caller can report it', () => {
    const [t] = registry.parse(wrap(`  { name: 'A', path: 'a' },`));
    assert.equal(t.desc, undefined);
    assert.equal(t.cat, undefined);
  });

  test('no OT_TOOLS array: throws', () => {
    assert.throws(() => registry.parse('const OTHER = [1];'), /could not find/);
    assert.throws(() => registry.parse(''), /could not find/);
  });

  test('OT_TOOLS that is not an array literal of objects: throws', () => {
    assert.throws(() => registry.parse(wrap(`  'just a string',`)), /OT_TOOLS\[0\] is not an object/);
    assert.throws(() => registry.parse(wrap(`  null,`)), /is not an object/);
  });

  test('code in the array cannot reach the host (empty sandbox)', () => {
    assert.throws(() => registry.parse(wrap(`  { name: process.exit(7), path: 'a' },`)), /process is not defined/);
  });

  test('parseWithLine reports where the array starts', () => {
    assert.equal(registry.parseWithLine(wrap(`  { name: 'A', path: 'a' },`)).line, 3);
  });
});

describe('tool-registry files and ids', () => {
  test('loadFromFile reads the real js/common.js: unique well-formed paths', () => {
    const list = registry.loadFromFile(COMMON_JS);
    assert.ok(list.length > 100, `only ${list.length} tools`);
    const paths = list.map(t => t.path);
    assert.equal(new Set(paths).size, paths.length, 'duplicate path');
    for (const t of list) {
      assert.match(t.path, /^[a-z0-9-]+$/);
      assert.ok(t.name && t.cat && t.icon && t.desc, `${t.path} is missing a field`);
    }
  });

  test('loadFromFile throws on a missing file', () => {
    assert.throws(() => registry.loadFromFile(path.join(os.tmpdir(), 'no-such-common.js')), /ENOENT/);
  });

  test('ids: well-formed paths, drafts excluded unless asked', () => {
    const list = registry.parse(wrap([
      `  { name: 'A', path: 'a', cat: 'c', icon: 'i', desc: 'd' },`,
      `  { name: 'D', path: 'dr-1', cat: 'c', icon: 'i', desc: 'd', release: 'draft' },`,
      `  { name: 'B', path: '../etc', cat: 'c', icon: 'i', desc: 'd' },`,
      `  { name: 'C', path: 'UPPER', cat: 'c', icon: 'i', desc: 'd' },`,
      `  { name: 'E', cat: 'c', icon: 'i', desc: 'd' },`,
    ].join('\n')));
    assert.deepEqual([...registry.ids(list)], ['a']);
    assert.deepEqual([...registry.ids(list, { drafts: true })].sort(), ['a', 'dr-1']);
  });

  test('loadFromToolsDirs reads js/common.js beside the first usable tools/ dir', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-reg-'));
    try {
      const good = path.join(root, 'good');
      fs.mkdirSync(path.join(good, 'tools'), { recursive: true });
      fs.mkdirSync(path.join(good, 'js'));
      fs.writeFileSync(path.join(good, 'js', 'common.js'), wrap(`  { name: 'A', path: 'a', cat: 'c', icon: 'i', desc: 'd' },`));
      const broken = path.join(root, 'broken');
      fs.mkdirSync(path.join(broken, 'tools'), { recursive: true });
      fs.mkdirSync(path.join(broken, 'js'));
      fs.writeFileSync(path.join(broken, 'js', 'common.js'), 'not a registry');
      const list = registry.loadFromToolsDirs([path.join(root, 'missing', 'tools'), path.join(broken, 'tools'), path.join(good, 'tools')]);
      assert.deepEqual(list.map(t => t.path), ['a']);
      assert.equal(registry.loadFromToolsDirs([path.join(root, 'missing', 'tools'), path.join(broken, 'tools')]), null);
      assert.equal(registry.loadFromToolsDirs([]), null);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('the repo checkout resolves through the same candidate shape the server uses', () => {
    const list = registry.loadFromToolsDirs([path.join(__dirname, '..', '..', 'tools')]);
    assert.ok(list && list.length > 100);
    assert.ok(registry.ids(list).has('pomodoro'));
  });
});

describe('js/common.js draft filter', () => {
  const src = fs.readFileSync(COMMON_JS, 'utf8');
  const filterLine = /^for \(let i = OT_TOOLS\.length - 1;.*release === 'draft'.*$/m.exec(src);

  test('the filter statement is present, right after the array', () => {
    assert.ok(filterLine, 'draft filter line missing from js/common.js');
    assert.ok(src.indexOf(filterLine[0]) > src.indexOf('const OT_TOOLS'));
  });

  test('it removes drafts in place and keeps order', () => {
    const ctx = vm.createContext({});
    vm.runInContext(`const OT_TOOLS = [{path:'a'},{path:'d1',release:'draft'},{path:'b'},{path:'d2',release:'draft'}];\n${filterLine[0]}\nglobalThis.out = OT_TOOLS.map(t => t.path);`, ctx);
    assert.deepEqual([...ctx.out], ['a', 'b']);
  });
});

describe('tool-registry: where the deployed site is', () => {
  test('defaultToolsDirs: TOOLS_DIR first, then the web root, then the repo', () => {
    const d = registry.defaultToolsDirs({ TOOLS_DIR: ' /srv/x/tools ' });
    assert.equal(d[0], '/srv/x/tools');
    assert.equal(d[1], '/var/www/office-tools/tools');
    assert.equal(d[2], path.join(__dirname, '..', '..', 'tools'));
    assert.equal(registry.defaultToolsDirs({}).length, 2);
  });
  test('findToolsDir: the first candidate with js/common.js beside it, absolute', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-reg-'));
    try {
      fs.mkdirSync(path.join(root, 'b', 'tools'), { recursive: true });
      fs.mkdirSync(path.join(root, 'b', 'js'));
      fs.writeFileSync(path.join(root, 'b', 'js', 'common.js'), '');
      assert.equal(registry.findToolsDir([path.join(root, 'a', 'tools'), path.join(root, 'b', 'tools')]), path.join(root, 'b', 'tools'));
      assert.equal(registry.findToolsDir([path.join(root, 'a', 'tools')]), null);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
