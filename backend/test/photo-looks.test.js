'use strict';

// js/photo-lut.js and js/photo-looks.js: applying a color table, reading .cube files, and what every look
// has to keep to. Whether a look is beautiful needs a person and real photos.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const Lut = require('../../js/photo-lut.js');
const Looks = require('../../js/photo-looks.js');
const E = require('../../js/photo-enhance.js');

/* ---- helpers ---- */

/** Pixels of random colors and alpha, the same ones each time. */
function noise(count, seed = 7) {
  const random = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296; };
  return Uint8ClampedArray.from({ length: count * 4 }, () => random() * 256);
}
const applied = (rgba, lut, strength) => { const out = rgba.slice(); Lut.apply(out, lut, strength); return out; };
const one = (lut, ...rgb) => [...applied(Uint8ClampedArray.of(...rgb, 255), lut)].slice(0, 3);
const plain = (r, g, b) => [r, g, b];
const negative = (r, g, b) => [1 - r, 1 - g, 1 - b];
const largestDifference = (a, b) => a.reduce((max, v, i) => Math.max(max, Math.abs(v - b[i])), 0);
const luma = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** The text of a .cube file. */
function cube(size, colour, { head = [], kind = 'LUT_3D_SIZE', end = '\n' } = {}) {
  const lines = [...head, `${kind} ${size}`], last = size - 1;
  if (kind === 'LUT_1D_SIZE') for (let i = 0; i < size; i++) lines.push(colour(i / last, i / last, i / last).join(' '));
  else for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) lines.push(colour(r / last, g / last, b / last).join(' '));
  return lines.join(end) + end;
}

/* ---- tables ---- */

describe('applying a table', () => {
  test('a table that changes nothing changes no byte, at any size', () => {
    const photo = noise(20000);
    for (const size of [2, 17, 33, 65]) assert.deepEqual(applied(photo, Lut.fromFormula(plain, size)), photo, String(size));
  });
  test('all 256 values of a channel are exact with a straight formula', () => {
    const ramp = Uint8ClampedArray.from({ length: 1024 }, (_, i) => (i % 4 === 3 ? 255 : i >> 2));
    assert.deepEqual(applied(ramp, Lut.fromFormula(negative)), ramp.map((v, i) => (i % 4 === 3 ? 255 : 255 - v)));
  });
  test('red, green and blue are not mixed up', () => {
    const lut = Lut.fromFormula((r, g, b) => [g, b, r], 5);
    assert.deepEqual(one(lut, 10, 100, 200), [100, 200, 10]);
    assert.deepEqual(one(lut, 200, 100, 10), [100, 10, 200]);
    assert.deepEqual(one(lut, 100, 200, 10), [200, 10, 100]);
  });
  test('every order of the three values is interpolated', () => {
    const lut = Lut.fromFormula((r, g, b) => [r * 0.5 + g * 0.3, g * 0.7 + b * 0.2, b * 0.9 + r * 0.1], 9);
    for (const [r, g, b] of [[30, 20, 10], [30, 10, 20], [20, 10, 30], [10, 20, 30], [10, 30, 20], [20, 30, 10], [25, 25, 25]]) {
      const want = [r * 0.5 + g * 0.3, g * 0.7 + b * 0.2, b * 0.9 + r * 0.1];
      assert.ok(largestDifference(one(lut, r, g, b), want) <= 0.501, `${[r, g, b]}`);
    }
  });
  test('strength mixes with the photo, 0 leaves it alone, and alpha always stays', () => {
    const photo = noise(500), lut = Lut.fromFormula(negative);
    assert.deepEqual(applied(photo, lut, 0), photo);
    assert.deepEqual(applied(photo, lut, 0.25).filter((_, i) => i % 4 === 3), photo.filter((_, i) => i % 4 === 3));
    assert.deepEqual([...applied(Uint8ClampedArray.of(200, 100, 0, 9), lut, 0.2)], [171, 111, 51, 9]);
  });
});

/* ---- .cube files ---- */

describe('reading a .cube file', () => {
  const swap = (r, g, b) => [b, r, g];
  test('a 3D table, with comments, title, blank lines and any line ends', () => {
    for (const end of ['\n', '\r\n', '\r']) {
      const lut = Lut.parseCube('\uFEFF' + cube(3, swap, { end, head: ['# made by hand', 'TITLE "A 1 2 3"', '', 'LUT_IN_VIDEO_RANGE'] }));
      assert.equal(lut.size, 3);
      assert.deepEqual(one(lut, 10, 100, 200), [200, 10, 100]);
    }
  });
  test('it does what the same formula does', () => {
    const photo = noise(3000), formula = (r, g, b) => [r * r, Math.sqrt(g), b * 0.5 + r * 0.2];
    assert.ok(largestDifference(applied(photo, Lut.parseCube(cube(17, formula))), applied(photo, Lut.fromFormula(formula, 17))) <= 1);
  });
  test('a 1D curve is as fine as the file has it', () => {
    const lut = Lut.parseCube(cube(1024, (r, g, b) => [r * r, g, 1 - b], { kind: 'LUT_1D_SIZE' }));
    for (let v = 0; v < 256; v++) {
      const want = Uint8ClampedArray.of((v / 255) ** 2 * 255, v, 255 - v);
      assert.ok(largestDifference(one(lut, v, v, v), want) <= 1, String(v));
    }
  });
  test('an input range other than 0 to 1', () => {
    const lut = Lut.parseCube(cube(2, plain, { head: ['DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 2 2 2'] }));
    assert.deepEqual(one(lut, 200, 100, 0), [100, 50, 0]);
    const half = Lut.parseCube(cube(2, plain, { head: ['LUT_3D_INPUT_RANGE 0.0 0.5'] }));
    assert.deepEqual(one(half, 100, 200, 0), [200, 255, 0]);
  });
  test('a curve and a table in one file: the curve comes first', () => {
    const curve = cube(2, negative, { kind: 'LUT_1D_SIZE' }).split('\n'), table = cube(2, swap).split('\n');
    const lut = Lut.parseCube([curve[0], table[0], ...curve.slice(1), ...table.slice(1)].join('\n'));
    assert.deepEqual(one(lut, 0, 55, 255), [0, 255, 200]);
  });
  test('values far outside 0 to 1 are cut off in the photo', () => {
    assert.deepEqual(one(Lut.parseCube(cube(2, () => [-3, 1e30, 0.5])), 9, 9, 9), [0, 255, 128]);
  });
  test('errors say what is wrong', () => {
    const good = cube(3, plain), lines = good.trim().split('\n');
    const says = (text, pattern) => assert.throws(() => Lut.parseCube(text), pattern);
    says('', /not a \.cube LUT/);
    says('<!DOCTYPE html>\n<p>404', /not a \.cube LUT/);
    says('0 0 0\n1 1 1\n', /not a \.cube LUT/);
    says(lines.slice(0, -1).join('\n'), /incomplete: it has 26 colors instead of 27/);
    says(good + '1 1 1\n', /damaged: it has 28 colors instead of 27/);
    says(good.replace('0.5 0 0', '0.5 0'), /^Error: Line 3 of this LUT is damaged/);
    says(good.replace('0.5 0 0', '0,5 0 0'), /Line 3 /);
    says('LUT_3D_SIZE 129\n', /has 129 steps, and the editor can use up to 65/);
    for (const size of ['1', '0', '-5', '2.5', 'x', '']) says(`LUT_3D_SIZE ${size}\n`, /Line 1 of this LUT is damaged/);
    says(cube(2, plain, { head: ['DOMAIN_MIN 1 1 1'] }), /input range is empty/);
  });
});

/* ---- looks ---- */

describe('our own looks', () => {
  const own = Looks.RECIPES.map(r => ({ ...r, lut: Looks.settingsOf({ id: r.id, strength: 100 }).lut }));
  const photo = noise(8000);
  const isGrey = ({ mix, shadows, lights }) => mix && !shadows && !lights;

  test('15 looks with ids and names of their own', () => {
    assert.equal(own.length, 15);
    for (const key of ['id', 'name']) assert.equal(new Set(own.map(r => r[key])).size, 15);
  });
  test('each one changes a photo, and in its own way', () => {
    const results = own.map(({ lut }) => applied(photo, lut));
    const distance = (a, b) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;
    results.forEach((a, i) => {
      assert.ok(distance(a, photo) > 2, own[i].name);
      results.slice(i + 1).forEach((b, k) => assert.ok(distance(a, b) > 1.5, `${own[i].name} is like ${own[i + 1 + k].name}`));
    });
  });
  test('a brighter grey never becomes darker, so no light or shadow is turned around', () => {
    for (const { name, lut } of own) {
      let before = -1;
      for (let v = 0; v < 256; v++) {
        const y = luma(one(lut, v, v, v));
        assert.ok(y >= before - 0.5, `${name} at ${v}`);
        before = y;
      }
    }
  });
  test('black stays dark, white stays light, and neither gets a strong tint', () => {
    for (const { name, lut } of own) {
      const black = one(lut, 0, 0, 0), white = one(lut, 255, 255, 255);
      assert.ok(luma(black) < 35 && luma(white) > 225, name);
      for (const c of [black, white]) assert.ok(Math.max(...c) - Math.min(...c) <= 30, `${name} ${c}`);
    }
  });
  test('the table is as good as the formula', () => {
    for (const recipe of own) {
      const formula = Looks.formulaOf(recipe), out = applied(photo, recipe.lut);
      let sum = 0;
      for (let i = 0; i < photo.length; i += 4) {
        const want = formula(photo[i] / 255, photo[i + 1] / 255, photo[i + 2] / 255);
        want.forEach((v, c) => { sum += Math.abs(v * 255 - out[i + c]); });
      }
      assert.ok(sum / (photo.length / 4 * 3) < 1, `${recipe.name}: ${sum / (photo.length / 4 * 3)}`);
    }
  });
  test('neighbouring colors stay neighbours: nothing tears in a smooth sky', () => {
    for (const { name, lut } of own) {
      for (let v = 0; v < 255; v++) {
        for (const at of [x => [x, 128, 255 - x], x => [90, x, 200], x => [x, x, 60], x => [200, 90, x]]) {
          assert.ok(largestDifference(one(lut, ...at(v)), one(lut, ...at(v + 1))) <= 7, `${name} at ${at(v)}`);
        }
      }
    }
  });
  test('black and white has no color at all', () => {
    const grey = own.filter(isGrey);
    assert.equal(grey.length, 2);
    for (const { lut } of grey) {
      const out = applied(photo, lut);
      for (let i = 0; i < out.length; i += 4) assert.ok(out[i] === out[i + 1] && out[i] === out[i + 2]);
    }
  });
});

describe('looks as settings', () => {
  test('nothing for no look and for strength 0; the table is made once', () => {
    assert.equal(Looks.settingsOf(null), null);
    assert.equal(Looks.settingsOf({ id: 'film', strength: 0 }), null);
    const a = Looks.settingsOf({ id: 'film', strength: 100 }), b = Looks.settingsOf({ id: 'film', strength: 40 });
    assert.equal(a.lut, b.lut);
    assert.deepEqual([a.strength, b.strength], [1, 0.4]);
    assert.throws(() => Looks.settingsOf({ id: 'nope', strength: 1 }), /does not exist/);
  });
  test("the user's own LUTs: the same one twice is one, another one of that name is not, and there is an end", () => {
    const lut = k => Lut.fromFormula((r, g, b) => [r * k, g, b], 2);
    const id = Looks.add('Mine', lut(0.5));
    assert.equal(Looks.add('Mine', lut(0.5)), id);
    assert.notEqual(Looks.add('Mine', lut(0.6)), id);
    assert.equal(Looks.nameOf(id), 'Mine');
    assert.deepEqual(Looks.list.slice(-2).map(l => l.name), ['Mine', 'Mine']);
    assert.deepEqual(one(Looks.settingsOf({ id, strength: 100 }).lut, 200, 9, 9), [100, 9, 9]);
    assert.throws(() => { for (let i = 0; i < 40; i++) Looks.add('L' + i, lut(0.1)); }, /up to 30 LUTs/);
    assert.equal(Looks.list.length, 45);
    assert.equal(Looks.add('Mine', lut(0.5)), id);
  });
  test('it works between Auto Enhance and the sliders', () => {
    const auto = E.atStrength({ black: 0, white: 1, gamma: 0.5, curve: 0, wb: [1, 1, 1], sat: 1, sharpen: 0 }, 1);
    const look = { id: 'x', strength: 1, lut: Lut.fromFormula(negative) }, adj = { brightness: 50 };
    const photo = noise(64), want = photo.slice(), all = { auto, look, adj };
    E.applyTone(want, auto);
    Lut.apply(want, look.lut);
    E.applyManual(want, adj);
    assert.deepEqual(E.render(photo.slice(), 8, 8, all), want);
    assert.equal(E.atScale(all, 0.1).look, look);
    assert.equal(E.bandPadding({ look }), 0);
    assert.equal(E.isNeutral({ look }), false);
    assert.equal(E.isNeutral({ look: { ...look, strength: 0 } }), true);
  });
  test('the key tells looks and strengths apart, and leaves the table out', () => {
    const key = (id, strength) => E.keyOf({ auto: null, look: Looks.settingsOf({ id, strength }), adj: {} });
    assert.equal(new Set([key('film', 100), key('film', 90), key('cool', 100)]).size, 3);
    assert.ok(key('film', 100).length < 100);
  });
});
