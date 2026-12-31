'use strict';

// Undo and redo of the photo editor without a browser: what is one step, what is forgotten, and that the parts
// of a photo under a brush come back exactly. How the page uses it needs a real browser.

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const H = require('../../tools/photo-editor/pe-history.js');
const T = require('../../tools/photo-editor/pe-tiles.js');

const NEUTRAL = { brightness: 100, contrast: 100, saturate: 100, hue: 0, temp: 0, blur: 0, sharpen: 0 };
const file = { blob: { size: 1000 } };
const label = { id: 1, type: 'text', text: 'Hi', x: 5, y: 5, size: 9, angle: 0, color: 'red' };
const box = { id: 2, type: 'shape', shape: 'rect', x1: 0, y1: 0, x2: 9, y2: 9, angle: 0, fill: 'red' };

/** A state as pe-undo.js makes it. */
function state({ adj, auto = { on: false, strength: 100 }, look = null, overlays = [], edits = 0, edited = null, prepared = file, ...step } = {}) {
  const data = { adj: { ...NEUTRAL, ...adj }, auto, look, overlays, edits, edited, prepared };
  return { data, print: JSON.stringify([edits, overlays, auto, look, data.adj]), gesture: 0, time: 0, kind: '', ...step };
}

describe('what a step is', () => {
  const name = (before, after) => H.describe(state(before), state(after));
  test('another look is a step of its own, its strength goes on', () => {
    const film = strength => ({ look: { id: 'film', strength } }), cool = { look: { id: 'cool', strength: 100 } };
    assert.deepEqual(name({}, film(100)), { kind: '', label: 'Look' });
    assert.deepEqual(name(film(100), cool), { kind: '', label: 'Look' });
    assert.deepEqual(name(cool, {}), { kind: '', label: 'Look' });
    assert.deepEqual(name(film(100), film(60)), { kind: 'look', label: 'Look strength' });
    assert.deepEqual(name(film(100), { ...cool, adj: { hue: 9 } }), { kind: '', label: 'Edit' });
  });

  test('one slider, several, Auto Enhance', () => {
    assert.deepEqual(name({}, { adj: { temp: 5 } }), { kind: 'temp', label: 'Temperature' });
    assert.deepEqual(name({}, { adj: { temp: 5, hue: 3 } }), { kind: '', label: 'Sliders' });
    assert.deepEqual(name({}, { auto: { on: true, strength: 100 } }), { kind: 'auto', label: 'Auto Enhance' });
  });
  test('texts and shapes', () => {
    assert.equal(name({}, { overlays: [label] }).label, 'Add text');
    assert.equal(name({ overlays: [label] }, { overlays: [label, box] }).label, 'Add shape');
    assert.equal(name({ overlays: [label, box] }, { overlays: [box] }).label, 'Remove text');
    assert.equal(name({ overlays: [label, box] }, { overlays: [box, label] }).label, 'Change order');
    assert.equal(name({ overlays: [label, box] }, { overlays: [{ ...label, x: 9 }, { ...box, x1: 1 }] }).label, 'Edit');
  });
  test('what was done to one of them, which can go on', () => {
    const step = (o, changes) => name({ overlays: [box, label] }, { overlays: [box, label].map(p => (p === o ? { ...o, ...changes } : p)) });
    assert.equal(step(label, { x: 9, y: 7 }).label, 'Move text');
    assert.equal(step(label, { x: 9, size: 12 }).label, 'Resize text');
    assert.equal(step(label, { text: 'Hi you', x: 6 }).label, 'Edit text');
    assert.equal(step(label, { angle: 9, x: 6 }).label, 'Turn text');
    assert.equal(step(label, { color: 'blue' }).label, 'Change text');
    assert.equal(step(box, { x1: 3, x2: 12 }).label, 'Move shape');
    assert.equal(step(box, { x2: 12 }).label, 'Resize shape');
    assert.equal(step(box, { fill: 'blue' }).label, 'Change shape');
    assert.notEqual(step(label, { x: 9 }).kind, step({ ...label, id: 3 }, {}).kind);
    assert.ok(step(label, { x: 9 }).kind);
  });
  test('several things at once have no name of their own', () => {
    assert.deepEqual(name({}, { adj: { temp: 5 }, overlays: [label] }), { kind: '', label: 'Edit' });
  });
});

describe('steps', () => {
  let history;
  const slide = (brightness, step) => H.add(history, state({ adj: { brightness }, kind: 'brightness', label: 'Brightness', ...step }));
  beforeEach(() => { history = H.create(state()); });

  test('a movement of a slider is one step, however long it takes', () => {
    assert.equal(slide(110, { gesture: 1, time: 0 }), true);
    assert.equal(slide(120, { gesture: 1, time: 5000 }), false);
    assert.equal(history.states.length, 2);
    assert.equal(history.states[1].data.adj.brightness, 120);
  });
  test('two movements are two steps, quick arrow keys are one', () => {
    slide(110, { gesture: 1, time: 0 });
    slide(120, { gesture: 2, time: 200 });
    assert.equal(history.at, 2);
    slide(121, { time: 300 });
    slide(122, { time: 400 });
    assert.equal(history.at, 2);
    slide(123, { time: 400 + H.MERGE_MS });
    assert.equal(history.at, 3);
  });
  test('keys long after a movement do not go on with it', () => {
    slide(110, { gesture: 0, time: 0 });
    slide(120, { gesture: 0, time: 9000 });
    assert.equal(history.at, 2);
  });
  test('a slider that ends where it began is no step', () => {
    slide(110, { gesture: 1 });
    slide(100, { gesture: 1 });
    assert.deepEqual([history.at, history.states.length], [0, 1]);
  });
  test('another slider is another step', () => {
    slide(110, { gesture: 1 });
    H.add(history, state({ adj: { brightness: 110, hue: 9 }, kind: 'hue', gesture: 1 }));
    assert.equal(history.at, 2);
  });
  test('the names of what can be undone and done again; a new step ends redo', () => {
    slide(110, { gesture: 1 });
    H.add(history, state({ adj: { brightness: 110 }, overlays: [label], label: 'Add text' }));
    assert.deepEqual([H.undoLabel(history), H.redoLabel(history)], ['Add text', '']);
    history.at = 0;
    assert.deepEqual([H.undoLabel(history), H.redoLabel(history)], ['', 'Brightness']);
    slide(90, { gesture: 2 });
    assert.deepEqual([H.undoLabel(history), H.redoLabel(history), history.states.length], ['Brightness', '', 2]);
  });
  test('the oldest are forgotten, and nothing leads back to them', () => {
    for (let i = 1; i <= H.MAX_STEPS + 5; i++) H.add(history, state({ edits: i, label: 'Erase', tiles: { bytes: 1 } }));
    assert.equal(history.at, H.MAX_STEPS);
    assert.equal(history.states.length, H.MAX_STEPS + 1);
    assert.deepEqual([history.states[0].tiles, history.states[0].label], [null, '']);
    assert.equal(history.states[0].data.edits, 5);
  });
});

describe('memory', () => {
  const stored = size => ({ blob: { size } });

  test('a brush needs no file of the pixels before it, any other edit does', () => {
    const file1 = { blob: { size: 5 } }, file2 = { blob: { size: 6 } }, file3 = { blob: { size: 7 } };
    const history = H.create(state());
    H.add(history, state({ edits: 1, edited: file1, label: 'Crop' }));
    H.add(history, state({ edits: 2, edited: file2, label: 'Erase', tiles: { bytes: 1 } }));
    assert.equal(history.states[1].data.edited, file1);                       // redo of the crop
    H.add(history, state({ edits: 3, edited: file3, label: 'Erase', tiles: { bytes: 1 } }));
    assert.equal(history.states[2].data.edited, null);
    assert.equal(history.states[3].data.edited, file3);                       // the photo as it is now
    H.add(history, state({ edits: 4, label: 'Turn' }));
    assert.equal(history.states[3].data.edited, file3);                       // undo of the turn
    assert.equal(H.bytes(history), 5 + 7 + 2);
  });

  test('counts stored pixels once, tiles, and not the photo as it is now', () => {
    const one = stored(50), two = stored(70), history = H.create(state({ edits: 1, edited: one }));
    H.add(history, state({ edits: 1, edited: one, overlays: [label] }));
    H.add(history, state({ edits: 2, overlays: [label], tiles: { bytes: 9 } }));
    H.add(history, state({ edits: 3, edited: two }));
    assert.equal(H.bytes(history), 50 + 9);
    history.at = 0;
    assert.equal(H.bytes(history), 70 + 9);
  });
  test('a file that was read in another way counts too', () => {
    const history = H.create(state());
    H.add(history, state({ prepared: stored(30), label: 'RAW setting' }));
    assert.equal(H.bytes(history), 1000);
  });
  test('drops the oldest, then what could be redone, and never the photo itself', () => {
    const history = H.create(state());
    for (let i = 1; i < 4; i++) H.add(history, state({ edits: i }));
    history.at = 1;
    const left = () => history.states.map(s => s.data.edits).join();
    assert.equal(H.drop(history), true);
    assert.deepEqual([left(), history.at], ['1,2,3', 0]);
    H.drop(history);
    H.drop(history);
    assert.deepEqual([left(), history.at], ['1', 0]);
    assert.equal(H.drop(history), false);
  });
});

describe('the parts of a photo under a brush', () => {
  const W = 600, HEIGHT = 300;
  let pixels, reads;

  /** As much of a canvas context as the tiles use, with one byte per pixel. */
  const context = {
    getImageData(x, y, width, height) {
      assert.ok(x >= 0 && y >= 0 && x + width <= W && y + height <= HEIGHT, 'inside the photo');
      reads++;
      const data = new Uint8Array(width * height);
      for (let row = 0; row < height; row++) data.set(pixels.subarray((y + row) * W + x, (y + row) * W + x + width), row * width);
      return { width, height, data };
    },
    putImageData({ width, height, data }, x, y) {
      for (let row = 0; row < height; row++) pixels.set(data.subarray(row * width, (row + 1) * width), (y + row) * W + x);
    },
  };
  const paint = (kept, { x, y, width, height }, value) => {
    T.save(kept, context, { x, y, width, height });
    for (let row = y; row < y + height; row++) pixels.fill(value, row * W + x, row * W + x + width);
  };
  beforeEach(() => {
    pixels = Uint8Array.from({ length: W * HEIGHT }, (_, i) => i * 7 % 251);
    reads = 0;
  });

  test('swap undoes a stroke, does it anew, and undoes it again', () => {
    const before = pixels.slice(), kept = T.create({ width: W, height: HEIGHT });
    paint(kept, { x: 250, y: 250, width: 20, height: 20 }, 1);          // over a corner of four tiles
    paint(kept, { x: 255, y: 255, width: 20, height: 20 }, 2);          // over what is changed already
    paint(kept, { x: 590, y: 290, width: 10, height: 10 }, 3);          // the last corner of the photo
    const after = pixels.slice();
    T.swap(kept, context);
    assert.deepEqual(pixels, before);
    T.swap(kept, context);
    assert.deepEqual(pixels, after);
    T.swap(kept, context);
    assert.deepEqual(pixels, before);
  });
  test('each tile is read once, and only those that were reached', () => {
    const kept = T.create({ width: W, height: HEIGHT });
    for (let i = 0; i < 50; i++) paint(kept, { x: 10 + i, y: 10, width: 5, height: 5 }, i);
    assert.deepEqual([kept.tiles.size, reads, kept.bytes], [1, 1, 256 * 256]);
  });
  test('a rectangle that ends at the border of a tile does not reach the next one', () => {
    const kept = T.create({ width: W, height: HEIGHT });
    paint(kept, { x: 0, y: 0, width: 256, height: 256 }, 1);
    assert.equal(kept.tiles.size, 1);
  });
  test('knows a photo of another size', () => {
    const kept = T.create({ width: W, height: HEIGHT });
    assert.equal(T.fits(kept, { width: W, height: HEIGHT }), true);
    assert.equal(T.fits(kept, { width: W, height: HEIGHT - 1 }), false);
  });
});
