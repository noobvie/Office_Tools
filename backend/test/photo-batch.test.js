'use strict';

// js/photo-formats.js, js/photo-batch.js, js/photo-worker.js and js/photo-ui.js without a browser:
// the format table, limits, names, the queue, and the decisions process() takes before any pixel is
// touched. Decoding and encoding need a real browser.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

require('../../js/photo-cr3.js');
require('../../js/photo-enhance.js');
const F = require('../../js/photo-formats.js');
const { fit, tasks, CANVAS_TOO_LARGE } = require('../../js/photo-worker.js');
require('../../js/photo-tasks.js');
const B = require('../../js/photo-batch.js');
const Ui = require('../../js/photo-ui.js');

globalThis.otIsHeic = f => /\.(heic|heif)$/i.test(f.name);        // js/common.js needs a page

const MB = 1024 * 1024;
const fake = (name, size = 10, type = '') => ({ name, size, type });

describe('formats', () => {
  const id = (...args) => F.formatOf(fake(...args)).id;

  test('a file is matched by extension in any case, or by type', () => {
    assert.equal(id('IMG_1.CR3'), 'cr3');
    assert.equal(id('a.HEIC'), 'heic');
    assert.equal(id('scan.TIF'), 'tiff');
    assert.equal(id('noextension', 1, 'image/tiff'), 'tiff');
    assert.equal(id('photo.jpeg'), 'jpg');
    assert.equal(id('drawing.svg'), 'svg');
    assert.equal(id('photo.avif', 1, 'image/avif'), 'other');
  });
  test('accept names every extension, because image/* covers neither CR3 nor TIFF', () => {
    const accept = F.accept.split(',');
    assert.equal(accept[0], 'image/*');
    for (const ext of ['.cr3', '.tif', '.tiff', '.heic']) assert.ok(accept.includes(ext), ext);
  });
  test('RAW files of other cameras are named, with what to do next, and are not offered in the file picker', async () => {
    for (const ext of ['CR2', 'nef', 'ARW', 'dng', 'RAF', 'orf', 'rw2']) {
      assert.ok(!F.accept.includes('.' + ext.toLowerCase()), ext);
      await assert.rejects(F.prepare(fake('DSC_1.' + ext, 300 * MB)), e =>
        e.message.includes(` ${ext.toUpperCase()} format`) && /Canon CR3 is the only RAW/.test(e.message) && /Export the photo as a JPG/.test(e.message), ext);
    }
    assert.ok(!F.FORMATS.some(f => f.id === 'raw'));
  });
  test('how a CR3 is read is said in plain words, and not for a small preview', () => {
    assert.equal(F.methodHint(fake('a.cr3')), 'Canon CR3: uses the picture your camera saved inside the file.');
    assert.equal(F.methodHint(fake('a.cr3'), { method: 'quick' }), F.methodHint(fake('a.cr3')));
    assert.match(F.methodHint(fake('a.cr3'), { method: 'develop' }), /^Canon CR3: developed from the sensor data/);
    assert.equal(F.methodHint(fake('a.cr3'), { partial: true }), '');
    assert.equal(F.methodHint(fake('a.jpg')), '');
  });
  test('every row can be shown and used', () => {
    for (const f of F.FORMATS) {
      assert.ok(f.id && f.label && f.maxBytes > 0 && f.accept.length, f.id);
      assert.equal(typeof f.toBlob, 'function');
      assert.equal(F.formatOf(fake('x' + f.accept[0])), f);
    }
    assert.equal(new Set(F.FORMATS.map(f => f.id)).size, F.FORMATS.length);
  });
  test('file size limits: 100 MB, TIFF 200 MB, nothing empty', () => {
    F.checkFile(fake('a.jpg', 100 * MB));
    F.checkFile(fake('a.tif', 200 * MB));
    assert.throws(() => F.checkFile(fake('a.cr3', 100 * MB + 1)), /101 MB. The limit is 100 MB/);
    assert.throws(() => F.checkFile(fake('a.tif', 200 * MB + 1)), /limit is 200 MB/);
    assert.throws(() => F.checkFile(fake('a.jpg', 0)), /empty/);
  });
  test('the limits in words are the limits that count', () => {
    assert.equal(F.limitsText, '100 MB (TIFF: 200 MB) and 60 megapixels');
  });
  test('pixel limit', () => {
    F.checkPixels(8192, 5464);
    F.checkPixels(10000, 6000);
    assert.throws(() => F.checkPixels(12000, 8000), /96 megapixels. The limit is 60/);
    for (const bad of [[0, 5], [5, 0], [NaN, 5], [undefined, undefined]]) assert.throws(() => F.checkPixels(...bad), /could not be opened/);
  });
  test('a file that is not what its name says gets a readable error', async () => {
    const file = Object.assign(new Blob(['II*\0 this is a different raw format']), { name: 'x.CR3' });
    await assert.rejects(F.prepare(file), /not a Canon CR3/);
  });
});

describe('fit', () => {
  test('longest side, either orientation, never larger', () => {
    assert.deepEqual(fit(6000, 4000, { longest: 1920 }), { width: 1920, height: 1280 });
    assert.deepEqual(fit(4000, 6000, { longest: 1920 }), { width: 1280, height: 1920 });
    assert.deepEqual(fit(800, 600, { longest: 1920 }), { width: 800, height: 600 });
    assert.deepEqual(fit(6000, 4000, { longest: 0 }), { width: 6000, height: 4000 });
    assert.deepEqual(fit(6000, 4000), { width: 6000, height: 4000 });
  });
  test('pixel limit keeps the shape', () => {
    const { width, height } = fit(8192, 5464, { maxPixels: 16e6 });
    assert.ok(Math.abs(width * height - 16e6) < 16e6 * 0.001);
    assert.ok(Math.abs(width / height - 8192 / 5464) < 0.001);
  });
  test('a very thin picture keeps at least one pixel', () => {
    assert.deepEqual(fit(10000, 2, { longest: 100 }), { width: 100, height: 1 });
  });
});

describe('names', () => {
  test('duplicates are numbered, without regard to case', () => {
    const used = new Set();
    assert.deepEqual(['IMG_1.jpg', 'IMG_1.jpg', 'img_1.JPG', 'IMG_1.png'].map(n => B.uniqueName(used, n)),
      ['IMG_1.jpg', 'IMG_1 (2).jpg', 'img_1 (3).JPG', 'IMG_1.png']);
  });
  test('a numbered name that is already taken is skipped', () => {
    const used = new Set();
    assert.deepEqual(['a (2).jpg', 'a.jpg', 'a.jpg'].map(n => B.uniqueName(used, n)), ['a (2).jpg', 'a.jpg', 'a (3).jpg']);
  });
  test('characters that file systems refuse are replaced, others stay', () => {
    const name = n => B.uniqueName(new Set(), n);
    assert.equal(name('a/b\\c:d*e?f"g<h>i|j\u0000\n.jpg'), 'a_b_c_d_e_f_g_h_i_j__.jpg');
    assert.equal(name('../../x.jpg'), '.._.._x.jpg');
    assert.equal(name("Ảnh gia đình's.jpg"), "Ảnh gia đình's.jpg");
    assert.equal(name('.jpg'), 'photo.jpg');
    assert.equal(name(''), 'photo');
  });
  test('the extension follows the blob, not the wish', () => {
    const blob = type => new Blob(['x'], { type });
    assert.equal(B.outputName('IMG_1.CR3', blob('image/jpeg')), 'IMG_1.jpg');
    assert.equal(B.outputName('my.holiday.heic', blob('image/webp')), 'my.holiday.webp');
    assert.equal(B.outputName('a.tif', blob('image/png'), '_10x20'), 'a_10x20.png');
    assert.equal(B.outputName('noextension', blob('image/jpeg')), 'noextension.jpg');
  });
});

describe('queue', () => {
  test('one at a time; an error is recorded and the rest continues', async () => {
    let active = 0;
    const seen = [];
    const { results, cancelled } = await B.runQueue([1, 2, 3], async n => {
      assert.equal(++active, 1);
      await new Promise(next => setImmediate(next));
      active--;
      if (n === 2) throw new Error('broken');
      return n * 10;
    }, { onProgress: p => seen.push([p.done, p.total, p.item]) });
    assert.equal(cancelled, false);
    assert.deepEqual(results.map(r => r.value ?? r.error.message), [10, 'broken', 30]);
    assert.deepEqual(seen, [[0, 3, 1], [1, 3, 2], [2, 3, 3], [3, 3, null]]);
  });
  test('cancel keeps finished results and leaves out the item that was stopped', async () => {
    const controller = new AbortController();
    const { results, cancelled } = await B.runQueue(['a', 'b', 'c'], async item => {
      if (item === 'b') { controller.abort(); throw new DOMException('Cancelled', 'AbortError'); }
      return item;
    }, { signal: controller.signal });
    assert.equal(cancelled, true);
    assert.deepEqual(results, [{ item: 'a', value: 'a' }]);
  });
  test('cancelled before the start, and an empty list', async () => {
    const never = () => assert.fail('must not run');
    assert.deepEqual(await B.runQueue(['a'], never, { signal: AbortSignal.abort() }), { results: [], cancelled: true });
    assert.deepEqual(await B.runQueue([], never), { results: [], cancelled: false });
  });
  test('items added to the list while it runs wait for the next run', async () => {
    const list = [1];
    const { results } = await B.runQueue(list, async () => { list.push(2); });
    assert.equal(results.length, 1);
  });
});

describe('process', () => {
  // Without a Worker the tasks run in this process, where a stand-in for the pixel work can be used.
  let calls, render;
  beforeEach(() => {
    calls = [];
    render = input => ({ blob: new Blob(['x'], { type: input.type }) });
    tasks.render = async input => { calls.push(input); return render(input); };
  });

  const camera = { blob: new Blob(['camera'], { type: 'image/jpeg' }), width: 8192, height: 5464, finished: true };
  const best = { format: 'jpg', quality: 100 };
  const strong = { auto: { black: 0.1, white: 1, gamma: 1, curve: 0, wb: [1, 1, 1], sat: 1, sharpen: 0 } };

  test('a camera JPEG with nothing to change is returned as it is', async () => {
    const out = await B.process({ prepared: camera }, best);
    assert.equal(out.blob, camera.blob);
    assert.deepEqual([out.width, out.height, calls.length], [8192, 5464, 0]);
    assert.match(out.note, /unchanged/);
    // A limit that the photo is inside of, and Auto Enhance at strength 0, change nothing either.
    assert.equal((await B.process({ prepared: camera }, { ...best, longest: 9000 })).blob, camera.blob);
    const zero = globalThis.OTEnhance.atStrength({ black: 0.1, white: 0.9, gamma: 0.8, curve: 0.2, wb: [1, 1, 1], sat: 1, sharpen: 0.3 }, 0);
    assert.equal((await B.process({ prepared: camera }, { ...best, auto: zero })).blob, camera.blob);
  });
  test('any wish beyond that renders', async () => {
    const wishes = [{ quality: 99 }, { format: 'png' }, { format: 'webp' }, { longest: 1920 }, { width: 100, height: 100 },
      strong, { adj: { brightness: 110 } }];
    for (const wish of wishes) await B.process({ prepared: camera }, { ...best, ...wish });
    await B.process({ prepared: { ...camera, finished: false } }, best);
    assert.equal(calls.length, wishes.length + 1);
  });
  test('sizes, type, quality and edits reach the renderer', async () => {
    const look = { id: 'x', strength: 1, lut: {} };
    const out = await B.process({ prepared: camera }, { format: 'webp', quality: 80, longest: 2048, ...strong, look, adj: { hue: 5 } });
    assert.deepEqual(calls[0], {
      blob: camera.blob, width: 2048, height: 1366, type: 'image/webp', quality: 0.8, edits: { ...strong, look, adj: { hue: 5 } },
    });
    assert.deepEqual([out.width, out.height, out.note], [2048, 1366, '']);
  });
  test('a canvas the browser refuses is tried again at 16 megapixels, and the note says so', async () => {
    render = input => {
      if (input.width === 8192) throw Object.assign(new Error('too large'), { code: CANVAS_TOO_LARGE });
      return { blob: new Blob(['x'], { type: input.type }) };
    };
    const out = await B.process({ prepared: camera }, { ...best, quality: 90 });
    assert.ok(out.width * out.height <= 16.01e6);
    assert.match(out.note, /Scaled down to \d+ x \d+/);
  });
  test('other errors, and a small canvas that is refused, are passed on', async () => {
    render = () => { throw new Error('damaged'); };
    await assert.rejects(B.process({ prepared: camera }, { ...best, quality: 90 }), /damaged/);
    render = () => { throw Object.assign(new Error('too large'), { code: CANVAS_TOO_LARGE }); };
    await assert.rejects(B.process({ prepared: camera }, { ...best, longest: 1000 }), /too large/);
    assert.equal(calls.length, 2);
  });
  test('a format the browser cannot write is named in the note', async () => {
    render = () => ({ blob: new Blob(['x'], { type: 'image/png' }) });
    assert.match((await B.process({ prepared: camera }, { format: 'webp', quality: 80 })).note, /cannot write WebP/);
  });
  test('an exact size above the pixel limit is refused before rendering', async () => {
    await assert.rejects(B.process({ prepared: camera }, { ...best, width: 16000, height: 16000 }), /limit is 60/);
    assert.equal(calls.length, 0);
  });
  test('paint draws on the page before encoding, so the camera JPEG is not passed through', async () => {
    const paint = () => {};
    let given;
    tasks.render = async (input, options) => { given = options.paint; return render(input); };
    const out = await B.process({ prepared: camera }, best, { paint });
    assert.equal(given, paint);
    assert.deepEqual([out.blob === camera.blob, out.note], [false, '']);
  });
  test('jobs never overlap, and a cancelled one is skipped', async () => {
    let active = 0;
    render = async input => {
      assert.equal(++active, 1);
      await new Promise(next => setImmediate(next));
      active--;
      return { blob: new Blob(['x'], { type: input.type }) };
    };
    const run = signal => B.process({ prepared: camera }, { ...best, quality: 50 }, { signal });
    const controller = new AbortController();
    const [a, b, c] = [run(), run(controller.signal), run()];
    controller.abort();
    await assert.rejects(b, { name: 'AbortError' });
    await Promise.all([a, c]);
    assert.equal(calls.length, 2);
  });
});

describe('atDeviceSize', () => {
  const photo = { width: 8192, height: 5464 };
  const tooLarge = () => Object.assign(new Error('too large'), { code: CANVAS_TOO_LARGE });

  test('the full size when it fits, with nothing to tell', async () => {
    const out = await B.atDeviceSize(photo, async size => ({ ...size }));
    assert.deepEqual(out, { value: photo, ...photo, note: '' });
  });
  test('16 megapixels when the canvas is refused; the size, the value and the note agree', async () => {
    const tried = [];
    const out = await B.atDeviceSize(photo, async size => {
      tried.push(size.width);
      if (size.width === photo.width) throw tooLarge();
      return size;
    });
    assert.equal(tried.length, 2);
    assert.deepEqual(out.value, { width: out.width, height: out.height });
    assert.ok(out.width * out.height <= 16.01e6);
    assert.ok(out.note.startsWith(`Scaled down to ${out.width} x ${out.height}:`));
  });
  test('a photo that is small anyway, and any other error, are not tried again', async () => {
    let tried = 0;
    const fail = error => async () => { tried++; throw error; };
    await assert.rejects(B.atDeviceSize({ width: 800, height: 600 }, fail(tooLarge())), /too large/);
    await assert.rejects(B.atDeviceSize(photo, fail(new Error('damaged'))), /damaged/);
    assert.equal(tried, 2);
  });
});

describe('canvas helpers for pages', () => {
  const { canvasContext, whiteBackground, release, encode } = require('../../js/photo-worker.js');
  // Stands in for a canvas; `holds` = whether the far corner keeps what is written to it.
  const fakeCanvas = holds => {
    const canvas = { width: 0, height: 0, drawn: [] };
    canvas.getContext = () => ({
      canvas, fillRect: (...box) => canvas.drawn.push(box), clearRect() {},
      getImageData: () => ({ data: [0, 0, 0, holds ? 255 : 0] }),
    });
    return canvas;
  };
  const withCanvas = (canvas, fn) => {
    globalThis.OffscreenCanvas = function (width, height) { return Object.assign(canvas, { width, height }); };
    try { return fn(); } finally { delete globalThis.OffscreenCanvas; }
  };

  test('a canvas that silently stays blank is refused and emptied', () => {
    const blank = fakeCanvas(false);
    assert.throws(() => withCanvas(blank, () => canvasContext(9000, 9000)), { code: CANVAS_TOO_LARGE });
    assert.deepEqual([blank.width, blank.height], [0, 0]);
    assert.equal(withCanvas(fakeCanvas(true), () => canvasContext(300, 200)).canvas.width, 300);
  });
  test('white goes behind the picture and covers all of it', () => {
    const canvas = Object.assign(fakeCanvas(true), { width: 30, height: 20 }), ctx = canvas.getContext();
    whiteBackground(ctx);
    assert.equal(ctx.globalCompositeOperation, 'destination-over');
    assert.deepEqual(canvas.drawn, [[0, 0, 30, 20]]);
  });
  test('release() closes bitmaps, empties canvases and accepts nothing', () => {
    let closed = 0;
    const canvas = fakeCanvas(true);
    canvas.width = 5;
    release(null, undefined, { close() { closed++; } }, canvas);
    assert.deepEqual([closed, canvas.width], [1, 0]);
  });
  test('encode() says so when the browser gives nothing', async () => {
    await assert.rejects(encode({ toBlob: done => done(null) }, 'image/png'), /could not be saved/);
  });
});

describe('saving files', () => {
  let saved, files;
  const photo = name => ({ name, blob: new Blob([name]) });
  class FakeZip {
    constructor() { files = []; }
    file(name) { files.push(name); }
    async generateAsync() { return new Blob(['zip']); }
  }
  beforeEach(t => {
    saved = [];
    files = null;
    globalThis.JSZip = FakeZip;
    const link = () => ({ click() { saved.push(this.download); }, remove() {} });
    globalThis.document = {
      createElement: tag => (tag === 'a' ? link() : {}),
      body: { appendChild() {} }, head: { appendChild: script => setImmediate(() => script.onload()) },
    };
    t.mock.method(globalThis, 'setTimeout', fn => setImmediate(fn));      // no waiting between downloads
  });
  afterEach(() => { delete globalThis.document; delete globalThis.JSZip; });

  test('one file is saved as it is', async () => {
    assert.equal(await B.saveFiles([photo('a.jpg')], 'all.zip'), 'Saved as a.jpg.');
    assert.deepEqual([saved, files], [['a.jpg'], null]);
  });
  test('several files become one ZIP', async () => {
    assert.equal(await B.saveFiles([photo('a.jpg'), photo('b.png')], 'all.zip'), 'Saved as all.zip.');
    assert.deepEqual([saved, files], [['all.zip'], ['a.jpg', 'b.png']]);
  });
  test('too large for a ZIP, or a ZIP that fails: one by one, with the reason', async () => {
    const large = ['a.jpg', 'b.jpg'].map(name => ({ name, blob: { size: 600 * MB } }));
    const url = URL.createObjectURL;
    URL.createObjectURL = () => 'blob:x';
    try {
      assert.match(await B.saveFiles(large, 'all.zip'), /^Saved one by one, because together they are too large/);
    } finally { URL.createObjectURL = url; }
    assert.deepEqual([saved, files], [['a.jpg', 'b.jpg'], null]);
    saved = [];
    FakeZip.prototype.generateAsync = async () => { throw new Error('no memory'); };
    assert.match(await B.saveFiles([photo('c.jpg'), photo('d.jpg')], 'all.zip'), /because the ZIP could not be built \(no memory\)/);
    assert.deepEqual(saved, ['c.jpg', 'd.jpg']);
  });
});

describe('a list of photos in words', () => {
  const say = counts => Ui.describeRun({ verb: 'converted', ...counts });
  test('every photo of the list is counted, and the numbers add up', () => {
    assert.equal(say({ done: 10, total: 10 }), 'All 10 photos converted.');
    assert.equal(say({ done: 1, total: 1 }), 'Photo converted.');
    assert.equal(say({ done: 7, total: 10, failed: 1, unopened: 2 }), '7 of 10 photos converted, 1 failed, 2 could not be opened.');
    assert.equal(say({ done: 0, total: 1, failed: 1 }), '0 of 1 photo converted, 1 failed.');
  });
  test('photos that did not open are not called photos', () => {
    assert.equal(Ui.describeCount(10), '10 photos');
    assert.equal(Ui.describeCount(10, 1), '9 photos, 1 could not be opened');
    assert.equal(Ui.describeCount(1), '1 photo');
  });
});

describe('the line at the bottom of the window', () => {
  const button = () => ({ hidden: false, listeners: [], addEventListener(_, f) { this.listeners.push(f); }, click() { this.listeners.forEach(f => f()); } });
  const make = () => {
    const parts = { box: { hidden: true }, text: { textContent: '' }, undo: button(), close: button() };
    return { ...parts, notice: Ui.noticeBar(parts), shown: () => (parts.box.hidden ? '' : parts.text.textContent + (parts.undo.hidden ? '' : ' [Undo]')) };
  };
  test('an offer stays until used; the next one or closing it makes it final', () => {
    const { notice, undo, close, shown } = make(), log = [];
    notice.offer('A', () => log.push('undo A'), () => log.push('A final'));
    assert.equal(shown(), 'A [Undo]');
    notice.offer('B', () => log.push('undo B'), () => log.push('B final'));
    undo.click();
    assert.equal(shown(), '');
    notice.offer('C', () => log.push('undo C'), () => log.push('C final'));
    close.click();
    assert.deepEqual(log, ['A final', 'undo B', 'C final']);
    assert.equal(shown(), '');
  });
  test('a hint covers the offer for a while, without an Undo that belongs to something else', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { notice, shown } = make();
    notice.offer('A', () => {});
    notice.say('Hint');
    assert.equal(shown(), 'Hint');
    t.mock.timers.tick(60000);
    assert.equal(shown(), 'A [Undo]');
  });
  test('only the offer that is meant is withdrawn', () => {
    const { notice, shown } = make(), mine = () => {};
    notice.offer('A', () => {});
    notice.clear(mine);
    assert.equal(shown(), 'A [Undo]');
    notice.clear();
    assert.equal(shown(), '');
  });
  test('removed photos come back where they were; without Undo they are let go', () => {
    const { notice, undo, close, shown } = make(), gone = [], list = ['a', 'b', 'c', 'd'];
    const host = { nameOf: p => p + '.jpg', onBack() { gone.push('back'); }, onGone: p => gone.push(p) };
    Ui.removeWithUndo(notice, list, ['b'], host);
    assert.equal(shown(), 'Removed b.jpg. [Undo]');
    list.push('e');                                                         // added meanwhile
    undo.click();
    assert.deepEqual([list, gone], [['a', 'b', 'c', 'd', 'e'], ['back']]);
    Ui.removeWithUndo(notice, list, ['a', 'c'], host);
    assert.equal(shown(), 'Removed 2 photos. [Undo]');
    close.click();
    assert.deepEqual([list, gone], [['b', 'd', 'e'], ['back', 'a', 'c']]);
  });
});

describe('recipe in words', () => {
  const say = (...notes) => Ui.describeRecipe({ notes });
  test('changes first, then what kind of photo it is', () => {
    assert.equal(say('low-key', 'brightened', 'contrast'), 'Brightened, more contrast (dark scene, handled gently)');
    assert.match(say('good'), /Already well exposed/);
    assert.match(say('flat'), /Nothing to improve/);
    assert.equal(Ui.describeRecipe(null), '');
  });
  test('knows every note that autoRecipe() can write', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../js/photo-enhance.js'), 'utf8');
    const notes = [...source.matchAll(/(?:notes|changes)\.push\('([a-z-]+)'\)/g)].map(m => m[1]);
    assert.ok(notes.length >= 9);
    for (const note of notes) assert.notEqual(say(note), '', note);
  });
});

describe('pictures for a list', () => {
  const small = { blob: new Blob(['small']), width: 100, height: 50 };
  const url = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  let live;
  beforeEach(() => {
    live = new Set();
    let n = 0;
    URL.createObjectURL = () => { live.add('u' + ++n); return 'u' + n; };
    URL.revokeObjectURL = u => live.delete(u);
  });
  afterEach(() => Object.assign(URL, { createObjectURL: url.create, revokeObjectURL: url.revoke }));

  /** One item whose new picture is held up in renew() until draw() is called. */
  async function drawing(t, item) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let draw, key = 'plain', from = small;
    const held = new Promise(done => { draw = done; }), shown = [];
    const pictures = B.livePictures({
      source: () => from, look: () => ({ edits: {}, key }), show: (_, u) => shown.push(u), renew: () => held,
    });
    pictures.update([item]);
    [key, from] = ['changed', { ...small, blob: new Blob(['newer']) }];
    t.mock.timers.tick(1000);
    return { pictures, shown, finish: async () => { draw(); await new Promise(done => setImmediate(done)); } };
  }

  test('a changed photo gets a new picture, and the old one is released', async t => {
    const { shown, finish } = await drawing(t, {});
    await finish();
    assert.deepEqual([shown, [...live]], [['u1', 'u2'], ['u2']]);
  });
  test('a picture that is finished after its photo is gone is dropped', async t => {
    const item = {}, { pictures, shown, finish } = await drawing(t, item);
    pictures.forget(item);
    await finish();
    assert.deepEqual([shown, [...live]], [['u1'], []]);
  });
});

test('both photo pages load every photo script, all with one shared version', () => {
  const versions = new Set();
  for (const [tool, prefix, shared] of [['image-converter', 'ic-', 8], ['photo-editor', 'pe-', 14]]) {
    const dir = path.join(__dirname, '../../tools', tool);
    const page = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
    const scripts = [...page.matchAll(/<script src="((?:\.\.\/\.\.\/js\/photo-|(?:ic|pe)-)[^"?]+)(?:\?v=(\d{8}))?"/g)];
    const own = fs.readdirSync(dir).filter(name => name.endsWith('.js'));
    assert.ok(own.length && own.every(name => name.startsWith(prefix)));
    assert.deepEqual(scripts.map(m => m[1]).filter(name => name.startsWith(prefix)).sort(), own.sort(), tool);
    assert.equal(scripts.length - own.length, shared, tool);
    scripts.forEach(m => versions.add(m[2]));
  }
  assert.equal(versions.size, 1);
  assert.match([...versions][0], /^\d{8}$/);
});
