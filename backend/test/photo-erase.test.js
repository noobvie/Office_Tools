'use strict';

// js/photo-erase.js: which squares of a photo are filled, where the hole is, and that fine detail comes from the
// right place. How well the network fills a hole needs real photos and a browser.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { SIDE, areasOf, holeOf, addDetail } = require('../../js/photo-erase.js');

/** A mask with these boxes [x, y, width, height] marked. */
function marks(width, height, ...boxes) {
  const alpha = new Uint8Array(width * height);
  for (const [x, y, w, h] of boxes) for (let row = y; row < y + h; row++) alpha.fill(255, row * width + x, row * width + x + w);
  return { width, height, alpha };
}

describe('areasOf', () => {
  test('nothing marked: nothing to do', () => {
    assert.deepEqual(areasOf(marks(100, 80), { width: 100, height: 80 }), []);
  });

  test('a small place gets a square as sharp as the network can show', () => {
    assert.deepEqual(areasOf(marks(1600, 1200, [790, 590, 20, 20]), { width: 1600, height: 1200 }), [{ x: 544, y: 344, side: SIDE }]);
  });

  test('a large place gets surroundings, in pixels of the photo', () => {
    const [area] = areasOf(marks(1500, 1000, [600, 400, 300, 100]), { width: 6000, height: 4000 });
    assert.equal(area.side, 2880);
    assert.deepEqual([area.x + area.side / 2, area.y + area.side / 2], [3000, 1800]);
  });

  test('every marked pixel is in a square, and squares begin inside the photo', () => {
    const size = { width: 4000, height: 3000 }, boxes = [[0, 0, 12, 9], [790, 0, 10, 600], [400, 300, 30, 30], [1, 590, 5, 10]];
    const areas = areasOf(marks(800, 600, ...boxes), size);
    for (const { x, y, side } of areas) assert.ok(x >= 0 && y >= 0 && (x + side <= size.width || x === 0) && (y + side <= size.height || y === 0));
    for (const [x, y, w, h] of boxes) {
      assert.ok(areas.some(a => a.x <= x * 5 && a.y <= y * 5 && a.x + a.side >= (x + w) * 5 && a.y + a.side >= (y + h) * 5), `${x}, ${y}`);
    }
  });

  test('places close together are one job, those far apart are not', () => {
    const size = { width: 1600, height: 1200 };
    assert.equal(areasOf(marks(1600, 1200, [100, 100, 20, 20], [160, 130, 20, 20], [220, 100, 20, 20]), size).length, 1);
    assert.equal(areasOf(marks(1600, 1200, [100, 100, 20, 20], [1400, 1000, 20, 20]), size).length, 2);
  });

  test('a photo that is smaller or narrower than the square', () => {
    assert.deepEqual(areasOf(marks(200, 100, [90, 40, 10, 10]), { width: 200, height: 100 }), [{ x: 0, y: 0, side: 200 }]);
    assert.deepEqual(areasOf(marks(100, 1000, [40, 900, 20, 20]), { width: 100, height: 1000 }), [{ x: 0, y: 488, side: SIDE }]);
  });
});

describe('holeOf', () => {
  const side = 64, { alpha } = marks(side, side, [20, 20, 10, 10]), { hole, cover } = holeOf(alpha, side);

  test('the hole is a little larger than what was marked', () => {
    assert.equal(hole.reduce((sum, v) => sum + v, 0), 18 * 18);
    assert.equal(hole[16 * side + 16], 1);
    assert.equal(hole[15 * side + 16], 0);
  });

  test('all of the hole is covered, and that fades out next to it', () => {
    const row = [...cover.slice(24 * side, 25 * side)];
    assert.ok(row.slice(16, 34).every(v => v === 1));
    for (let x = 34; x < 40; x++) assert.ok(row[x] <= row[x - 1]);
    assert.ok(row[35] > 0 && row[35] < 1);
    assert.equal(row[40], 0);
  });
});

describe('addDetail', () => {
  const side = 64, scale = 4, large = side * scale, all = { width: side, height: side };

  /** A picture where the left half has fine stripes that the small copy does not show; the hole is in it. */
  function striped(hole) {
    const small = new Uint8ClampedArray(side * side * 4), sharp = new Uint8ClampedArray(large * large * 4);
    const base = x => (x < side / 2 ? 100 : 180);
    for (let i = 0; i < side * side; i++) small.fill(base(i % side), i * 4, i * 4 + 4);
    for (let i = 0; i < large * large; i++) {
      const x = i % large, y = (i - x) / large, inHole = hole[(y / scale | 0) * side + (x / scale | 0)];
      sharp.fill(inHole ? 0 : base(x / scale) + (x < large / 2 ? (y % 4 < 2 ? 20 : -20) : 0), i * 4, i * 4 + 4);
    }
    return { small, sharp };
  }
  const at = (picture, x, y) => picture[(y * large + x) * 4];

  test('stripes go on through the hole, and nothing of what was there stays', () => {
    const holes = holeOf(marks(side, side, [10, 24, 8, 12]).alpha, side), { small, sharp } = striped(holes.hole);
    const patch = addDetail(small, sharp, large, holes, all, side);
    let least = 255, most = 0;
    for (let y = 100; y < 140; y++) {
      least = Math.min(least, at(patch, 56, y));
      most = Math.max(most, at(patch, 56, y));
    }
    assert.ok(least >= 75 && most <= 125, `${least} to ${most}`);
    assert.ok(most - least > 20, `${least} to ${most}`);
  });

  test('a plain place stays plain', () => {
    const holes = holeOf(marks(side, side, [44, 24, 8, 12]).alpha, side), { small, sharp } = striped(holes.hole);
    const patch = addDetail(small, sharp, large, holes, all, side);
    for (let y = 100; y < 140; y++) assert.ok(Math.abs(at(patch, 192, y) - 180) <= 1);
  });

  test('transparent where the photo stays', () => {
    const holes = holeOf(marks(side, side, [10, 24, 8, 12]).alpha, side), { small, sharp } = striped(holes.hole);
    const patch = addDetail(small, sharp, large, holes, all, side);
    assert.equal(patch[(10 * large + 10) * 4 + 3], 0);
    assert.equal(patch[(120 * large + 56) * 4 + 3], 255);
  });

  test('works when everything is marked', () => {
    const holes = holeOf(marks(side, side, [0, 0, side, side]).alpha, side), { small, sharp } = striped(holes.hole);
    const patch = addDetail(small, sharp, large, holes, all, side);
    assert.equal(at(patch, 20, 20), 100);
    assert.equal(at(patch, 200, 20), 180);
  });
});
