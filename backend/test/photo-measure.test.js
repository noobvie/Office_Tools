'use strict';

// What the photo editor reads from the pixels for its Quick edits (pe-measure.js): the subject and its head, the
// frame for a goal, a tilted photo and an empty border. The pictures are drawn here.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const M = require('../../tools/photo-editor/pe-measure.js');

const picture = (width, height, colorAt) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i += 4) data.set([...colorAt(x, y), 255], i);
  return { width, height, data };
};
const maskOf = (width, height, isIn) => {
  const alpha = new Uint8Array(width * height);
  for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i++) alpha[i] = isIn(x, y) ? 255 : 0;
  return { width, height, alpha };
};
const near = (a, b, by) => assert.ok(Math.abs(a - b) <= by, `${a} instead of ${b}`);
const ellipse = (cx, cy, rx, ry) => (x, y) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1;

// A person from the chest up: head 60 wide and 80 tall from y = 40, neck, shoulders down to the border.
const head = ellipse(200, 80, 30, 40), body = ellipse(200, 300, 100, 170);
const person = maskOf(400, 300, (x, y) => head(x, y) || body(x, y) || (Math.abs(x - 200) < 15 && y > 100));
const size = { width: 4000, height: 3000 };

describe('the subject', () => {
  test('its box, where it is cut off, and its head', () => {
    const s = M.subjectOf(person, size);
    near(s.left, 1000, 60);
    near(s.right, 3000, 60);
    near(s.top, 400, 60);
    assert.deepEqual(s.touches, { left: false, top: false, right: false, bottom: true });
    near(s.head.x, 2000, 20);
    near(s.head.width, 600, 60);
  });
  test('specks far away do not count, and an empty mask has none', () => {
    const s = M.subjectOf(maskOf(400, 300, (x, y) => ellipse(200, 150, 60, 60)(x, y) || (x > 395 && y < 4)), size);
    assert.ok(s.right < 2700 && s.top > 800);
    assert.equal(M.subjectOf(maskOf(20, 20, () => false), size), null);
  });
  test('a raised arm is not the head', () => {
    const arm = maskOf(400, 300, (x, y) => (Math.abs(x - 280) < 7 && y > 10 && y < 200) || head(x, y) || body(x, y));
    near(M.subjectOf(arm, size).head.width, 600, 80);
  });
});

describe('the frame', () => {
  const subject = M.subjectOf(person, size);
  const shape = (f, ratio) => near(f.w / f.h, ratio, 1e-6);
  const isInside = f => assert.ok(f.x - f.w / 2 > -1e-6 && f.y - f.h / 2 > -1e-6 && f.x + f.w / 2 < size.width + 1e-6 && f.y + f.h / 2 < size.height + 1e-6);

  test('for an object: all of it, with room around it, also beyond the photo', () => {
    const s = M.subjectOf(maskOf(400, 300, ellipse(200, 150, 190, 60)), size), f = M.frameFor(s, size, { kind: 'object', ratio: 1, share: 0.84 }, true);
    shape(f, 1);
    near(f.w * 0.84, 3800, 90);
    assert.ok(f.h > size.height);
    isInside(M.frameFor(s, size, { kind: 'object', ratio: 1, share: 0.84 }, false));
  });
  test('does not show where the photo cut the subject off', () => {
    const f = M.frameFor(subject, size, { kind: 'object', ratio: 1, share: 0.84 }, true);
    near(f.y + f.h / 2, size.height, 1e-6);
  });
  test('for a head: its share of the height, with room above', () => {
    const f = M.frameFor(subject, size, { kind: 'head', ratio: 1, share: 0.5, above: 0.15 }, false);
    near(subject.head.width * 1.35 / f.h, 0.5, 1e-6);
    near((subject.head.top - (f.y - f.h / 2)) / f.h, 0.15, 0.02);
    isInside(f);
  });
  test('for a scene: as much as fits, at the subject, and the middle without one', () => {
    const s = M.subjectOf(maskOf(400, 300, ellipse(330, 150, 30, 80)), size), f = M.frameFor(s, size, { kind: 'scene', ratio: 0.8, share: 0.8 }, false);
    shape(f, 0.8);
    isInside(f);
    assert.ok(f.x - f.w / 2 <= s.left && f.x + f.w / 2 >= s.right);
    assert.deepEqual(M.frameFor(null, size, { kind: 'scene', ratio: 0.8 }, false), { x: 2000, y: 1500, w: 2400, h: 3000 });
  });
  test('for a scene wider than the frame: where most of the subject is', () => {
    const s = M.subjectOf(maskOf(400, 300, (x, y) => ellipse(320, 150, 60, 120)(x, y) || (x > 10 && Math.abs(y - 150) < 3)), size);
    const f = M.frameFor(s, size, { kind: 'scene', ratio: 0.5, share: 0.8 }, false);
    assert.ok(f.x - f.w / 2 < 2700 && f.x + f.w / 2 > 3700);
  });
});

describe('a plain background', () => {
  const frame = { x: 2000, y: 1500, w: 3000, h: 3000 };
  const at = wall => M.hasPlainBackground(picture(200, 150, (x, y) => (person.alpha[2 * y * 400 + 2 * x] ? [90, 60, 40] : wall(x, y))), person, frame, size);
  test('is even and bright', () => {
    assert.equal(at(() => [235, 235, 232]), true);
    assert.equal(at(() => [120, 120, 120]), false);
    assert.equal(at(() => [250, 220, 160]), false);
    assert.equal(at((x, y) => ((x >> 3) + (y >> 3)) % 2 ? [255, 255, 255] : [205, 205, 205]), false);
  });
});

describe('a tilted photo', () => {
  /** Sky over sea, with a little noise and waves. */
  const sea = angle => picture(500, 340, (x, y) => {
    const below = (y - 170) - (x - 250) * Math.tan(angle * Math.PI / 180), part = Math.min(1, Math.max(0, below + 0.5));
    const noise = (x * 7919 + y * 104729) % 7, wave = below > 5 ? 6 * Math.sin(x / 9 + y) : 0;
    return [200 - 110 * part + noise + wave, 215 - 90 * part + noise + wave, 235 - 80 * part + noise + wave];
  });
  test('is turned back to level', () => {
    for (const angle of [-6, -2.5, -1, 1, 3, 5.5]) near(M.tiltOf(sea(angle)), -angle, 0.3);
  });
  test('a level one, one that is meant to lean, and one without lines stay', () => {
    for (const angle of [0, 0.4, 20]) assert.equal(M.tiltOf(sea(angle)), 0);
    let seed = 1;
    const random = () => (seed = seed * 16807 % 2147483647) % 256;
    assert.equal(M.tiltOf(picture(500, 340, () => [random(), random(), random()])), 0);
    assert.equal(M.tiltOf(picture(500, 340, () => [90, 90, 90])), 0);
  });
});

describe('an empty border', () => {
  const inside = (x, y) => [60 + x % 90, 40 + y % 120, 90];
  test('is found on all sides or on two', () => {
    const scan = M.withoutBorder(picture(400, 300, (x, y) => (x >= 40 && x < 380 && y >= 30 && y < 270 ? inside(x, y) : [254, 254, 252])));
    near(scan.w, 340 / 400, 0.012);
    near(scan.h, 240 / 300, 0.012);
    near(scan.x, 210 / 400, 0.006);
    const bars = M.withoutBorder(picture(400, 300, (x, y) => (y >= 40 && y < 260 ? inside(x, y) : [0, 0, 0])));
    near(bars.h, 220 / 300, 0.014);
    assert.equal(bars.w, 1);
  });
  test('an object in front of a wall, a photo without one, and one color have none', () => {
    assert.equal(M.withoutBorder(picture(400, 300, (x, y) => (ellipse(200, 150, 90, 70)(x, y) ? inside(x, y) : [255, 255, 255]))), null);
    assert.equal(M.withoutBorder(picture(400, 300, inside)), null);
    assert.equal(M.withoutBorder(picture(400, 300, () => [255, 255, 255])), null);
  });
});
