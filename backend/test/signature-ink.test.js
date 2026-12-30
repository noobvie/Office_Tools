'use strict';

// js/signature-ink.js: paper out, ink kept, shadows ignored, crop, scale, eraser and outlines.
// The photos are drawn by code; how a result looks on real paper needs a person and real photos.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const S = require('../../js/signature-ink.js');

/* ---- a drawn "photo": strokes with soft edges on paper ---- */

const W = 480, H = 260;
const WAVE = Array.from({ length: 61 }, (_, i) => [120 + i * 4, 130 + 40 * Math.sin(i / 5)]);     // x 120..360, y 90..170
const LINE = (x0, y0, x1, y1) => [[x0, y0], [x1, y1]];

function distance(x, y, points) {
  let best = Infinity;
  for (let i = 0; i + 1 < points.length; i++) {
    const [ax, ay] = points[i], bx = points[i + 1][0] - ax, by = points[i + 1][1] - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * bx + (y - ay) * by) / (bx * bx + by * by || 1)));
    best = Math.min(best, Math.hypot(x - ax - t * bx, y - ay - t * by));
  }
  return best;
}
/** distance() to the nearest stroke for every photo pixel; the same strokes are measured once. */
const fields = new Map();
function field(strokes) {
  const key = JSON.stringify(strokes);
  if (!fields.has(key)) {
    const f = new Float32Array(W * H).fill(Infinity);
    for (const s of strokes) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) f[y * W + x] = Math.min(f[y * W + x], distance(x, y, s));
    fields.set(key, f);
  }
  return fields.get(key);
}
function photo({ strokes = [WAVE], pen = 5, ink = [25, 45, 130], paper = () => [235, 232, 222], noise = 4 } = {}) {
  let seed = 5;
  const random = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296 - 0.5; };
  const data = new Uint8ClampedArray(W * H * 4), far = field(strokes);
  for (let y = 0, i = 0; y < H; y++) for (let x = 0; x < W; x++, i += 4) {
    const a = Math.min(1, Math.max(0, pen / 2 + 0.5 - far[i / 4]));
    const p = paper(x, y), light = p[0] / 235, n = random() * 2 * noise;
    for (let c = 0; c < 3; c++) data[i + c] = p[c] * (1 - a) + ink[c] * light * a + n;
    data[i + 3] = 255;
  }
  return [data, W, H];
}
const extract = (p, options) => S.render(S.prepare(...p), options);
/** Alpha at a photo position. */
function alphaAt(r, x, y) {
  const X = Math.floor((x - r.crop.x + 0.5) * r.width / r.crop.w), Y = Math.floor((y - r.crop.y + 0.5) * r.height / r.crop.h);
  return X < 0 || Y < 0 || X >= r.width || Y >= r.height ? 0 : r.data[(Y * r.width + X) * 4 + 3];
}
/** Every photo pixel clearly in a stroke must be opaque, every one clearly outside must be clear. */
function check(r, strokes, pen = 5) {
  const far = field(strokes);
  let missing = 0, extra = 0, inside = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const d = far[y * W + x], a = alphaAt(r, x, y);
    if (d < pen / 2 - 1) { inside++; if (a < 200) missing++; }
    if (d > pen / 2 + 2 && a > 20) extra++;
  }
  assert.ok(missing <= inside * 0.01, `${missing} of ${inside} ink pixels are missing`);
  assert.ok(extra <= 5, `${extra} paper pixels are left`);
}

describe('paper and ink', () => {
  test('ink on even paper: strokes opaque, paper clear', () => check(extract(photo()), [WAVE]));

  test('a soft shadow and a hard shadow edge through the signature leave nothing', () => {
    const soft = x => 1 - 0.55 * x / W, hard = x => x > 250 ? 0.6 : 1;
    for (const shade of [soft, hard]) check(extract(photo({ paper: x => [235 * shade(x), 232 * shade(x), 222 * shade(x)] })), [WAVE]);
  });

  test('light blue, red and pencil-grey ink are found', () => {
    for (const ink of [[120, 150, 225], [200, 40, 50], [130, 130, 130]]) check(extract(photo({ ink })), [WAVE]);
  });

  test('blank paper gives no result, with and without grain', () => {
    for (const noise of [0, 4, 10]) assert.equal(extract(photo({ strokes: [], noise })).empty, true);
  });

  test('a picture that is already transparent works too', () => {
    const [d, w, h] = photo({ noise: 0 });
    for (let i = 0; i < d.length; i += 4) if (d[i] > 150) d[i] = d[i + 1] = d[i + 2] = d[i + 3] = 0;
    check(extract([d, w, h]), [WAVE]);
  });

  test('own color: the edge pixels have the ink color, not the paper color', () => {
    const r = extract(photo({ noise: 0 }));
    for (let i = 0; i < r.data.length; i += 4) {
      if (r.data[i + 3] < 10) continue;
      assert.ok(r.data[i] < 80 && r.data[i + 1] < 95 && r.data[i + 2] > 90, `pixel ${r.data.slice(i, i + 4)}`);
    }
  });

  test('a chosen color is used exactly', () => {
    const r = extract(photo(), { color: [1, 2, 3] });
    for (let i = 0; i < r.data.length; i += 4) if (r.data[i + 3]) assert.deepEqual([...r.data.slice(i, i + 3)], [1, 2, 3]);
  });
});

describe('which marks stay', () => {
  test('the crop fits the ink plus the margin', () => {
    const { crop } = extract(photo(), { margin: 0 });
    for (const [got, want] of [[crop.x, 115.5], [crop.y, 85.5], [crop.x + crop.w, 365], [crop.y + crop.h, 175]]) assert.ok(Math.abs(got - want) <= 4, `${got} is not near ${want}`);
    const wide = extract(photo(), { margin: 20 }).crop;
    assert.ok(wide.w > crop.w + 80 && wide.h > crop.h + 80);
  });

  test('dust and far-away marks go, a dot near the name stays', () => {
    const dot = LINE(250, 72, 251, 72), dust = LINE(200, 200, 200.2, 200), far = LINE(20, 20, 45, 20);
    const strokes = [WAVE, dot, far], p = photo({ strokes });
    const speck = photo({ strokes: [dust], pen: 1.2, noise: 0 })[0];
    for (let i = 0; i < speck.length; i++) p[0][i] = Math.min(p[0][i], speck[i]);
    const r = extract(p);
    assert.ok(alphaAt(r, 250, 72) > 200, 'the dot');
    assert.equal(alphaAt(r, 200, 200), 0, 'the dust');
    assert.ok(r.crop.x > 60, 'the far mark');
    assert.ok(extract(p, { stray: false }).crop.x < 20, 'the far mark stays when asked');
  });

  test('small print above a thick name with a thin underline goes', () => {
    const under = LINE(110, 190, 380, 186), p = photo({ pen: 8 });
    const print = Array.from({ length: 24 }, (_, i) => LINE(120 + i * 8, 40, 122 + i * 8, 47));
    for (const extra of [photo({ strokes: print, pen: 1.5 })[0], photo({ strokes: [under], pen: 2 })[0]]) for (let i = 0; i < extra.length; i++) p[0][i] = Math.min(p[0][i], extra[i]);
    const r = extract(p, { margin: 0 });
    assert.ok(r.crop.y > 75, 'the print is gone: ' + r.crop.y);
    assert.ok(r.crop.y + r.crop.h > 187 && r.crop.x + r.crop.w > 375, 'the underline stays');
  });

  test('a faint smudge with one dark pixel does not widen the crop', () => {
    const p = photo({ noise: 0 });
    for (let y = 190; y < 200; y++) for (let x = 200; x < 230; x++) for (let c = 0; c < 3; c++) p[0][(y * W + x) * 4 + c] *= x === 215 && y === 195 ? 0.2 : 0.88;
    const { crop } = extract(p, { strength: 85, margin: 0 });
    assert.ok(crop.y + crop.h < 182, String(crop.y + crop.h));
  });

  test('a dark table around the paper is not ink', () => {
    const table = (x, y) => x < 40 || y > 235 ? [70, 50, 40] : [235, 232, 222];
    check(extract(photo({ paper: table })), [WAVE]);
  });

  test('the empty corners of a straightened photo are not ink, and the dot stays', () => {
    const dot = LINE(250, 72, 251, 72), p = photo({ strokes: [WAVE, dot] });
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (x + y * 6 < 160 || (W - x) + (H - y) * 6 < 160 || y + x * 6 > W * 6 + 60 - H) p[0].fill(0, (y * W + x) * 4, (y * W + x) * 4 + 4);
    const r = S.render(S.prepare(...p, true), {});
    check(r, [WAVE, dot]);
    assert.ok(r.crop.x > 90 && r.crop.x + r.crop.w < 390 && r.crop.y > 50 && r.crop.y + r.crop.h < 200, JSON.stringify(r.crop));
  });

  test('a stain larger than the pen does not turn the dot into dirt', () => {
    const dot = LINE(250, 72, 251, 72), p = photo({ strokes: [WAVE, dot] });
    for (let y = 205; y < 230; y++) for (let x = 200; x < 230; x++) for (let c = 0; c < 3; c++) p[0][(y * W + x) * 4 + c] = 90;
    assert.ok(alphaAt(extract(p), 250, 72) > 200);
  });

  test('a stroke that runs out of the photo stays', () => {
    const long = LINE(-5, 130, 300, 120);
    assert.ok(alphaAt(extract(photo({ strokes: [long] })), 2, 130) > 200);
  });

  test('the eraser removes ink, and the crop follows', () => {
    const erase = Array.from({ length: 30 }, (_, i) => ({ x: 250 + i * 4, y: 130, r: 60 }));
    const r = extract(photo(), { erase });
    assert.ok(r.crop.x + r.crop.w < 215);
    assert.ok(alphaAt(r, ...WAVE[5]) > 200);
    assert.equal(extract(photo(), { erase: [{ x: 240, y: 130, r: 400 }] }).empty, true);
  });
});

describe('resolution', () => {
  test('4x: four times the pixels per side, same strokes', () => {
    const one = extract(photo()), four = extract(photo(), { scale: 4 });
    assert.deepEqual([four.width, four.height, four.scale], [one.width * 4, one.height * 4, 4]);
    check(four, [WAVE]);
  });

  test('4x edges are sharper than the 1x picture enlarged', () => {
    const soft = r => { let n = 0, all = 0; for (let i = 3; i < r.data.length; i += 4) { if (r.data[i] > 25 && r.data[i] < 230) n++; if (r.data[i] > 127) all++; } return n / all; };
    assert.ok(soft(extract(photo(), { scale: 4 })) < soft(extract(photo())) * 0.6);
  });

  test('the output never exceeds the limits', () => {
    const r = extract(photo(), { scale: 100 });
    assert.ok(r.width * r.height <= 24.2e6 && Math.max(r.width, r.height) <= 8193 && r.scale < 100);
  });
});

describe('outlines', () => {
  const area = l => { let s = 0; for (let i = 0, n = l.length; i < n; i += 2) s += l[i] * l[(i + 3) % n] - l[(i + 2) % n] * l[i + 1]; return s / 2; };
  const picture = (w, h, fn) => { const d = new Uint8ClampedArray(w * h * 4); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d[(y * w + x) * 4 + 3] = fn(x, y) * 255; return d; };

  test('a ring: two closed outlines with the right areas, in opposite directions', () => {
    const at = (x, y) => Math.hypot(x - 49.5, y - 49.5), edge = v => Math.min(1, Math.max(0, v + 0.5));
    const loops = S.outlines(picture(100, 100, (x, y) => Math.min(edge(40 - at(x, y)), edge(at(x, y) - 20))), 100, 100);
    assert.equal(loops.length, 2);
    const areas = loops.map(area).sort((a, b) => Math.abs(b) - Math.abs(a));
    assert.ok(Math.abs(Math.abs(areas[0]) - Math.PI * 1600) < 20 && Math.abs(Math.abs(areas[1]) - Math.PI * 400) < 20, String(areas));
    assert.ok(areas[0] * areas[1] < 0);
  });

  test('two pixels that touch at a corner, both ways: closed, and no crossing is lost', () => {
    for (const flip of [0, 1]) for (const v of [1, 0.6]) {
      const loops = S.outlines(picture(6, 6, (x, y) => ((flip ? 5 - x : x) === 2 && y === 2) || ((flip ? 5 - x : x) === 3 && y === 3) ? v : 0), 6, 6);
      assert.equal(loops.reduce((n, l) => n + l.length / 2, 0), 8);
      for (const l of loops) for (let i = 0; i < l.length; i += 2) assert.ok(Math.hypot(l[i] - l[(i + 2) % l.length], l[i + 1] - l[(i + 3) % l.length]) < 1.5);
    }
  });

  test('noise: every outline closes', () => {
    let seed = 3;
    const random = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296; };
    const loops = S.outlines(picture(60, 60, (x, y) => x && y && x < 59 && y < 59 ? random() : 0), 60, 60);
    assert.ok(loops.length > 20);
    for (const l of loops) for (let i = 0; i < l.length; i += 2) assert.ok(Math.hypot(l[i] - l[(i + 2) % l.length], l[i + 1] - l[(i + 3) % l.length]) < 1.5);
  });

  test('the SVG path stays within half a pixel of the outline', () => {
    const loop = S.outlines(picture(100, 100, (x, y) => Math.min(1, Math.max(0, 30.5 - Math.hypot(x - 50, y - 50)))), 100, 100)[0];
    const few = S.simplify(loop, 0.25);
    assert.ok(few.length < loop.length / 3);
    const n = S.curve(few).match(/-?[\d.]+/g).map(Number);
    for (let i = 0; i + 7 < n.length; i += 6) for (let t = 0; t <= 1; t += 0.1) {
      const b = [(1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t * t * (1 - t), t ** 3];
      const x = b[0] * n[i] + b[1] * n[i + 2] + b[2] * n[i + 4] + b[3] * n[i + 6], y = b[0] * n[i + 1] + b[1] * n[i + 3] + b[2] * n[i + 5] + b[3] * n[i + 7];
      assert.ok(Math.abs(Math.hypot(x - 50.5, y - 50.5) - 30) < 0.5);
    }
  });

  test('trace gives path data with the size it was drawn at', () => {
    const v = S.trace(S.prepare(...photo()), {});
    assert.match(v.path, /^M[\d.]+ [\d.]+C/);
    assert.ok(v.width > 900 && v.ink[2] > v.ink[0]);
    assert.equal(S.trace(S.prepare(...photo({ strokes: [] })), {}).empty, true);
  });
});
