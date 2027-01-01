'use strict';

// js/photo-tap.js: which part of a photo the network looks at, and how its numbers become masks. Whether it finds
// what a person means needs real photos and a browser.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { SIDE, SMALL, areaFor, lightOf, choicesFrom } = require('../../js/photo-tap.js');

describe('areaFor', () => {
  const photo = { width: 6000, height: 4000 }, all = { x: 0, y: 0, ...photo };
  const seen = { x: 2000, y: 1000, width: 1000, height: 800 };

  test('all of the photo while most of it is seen', () => {
    assert.deepEqual(areaFor({ x: 10, y: 10 }, all, photo), all);
    assert.deepEqual(areaFor({ x: 10, y: 10 }, { x: 100, y: 100, width: 5000, height: 3000 }, photo), all);
  });

  test('zoomed in: what is seen and a little around it', () => {
    assert.deepEqual(areaFor({ x: 2500, y: 1400 }, seen, photo), { x: 1900, y: 920, width: 1200, height: 960 });
  });

  test('stays inside the photo, and is never tiny', () => {
    assert.deepEqual(areaFor({ x: 5990, y: 5 }, { x: 5900, y: 0, width: 100, height: 60 }, photo), { x: 5872, y: 0, width: 128, height: 128 });
    assert.deepEqual(areaFor({ x: 5, y: 5 }, { x: 0, y: 0, width: 20, height: 20 }, { width: 100, height: 90 }), { x: 0, y: 0, width: 100, height: 90 });
  });

  test('the area of the tap before is taken again while it is as good', () => {
    const last = areaFor({ x: 2500, y: 1400 }, seen, photo);
    assert.equal(areaFor({ x: 2600, y: 1500 }, { ...seen, x: 2100 }, photo, last), last);
    assert.notEqual(areaFor({ x: 3090, y: 1500 }, { ...seen, x: 2600 }, photo, last), last);               // too near its border
    assert.notEqual(areaFor({ x: 2500, y: 1400 }, { x: 2300, y: 1300, width: 400, height: 300 }, photo, last), last);     // closer now
    assert.deepEqual(areaFor({ x: 2500, y: 1400 }, all, photo, last), all);
  });

  test('at the border of the photo nothing is missing', () => {
    const last = { x: 0, y: 0, width: 1200, height: 960 };
    assert.equal(areaFor({ x: 2, y: 3 }, { x: 0, y: 0, width: 1000, height: 800 }, photo, last), last);
  });
});

describe('choicesFrom', () => {
  /** What the network gives for circles [x, y, radius] in a small mask. */
  const guess = (...circles) => Float32Array.from({ length: SMALL * SMALL }, (_, i) => {
    const x = i % SMALL, y = (i - x) / SMALL;
    return Math.max(...circles.map(([cx, cy, r]) => Math.max(-8, Math.min(8, (r - Math.hypot(x - cx, y - cy)) * 2))));
  });
  const join = (...masks) => { const all = new Float32Array(masks.length * SMALL * SMALL); masks.forEach((m, k) => all.set(m, k * SMALL * SMALL)); return all; };
  const plain = lightOf(new Uint8ClampedArray(SIDE * SIDE * 4).fill(128)), point = { x: 0.5, y: 0.5 }, scale = SIDE / SMALL;
  const at = ({ alpha }, x, y) => alpha[Math.round(y * scale) * SIDE + Math.round(x * scale)];
  const count = ({ alpha }) => alpha.reduce((sum, v) => sum + (v > 127 ? 1 : 0), 0);

  test('the smallest first, and the one with the best score is told', () => {
    const { choices, best } = choicesFrom(join(guess([128, 128, 90]), guess([128, 128, 20]), guess([128, 128, 50])), Float32Array.of(0.2, 0.3, 0.9), point, plain);
    assert.equal(choices.length, 3);
    assert.equal(best, 1);
    assert.ok(count(choices[0]) < count(choices[1]) && count(choices[1]) < count(choices[2]));
  });

  test('guesses that are nearly the same count once, empty ones not at all', () => {
    const { choices, best } = choicesFrom(join(guess([128, 128, 50]), guess([128, 128, 51]), guess([128, 128, -20])), Float32Array.of(0.5, 0.6, 0.9), point, plain);
    assert.equal(choices.length, 1);
    assert.equal(best, 0);
    assert.deepEqual(choicesFrom(guess([9, 9, -20]), Float32Array.of(1), point, plain), { choices: [], best: -1 });
  });

  test('a mask has the size of the thing, full inside and empty outside', () => {
    const { choices: [mask] } = choicesFrom(guess([128, 100, 40]), Float32Array.of(1), { x: 0.5, y: 0.4 }, plain);
    assert.equal(mask.alpha.length, SIDE * SIDE);
    assert.equal(at(mask, 128, 100), 255);
    assert.equal(at(mask, 128, 100 + 48), 0);
    const wanted = Math.PI * (40 * scale) ** 2;
    assert.ok(Math.abs(count(mask) - wanted) < 0.06 * wanted, `${count(mask)}, not ${wanted}`);
  });

  test('crumbs are left out, but never what was tapped; small holes are closed, large ones not', () => {
    const body = [100, 100, 50], crumb = [220, 220, 5];
    const [far] = choicesFrom(guess(body, crumb), Float32Array.of(1), { x: 100 / SMALL, y: 100 / SMALL }, plain).choices;
    assert.equal(at(far, 220, 220), 0);
    const [tapped] = choicesFrom(guess(body, crumb), Float32Array.of(1), { x: 220.5 / SMALL, y: 220.5 / SMALL }, plain).choices;
    assert.ok(at(tapped, 220, 220) > 127);
    const holed = r => { const g = guess(body), h = guess([100, 100, r]); return g.map((v, i) => Math.min(v, -h[i])); };
    assert.equal(at(choicesFrom(holed(3), Float32Array.of(1), point, plain).choices[0], 100, 100), 255);
    assert.equal(at(choicesFrom(holed(20), Float32Array.of(1), point, plain).choices[0], 100, 100), 0);
  });

  test('the edge goes where the photo has one', () => {
    const border = 132 * scale + 2, rgba = new Uint8ClampedArray(SIDE * SIDE * 4);       // the network says 131
    for (let i = 0; i < SIDE * SIDE; i++) rgba.fill(i % SIDE < border ? 200 : 40, i * 4, i * 4 + 4);
    const half = Float32Array.from({ length: SMALL * SMALL }, (_, i) => Math.max(-8, Math.min(8, 131 - (i % SMALL))));
    const [mask] = choicesFrom(half, Float32Array.of(1), { x: 0.2, y: 0.5 }, lightOf(rgba)).choices, row = 500 * SIDE;
    assert.ok(mask.alpha[row + border - 2] - mask.alpha[row + border + 1] > 100);
  });

  test('a thing at the border of the picture', () => {
    const [mask] = choicesFrom(guess([0, 255, 30]), Float32Array.of(1), { x: 0, y: 1 }, plain).choices;
    assert.equal(mask.alpha[(SIDE - 1) * SIDE], 255);
  });
});
