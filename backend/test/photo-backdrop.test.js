'use strict';

// What the photo editor puts behind a subject (pe-backdrop.js), and what the history makes of it
// (pe-history.js). How it looks needs a real browser.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const B = require('../../tools/photo-editor/pe-backdrop.js');
const H = require('../../tools/photo-editor/pe-history.js');

const mask = (id, bytes = 100) => ({ id, width: 10, height: 10, alpha: new Uint8Array(100), bytes });
const cut = more => ({ mask: mask(1), back: { kind: 'none' }, shadow: 0, ...more });

describe('a picture as background', () => {
  test('fills the photo and stays in the middle, without being stretched', () => {
    for (const [picture, photo] of [[[400, 100], [50, 50]], [[100, 400], [50, 50]], [[300, 200], [1200, 800]], [[90, 160], [160, 90]]]) {
      const [width, height] = picture, { x, y, w, h } = B.cover({ width, height }, { width: photo[0], height: photo[1] });
      assert.ok(Math.abs(w / h - photo[0] / photo[1]) < 1e-9);
      assert.ok(Math.abs(w - width) < 1e-9 || Math.abs(h - height) < 1e-9);
      assert.ok(x >= 0 && y >= 0 && Math.abs(2 * x + w - width) < 1e-9 && Math.abs(2 * y + h - height) < 1e-9);
    }
  });
  test('more blur reaches further', () => {
    assert.ok(B.reachOf(1) > 0 && B.reachOf(50) > B.reachOf(1) && B.reachOf(100) <= 0.1);
  });
});

describe('fingerprint', () => {
  const print = c => JSON.stringify(B.printOf(c));
  test('changes with each part and stays small', () => {
    const image = { id: 7, canvas: {}, bytes: 5 };
    const all = [null, cut(), cut({ mask: mask(2) }), cut({ shadow: 5 }), cut({ back: { kind: 'color', color: '#ffffff' } }), cut({ back: { kind: 'color', color: '#000000' } }),
      cut({ back: { kind: 'blur', strength: 5 } }), cut({ back: { kind: 'photo', image } }), cut({ back: { kind: 'photo', image: { ...image, id: 8 } } })].map(print);
    assert.equal(new Set(all).size, all.length);
    assert.ok(all.every(p => p.length < 80));
  });
  test('is the same for the same background', () => assert.equal(print(cut()), print(cut())));
});

describe('steps', () => {
  const state = c => ({ data: { edits: 0, prepared: null, edited: null, auto: null, look: null, adj: {}, overlays: [], cut: c }, print: JSON.stringify(B.printOf(c)) });
  const step = (a, b) => H.describe(state(a), state(b));
  const white = cut({ back: { kind: 'color', color: '#ffffff' } });

  test('have names', () => {
    assert.equal(step(null, cut()).label, 'Remove background');
    assert.equal(step(null, white).label, 'New background');
    assert.equal(step(white, null).label, 'Put background back');
    assert.equal(step(white, { ...white, mask: mask(2) }).label, 'Edge of the subject');
    assert.equal(step(white, { ...white, back: { kind: 'blur', strength: 5 } }).label, 'Background');
    assert.equal(step(white, { ...white, shadow: 40 }).label, 'Shadow');
  });
  test('go on while a slider moves, but not from one stroke to the next', () => {
    assert.equal(step(white, { ...white, shadow: 40 }).kind, 'shadow');
    assert.equal(step(white, { ...white, mask: mask(2) }).kind, '');
  });
  test('count the masks and pictures that only they keep', () => {
    const image = { id: 3, canvas: {}, bytes: 5000 };
    const history = H.create(state(null));
    const add = c => H.add(history, { ...state(c), kind: '', label: '', time: 0, gesture: 0 });
    add(cut());
    assert.equal(H.bytes(history), 0);                                       // the photo itself has it
    add(cut({ mask: mask(2, 300), back: { kind: 'photo', image } }));
    assert.equal(H.bytes(history), 100);
    add(null);
    assert.equal(H.bytes(history), 5400);
  });
});
