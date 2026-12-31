'use strict';

// Texts and shapes of the photo editor: the geometry of moving, sizing and turning (pe-geometry.js), and what
// it makes of each kind (pe-overlays.js). How they are drawn needs a real browser.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const G = require('../../tools/photo-editor/pe-geometry.js');
globalThis.peGeometry = G;
// Letters that are half as wide as they are high, 80% of them above the base line.
const ruler = {
  measureText(text) {
    const size = Number(/([\d.]+)px/.exec(this.font)[1]);
    return { width: text.length * size / 2, fontBoundingBoxAscent: size * 0.8, fontBoundingBoxDescent: size * 0.2 };
  },
};
globalThis.document = { createElement: () => ({ getContext: () => ruler }) };
const O = require('../../tools/photo-editor/pe-overlays.js');

const near = (a, b, by = 0.11) => {
  for (const key of Object.keys(b)) assert.ok(Math.abs(a[key] - b[key]) <= by, `${key}: ${a[key]} instead of ${b[key]}`);
};
const frame = (x, y, w, h, angle = 0) => ({ x, y, w, h, angle });
const text = more => O.create({ type: 'text', text: 'Hello', x: 100, y: 200, size: 40, font: 'serif', ...more });
const shape = (kind, x1, y1, x2, y2, more) => O.create({ type: 'shape', shape: kind, x1, y1, x2, y2, strokeW: 4, fillOpacity: 1, ...more });

describe('frames', () => {
  test('from the photo into a turned frame and back', () => {
    const f = frame(50, 60, 20, 10, 90);
    near(G.toFrame(f, { x: 50, y: 70 }), { x: 10, y: 0 }, 1e-9);
    near(G.toPhoto(f, G.toFrame(f, { x: 3, y: 7 })), { x: 3, y: 7 }, 1e-9);
    near(G.cornerOf(f, [1, 1]), { x: 45, y: 70 }, 1e-9);
  });
  test('angles stay between -180 and 180', () => {
    assert.deepEqual([0, 180, -180, 190, 540, -359].map(G.normal), [0, -180, -180, -170, -180, 1]);
  });
  test('what counts as touching it', () => {
    const f = frame(100, 100, 80, 40);
    const at = (x, y, kind, line) => G.contains(f, { x, y }, 3, kind, line);
    assert.deepEqual([at(100, 100), at(142, 100), at(144, 100), at(62, 82)], [true, true, false, true]);
    assert.deepEqual([at(100, 100, 'ellipse'), at(62, 82, 'ellipse')], [true, false]);
    assert.deepEqual([at(100, 100, 'frame', 4), at(100, 82, 'frame', 4), at(100, 100, 'ring', 4), at(61, 100, 'ring', 4)], [false, true, false, true]);
    assert.equal(G.contains(frame(100, 100, 80, 10, 90), { x: 100, y: 135 }, 0), true);
    assert.equal(G.contains(frame(5, 5, 4, 4), { x: 5, y: 5 }, 3, 'frame', 2), true);     // too small to have a middle
  });
});

describe('sizing', () => {
  const opposite = ([x, y]) => [-x, -y];
  const sides = [[-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]];
  test('the other side stays where it is, at every angle and from every handle', () => {
    for (const angle of [0, 30, 90, -135]) {
      for (const side of sides) {
        for (const keepShape of side.includes(0) ? [false] : [false, true]) {
          const f = frame(200, 150, 100, 60, angle), start = G.cornerOf(f, side);
          const next = G.resized(f, side, { x: start.x + 13, y: start.y - 8 }, { keepShape });
          near(G.cornerOf(next, opposite(side)), G.cornerOf(f, opposite(side)), 1e-6);
          if (keepShape) assert.ok(Math.abs(next.w / next.h - 100 / 60) < 1e-9);
          else near(G.cornerOf(next, side), side.includes(0) ? {} : { x: start.x + 13, y: start.y - 8 }, 1e-6);
        }
      }
    }
  });
  test('a side changes only its own direction', () => {
    near(G.resized(frame(100, 100, 50, 30), [1, 0], { x: 145, y: 999 }), { x: 110, y: 100, w: 70, h: 30 }, 1e-9);
  });
  test('it does not turn inside out', () => {
    for (const keepShape of [false, true]) {
      const next = G.resized(frame(100, 100, 50, 30), [1, 1], { x: -500, y: -500 }, { keepShape, least: 6 });
      assert.ok(next.w >= 6 && next.h >= 6 && next.w < 12);
      near(G.cornerOf(next, [-1, -1]), { x: 75, y: 85 }, 1e-9);
    }
  });
  test('something smaller than the least size does not jump', () => {
    near(G.resized(frame(10, 10, 4, 2), [1, 1], { x: 12, y: 11 }, { keepShape: true, least: 6 }), { w: 4, h: 2 }, 1e-9);
  });
});

describe('turning and aligning', () => {
  test('by the way of the pointer around the middle, with a hold at 45 degrees', () => {
    const f = frame(0, 0, 10, 10, 10), turn = (x, y, strict) => G.rotated(f, { x: 0, y: -10 }, { x, y }, strict).angle;
    near({ a: turn(10, 0) }, { a: 100 }, 1e-9);
    near({ a: turn(10, -7.3) }, { a: 100 + Math.atan2(-7.3, 10) * 180 / Math.PI }, 1e-9);
    assert.equal(turn(10, -14), 45);
    assert.equal(turn(10, 0, true), 105);
  });
  test('straight lines and squares', () => {
    near(G.straight({ x: 0, y: 0 }, { x: 100, y: 8 }), { x: 100, y: 0 }, 1e-9);
    near(G.straight({ x: 0, y: 0 }, { x: -50, y: 40 }), { x: -45, y: 45 }, 1e-9);
    assert.deepEqual(G.square({ x: 10, y: 10 }, { x: 40, y: 0 }), { x: 40, y: -20 });
  });
  test('the middle and the borders of the photo attract', () => {
    const photo = { width: 400, height: 300 };
    assert.deepEqual(G.snapped(frame(203, 60, 50, 20), photo, 5), { frame: frame(200, 60, 50, 20), x: 200, y: null });
    assert.deepEqual(G.snapped(frame(28, 288, 50, 20), photo, 5), { frame: frame(25, 290, 50, 20), x: 0, y: 300 });
    assert.deepEqual(G.snapped(frame(371, 60, 50, 20), photo, 5), { frame: frame(375, 60, 50, 20), x: 400, y: null });
    near(G.snapped(frame(12, 60, 50, 20, 90), photo, 5).frame, { x: 10 }, 1e-9);           // turned: half its height
  });
  test('the middle stays on the photo', () => {
    assert.deepEqual(G.kept(frame(-9, 999, 5, 5), { width: 100, height: 80 }), frame(0, 80, 5, 5));
  });
});

describe('cropping', () => {
  const photo = { width: 400, height: 300 };
  test('the largest frame of a shape', () => {
    assert.deepEqual(G.largest(photo, 1), frame(200, 150, 300, 300));
    assert.deepEqual(G.largest(photo, 16 / 9), frame(200, 150, 400, 225));
    assert.deepEqual(G.largest(photo, 4 / 3), frame(200, 150, 400, 300));
  });
  test('it stays on the photo', () => {
    assert.deepEqual(G.inside(frame(-50, 290, 100, 60), photo), frame(50, 270, 100, 60));
    assert.deepEqual(G.inside(frame(9, 9, 400, 300), photo), frame(200, 150, 400, 300));
  });
  test('no handle leads over the border, with and without a fixed shape', () => {
    for (const side of [[-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]]) {
      for (const keepShape of [false, true]) {
        for (const point of [{ x: -900, y: -700 }, { x: 900, y: -700 }, { x: 900, y: 900 }, { x: -900, y: 900 }, { x: 220, y: 130 }]) {
          const next = G.resizedInside(frame(180, 160, 120, 80), side, point, photo, { keepShape, least: 10 }), e = 1e-9;
          assert.ok(next.x - next.w / 2 >= -e && next.x + next.w / 2 <= 400 + e && next.y - next.h / 2 >= -e && next.y + next.h / 2 <= 300 + e, JSON.stringify([side, keepShape, point, next]));
          assert.ok(next.w >= 10 - e && next.h > 6);
          if (keepShape && !side.includes(0)) {
            assert.ok(Math.abs(next.w / next.h - 1.5) < 1e-9);
            near(G.cornerOf(next, side.map(v => -v)), G.cornerOf(frame(180, 160, 120, 80), side.map(v => -v)), 1e-6);
          }
        }
      }
    }
  });
  test('a straightened photo has no empty corners', () => {
    assert.equal(G.coverFactor(photo, 0), 1);
    for (const size of [photo, { width: 300, height: 400 }, { width: 1000, height: 100 }]) {
      for (const angle of [0.1, 7, -7, 20]) {
        const factor = G.coverFactor(size, angle), turned = frame(size.width / 2, size.height / 2, size.width * factor, size.height * factor, angle);
        for (const x of [0, size.width]) for (const y of [0, size.height]) assert.ok(G.contains(turned, { x, y }, -0.5), `${size.width} ${angle}`);
      }
    }
  });
});

describe('a photo that is turned, mirrored or scaled', () => {
  const quarter = { from: { x: 200, y: 150 }, to: { x: 150, y: 200 }, angle: 90 };
  const flip = mirror => ({ from: { x: 200, y: 150 }, to: { x: 200, y: 150 }, mirror });
  test('points', () => {
    near(G.mapPoint({ x: 0, y: 0 }, quarter), { x: 300, y: 0 }, 1e-9);
    near(G.mapPoint({ x: 10, y: 20 }, flip('x')), { x: 390, y: 20 }, 1e-9);
    near(G.mapPoint({ x: 10, y: 20 }, flip('y')), { x: 10, y: 280 }, 1e-9);
    near(G.mapPoint({ x: 210, y: 150 }, { from: { x: 200, y: 150 }, to: { x: 0, y: 0 }, scale: 3, angle: 90 }), { x: 0, y: 30 }, 1e-9);
  });
  test('four quarters, and two flips, bring everything back', () => {
    const back = { from: { x: 150, y: 200 }, to: { x: 200, y: 150 }, angle: 90 };
    for (const o of [text({ angle: 20 }), text({ centred: true }), shape('rect', 10, 20, 90, 60, { angle: -30 }), shape('arrow', 10, 20, 90, 60)]) {
      const numbers = Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === 'number'));
      near([quarter, back, quarter, back].reduce(O.mapped, o), numbers, 0.5);
      for (const axis of ['x', 'y']) near([flip(axis), flip(axis)].reduce(O.mapped, o), numbers, 0.5);
    }
  });
  test('a flipped arrow points the other way, a flipped text can be read', () => {
    near(O.mapped(shape('arrow', 100, 50, 300, 60), flip('x')), { x1: 300, y1: 50, x2: 100, y2: 60 });
    const o = O.mapped(text({ angle: 15 }), flip('x'));
    near(O.frameOf(o), { ...O.frameOf(text()), x: 250, angle: -15 });
  });
  test('sizes and lines grow along', () => {
    const map = { from: { x: 0, y: 0 }, to: { x: 0, y: 0 }, scale: 2 };
    near(O.mapped(shape('rect', 10, 10, 30, 20), map), { x1: 20, y1: 20, x2: 60, y2: 40, strokeW: 8 });
    near(O.mapped(text(), map), { x: 200, y: 400, size: 80 });
  });
  test('what is still on the photo', () => {
    const size = { width: 100, height: 100 };
    assert.deepEqual([frame(50, 50, 9, 9), frame(-4, 50, 10, 10), frame(-6, 50, 10, 10), frame(-6, 50, 2, 14, 90)].map(f => G.touches(f, size)), [true, true, false, true]);
  });
});

describe('where the opened photo is', () => {
  const at = ([a, b, c, d, e, f], x, y) => ({ x: a * x + c * y + e, y: b * x + d * y + f });
  const from = { width: 400, height: 300 }, turned = { width: 300, height: 400 };
  test('parts of the photo instead of pixels', () => {
    const m = G.relative([0, 1, -1, 0, 300, 0], from, turned);             // a quarter to the right
    near(at(m, 0, 0), { x: 1, y: 0 }, 1e-9);
    near(at(m, 1, 1), { x: 0, y: 1 }, 1e-9);
    near(at(m, 0.25, 0.5), { x: 0.5, y: 0.25 }, 1e-9);
  });
  test('one after the other', () => {
    const quarter = G.relative([0, 1, -1, 0, 300, 0], from, turned), cut = G.relative([1, 0, 0, 1, -100, -40], turned, { width: 150, height: 200 });
    const both = G.compose(cut, quarter), p = at(quarter, 0.3, 0.2);
    near(at(both, 0.3, 0.2), at(cut, p.x, p.y), 1e-9);
    assert.deepEqual(G.compose(quarter, G.SAME), quarter);
    assert.deepEqual(G.compose(G.SAME, quarter), quarter);
  });
});

describe('zooming', () => {
  const view = { width: 500, height: 300 }, fit = { width: 200, height: 300 };
  test('the photo fills the frame, or is in its middle', () => {
    near(G.keptCentre({ x: 0, y: 0 }, 1, view, fit), { x: 0.5, y: 0.5 }, 1e-9);
    near(G.keptCentre({ x: 0, y: 0 }, 2, view, fit), { x: 0.5, y: 0.25 }, 1e-9);
    near(G.keptCentre({ x: 1, y: 1 }, 5, view, fit), { x: 0.75, y: 0.9 }, 1e-9);
  });
  test('a spot stays under the pointer', () => {
    const point = { x: 330, y: 40 }, spot = G.spotAt(point, { x: 0.6, y: 0.4 }, 5, view, fit);
    near(G.spotAt(point, G.centreFor(spot, point, 8, view, fit), 8, view, fit), spot, 1e-9);
  });
  test('the corner of the photo', () => {
    near(G.stageOffset({ x: 0.5, y: 0.5 }, 1, fit), { x: 0, y: 0 }, 1e-9);
    near(G.stageOffset({ x: 0.5, y: 0.25 }, 2, fit), { x: -100, y: 0 }, 1e-9);
  });
});

describe('texts and shapes', () => {
  test('each has an id of its own', () => assert.notEqual(text().id, text().id));
  test('the frame of each kind', () => {
    near(O.frameOf(text()), frame(150, 188, 100, 40), 1e-9);
    near(O.frameOf(text({ centred: true })), frame(100, 188, 100, 40), 1e-9);
    near(O.frameOf(shape('rect', 50, 40, 10, 20)), frame(30, 30, 40, 20), 1e-9);
    near(O.frameOf(shape('arrow', 10, 10, 10, 60)), frame(10, 35, 50, 4, 90), 1e-9);
  });
  test('put into its own frame, nothing changes', () => {
    for (const o of [text(), text({ centred: true, angle: 33 }), shape('rect', 1, 2, 30, 40, { angle: 20 }), shape('circle', 5, 5, 9, 9), shape('line', 90, 80, 7, 6)]) {
      const next = O.inFrame(o, O.frameOf(o));
      near(next, Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === 'number')));
      assert.equal(next.id, o.id);
    }
  });
  test('in another frame it fills that one', () => {
    const f = frame(300, 200, 200, 80, 25);
    near(O.frameOf(O.inFrame(text(), f)), f);
    near(O.frameOf(O.inFrame(shape('circle', 0, 0, 5, 5), f)), f);
    near(O.frameOf(O.inFrame(shape('line', 0, 0, 5, 5), f)), { ...f, h: 4 });
  });
  test('a text that is only moved keeps its size exactly', () => {
    const o = text({ size: 33.37 });
    assert.equal(O.inFrame(o, { ...O.frameOf(o), x: 5 }).size, 33.37);
  });
  test('a turned text that gets longer keeps its start', () => {
    const o = text({ angle: 90 }), start = t => { const f = O.frameOf(t); return G.toPhoto(f, { x: t.x - f.x, y: t.y - f.y }); };
    near(start(O.changed(o, { text: 'Hello world' })), start(o));
    near(start(O.changed(o, { size: 80 })), start(o));
    assert.equal(O.changed(text(), { text: 'Hello world' }).x, 100);
  });
  test('a line is turned around its middle', () => {
    near(O.changed(shape('line', 0, 50, 100, 50), { angle: 90 }), { x1: 50, y1: 0, x2: 50, y2: 100, angle: 0 });
  });
  test('the topmost one is found, and a frame without a filling can be looked through', () => {
    const below = shape('rect', 0, 0, 100, 100), above = shape('circle', 40, 40, 80, 80), hollow = shape('rect', 0, 0, 100, 100, { fillOpacity: 0 });
    const line = shape('line', 0, 0, 100, 100);
    assert.equal(O.at([below, above], { x: 60, y: 60 }, 2), above);
    assert.equal(O.at([above, below], { x: 60, y: 60 }, 2), below);
    assert.equal(O.at([below, hollow], { x: 50, y: 50 }, 2), below);
    assert.equal(O.at([below, hollow], { x: 1, y: 50 }, 2), hollow);
    assert.equal(O.at([below, line], { x: 50, y: 53 }, 2), line);
    assert.equal(O.at([below], { x: 150, y: 50 }, 2), null);
  });
  test('for a larger photo everything grows but the angle', () => {
    const [big] = O.scaled([text({ angle: 30 })], 2);
    near(big, { x: 200, y: 400, size: 80, angle: 30 }, 0);
  });
});
