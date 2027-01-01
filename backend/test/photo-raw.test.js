'use strict';

// RAW photos and Remove Background without a browser: which way a CR3 is read and what the user is told,
// the correction of clipped white, and that files from elsewhere are checked before they run. Decoding needs
// a real browser.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

require('../../js/photo-enhance.js');
const { clippedCells, fillGreen } = require('../../js/photo-raw.js');
const { tasks, CANVAS_TOO_LARGE } = require('../../js/photo-worker.js');
require('../../js/photo-tasks.js');
const F = require('../../js/photo-formats.js');

const JS = path.join(__dirname, '../../js');

describe('how a CR3 is read', () => {
  const { OTCr3 } = globalThis;
  const cr3 = F.FORMATS.find(f => f.id === 'cr3');
  const developed = new Blob(['developed']);
  let info, calls, develop;
  beforeEach(() => {
    calls = [];
    info = { jpeg: { count: 1 }, preview: null, hevc: false, orientation: 1 };
    develop = () => ({ blob: developed, width: 60, height: 40 });
    tasks.develop = async input => { calls.push(input); return develop(input); };
    globalThis.OTCr3 = { parse: async () => info, jpegBlob: () => 'camera' };
  });
  afterEach(() => { globalThis.OTCr3 = OTCr3; });

  test('the camera picture by default, without touching the sensor data', async () => {
    assert.deepEqual(await cr3.toBlob('file'), { blob: 'camera', warning: '', finished: true, method: 'quick' });
    assert.equal(calls.length, 0);
  });
  test('developed when asked for, with the exposure; it is not a finished camera file', async () => {
    const out = await cr3.toBlob('file', { method: 'develop', exposure: -1.5 });
    assert.deepEqual(calls, [{ file: 'file', exposure: -1.5, half: false }]);
    assert.deepEqual([out.blob, out.method, out.warning, !!out.finished], [developed, 'develop', '', false]);
  });
  test('an HDR photo is developed without being asked for it, at its own exposure, and says why', async () => {
    Object.assign(info, { jpeg: null, hevc: true });
    const out = await cr3.toBlob('file', { method: 'quick', exposure: 2 });
    assert.equal(calls[0].exposure, 0);
    assert.equal(out.method, 'develop');
    assert.match(out.warning, /^Developed from RAW, because photos shot in HDR mode/);
  });
  test('when developing fails: the camera picture with a note, or else a message that helps', async () => {
    develop = () => { throw new Error('unsupported'); };
    const out = await cr3.toBlob('file', { method: 'develop' });
    assert.deepEqual([out.blob, out.method], ['camera', 'quick']);
    assert.match(out.warning, /could not be developed/);
    Object.assign(info, { jpeg: null, preview: { width: 1620, height: 1080 } });
    const small = await cr3.toBlob('file');
    assert.deepEqual([small.partial, small.warning], [true, 'Only a small preview (1620 x 1080) was found in this file.']);
    Object.assign(info, { preview: null, hevc: true });
    await assert.rejects(cr3.toBlob('file'), /HDR mode and could not be developed/);
    info.hevc = false;
    await assert.rejects(cr3.toBlob('file'), /damaged or incomplete/);
  });
  test('half size where the full one does not fit, and the note says so', async () => {
    develop = ({ half }) => {
      if (!half) throw Object.assign(new Error('large'), { code: CANVAS_TOO_LARGE });
      return { blob: developed };
    };
    assert.match((await cr3.toBlob('file', { method: 'develop' })).warning, /half its width and height/);
    assert.deepEqual(calls.map(c => c.half), [false, true]);
  });
  test('a cancelled one does not fall back to the camera picture', async () => {
    const controller = new AbortController();
    develop = () => { controller.abort(); throw new DOMException('Cancelled', 'AbortError'); };
    await assert.rejects(cr3.toBlob('file', { method: 'develop', signal: controller.signal }), { name: 'AbortError' });
  });
});

describe('white that would turn pink', () => {
  /** A sensor of 200 x 200 pixels: random light, and `share` of it at the limit. */
  function sensor({ limit, share, red = 0 }) {
    let seed = 1;
    const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
    const data = Uint16Array.from({ length: 40000 }, (_, i) => {
      const isRed = (i % 2) === 0 && Math.floor(i / 200) % 2 === 0;
      return random() < share ? limit : isRed && random() < red ? 9000 : Math.floor(random() * limit * 0.95);
    });
    return { data, width: 200, height: 200, whiteLevel: [16383], cfa: { pattern: 'RGGB' } };
  }
  test('is found only where green piles up below the limit that the decoder assumes', () => {
    assert.ok(clippedCells(sensor({ limit: 13416, share: 0.02 })));
    assert.equal(clippedCells(sensor({ limit: 16383, share: 0.02 })), null);
    assert.equal(clippedCells(sensor({ limit: 13416, share: 0 })), null);
    assert.equal(clippedCells(sensor({ limit: 13416, share: 0, red: 0.5 })), null);
  });

  // A picture of 40 x 20 pixels from a sensor of 60 x 40, with one clipped spot right of its top left corner.
  const crop = { x: 10, y: 8, width: 40, height: 20 }, columns = 30, spot = { across: 12, down: 4 };
  const cells = new Uint8Array(columns * 20);
  cells[((crop.y + spot.down) >> 1) * columns + ((crop.x + spot.across) >> 1)] = 1;
  const PINK = [221, 188, 225, 255];
  const changedAt = (width, height, orientation) => {
    const rgba = Uint8ClampedArray.from(Array(width * height).fill(PINK).flat());
    fillGreen({ rgba, width, height }, { cells, columns }, { crop, orientation });
    const found = [];
    for (let i = 0; i < width * height; i++) if (rgba[i * 4 + 1] !== 188) found.push([i % width, Math.floor(i / width), rgba[i * 4 + 1]]);
    return found;
  };
  test('is corrected where the sensor clipped and nowhere else, however the camera was held', () => {
    const [x, y, right, bottom] = [spot.across, spot.down, 39 - spot.across, 19 - spot.down];
    const corners = {          // where the spot's first sensor pixel ends up in the upright picture
      1: [x, y], 2: [right, y], 3: [right, bottom], 4: [x, bottom], 5: [y, x], 6: [bottom, x], 7: [bottom, right], 8: [y, right],
    };
    for (const [orientation, corner] of Object.entries(corners)) {
      const found = changedAt(...(orientation > 4 ? [20, 40] : [40, 20]), Number(orientation));
      assert.equal(found.length, 4, orientation);
      assert.ok(found.some(([fx, fy, green]) => fx === corner[0] && fy === corner[1] && green === 221), orientation);
    }
    assert.deepEqual(changedAt(20, 10, 1), [[6, 2, 221]]);               // developed at half size
  });
  test('colours that do not lack green stay', () => {
    const rgba = Uint8ClampedArray.from(Array(800).fill([40, 190, 60, 255]).flat()), before = [...rgba];
    fillGreen({ rgba, width: 40, height: 20 }, { cells: new Uint8Array(600).fill(1), columns }, { crop, orientation: 1 });
    assert.deepEqual([...rgba], before);
  });
});

describe('files that others wrote', () => {
  test('the RAW decoder has all the files it needs, and its licence', () => {
    const entry = /'(\.\/vendor\/[^']+)'/.exec(fs.readFileSync(path.join(JS, 'photo-raw.js'), 'utf8'))[1];
    const dir = path.dirname(path.join(JS, entry));
    const seen = new Set();
    (function follow(name) {
      if (seen.has(name)) return;
      seen.add(name);
      const source = fs.readFileSync(path.join(dir, name), 'utf8');
      for (const [, next] of source.matchAll(/^(?:import|export)\b[^;]*?from '\.\/([^']+)'/gm)) follow(next);
    })(path.basename(entry));
    assert.ok(seen.size >= 4);
    assert.equal(fs.readFileSync(path.join(dir, 'flashraw_simd.wasm')).toString('latin1', 0, 4), '\0asm');
    assert.match(fs.readFileSync(path.join(dir, 'LICENSE-MIT'), 'utf8'), /Permission is hereby granted/);
  });

  test('Remove Background refuses a download that is not exactly the file it knows', async () => {
    const read = name => fs.readFileSync(path.join(JS, name), 'utf8');
    const source = read('photo-ai-worker.js');
    const sizes = Object.fromEntries([...source.matchAll(/url: (?:ORT|HUB) \+ '([^']+)',\s*bytes: (\d+)/g)].map(m => [m[1], Number(m[2])]));
    assert.equal(Object.keys(sizes).length, 8);
    const messages = [], stored = [];
    const context = vm.createContext({
      crypto: crypto.webcrypto, Uint8Array, Float32Array, Response, navigator: {}, setTimeout,
      postMessage: m => messages.push(m), location: { search: '?v=1' },
      importScripts: name => vm.runInContext(read(name.split('?')[0]), context),
      caches: { open: async () => ({ keys: async () => [], match: async () => undefined, put: async url => stored.push(url) }) },
      fetch: async url => new Response(new Uint8Array(sizes[Object.keys(sizes).find(end => url.endsWith(end))])),     // right size, wrong bytes
      OffscreenCanvas: class {
        getContext() { return { fillRect() {}, drawImage() {}, getImageData: (x, y, w, h) => ({ data: new Uint8Array(w * h * 4) }) }; }
      },
    });
    vm.runInContext(read('photo-cutout-worker.js'), context);
    await context.onmessage({ data: { bitmap: { close() {} } } });
    assert.match(messages.at(-1).error, /damaged or was changed/);
    assert.deepEqual(stored, []);
  });
});
