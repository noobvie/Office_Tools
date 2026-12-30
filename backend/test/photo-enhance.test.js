'use strict';

// js/photo-enhance.js: what Auto Enhance decides for typical photos, the slider maths, blur and
// sharpening, and that rendering in bands equals rendering whole. Photos are synthetic; whether
// a result looks good needs a person and real photos.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const E = require('../../js/photo-enhance.js');

/* ---- helpers ---- */

function randomizer(seed) {
  return () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296; };
}
/** w x h pixels from fn(x, y, random) -> [r, g, b, a = 255] */
function image(w, h, fn, seed = 1) {
  const random = randomizer(seed), d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i += 4) { const p = fn(x, y, random); d.set([p[0], p[1], p[2], p[3] ?? 255], i); }
  return d;
}
const noise = (w, h, seed = 7, alpha = false) => image(w, h, (x, y, r) => [r() * 256, r() * 256, r() * 256, alpha ? r() * 256 : 255], seed);
/** Greys spread evenly between two values (0..1), with a gain per channel. */
const greys = (lo, hi, gain = [1, 1, 1]) => image(64, 64, (x, y) => { const v = (lo + (hi - lo) * (y * 64 + x) / 4095) * 255; return gain.map(g => v * g); });
const flat = (...p) => image(8, 8, () => p);
const mean = d => { let s = 0; for (let i = 0; i < d.length; i += 4) s += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]; return s / (d.length / 4); };
const alphas = d => d.filter((_, i) => i % 4 === 3);
const recipeOf = d => E.autoRecipe(E.analyse(d));
/** Full Auto Enhance on a copy of a square image. */
function enhanced(d, strength = 1) {
  const side = Math.sqrt(d.length / 4);
  return E.render(d.slice(), side, side, { auto: E.atStrength(recipeOf(d), strength) });
}
const noWhiteBalance = r => assert.deepEqual(r.wb, [1, 1, 1]);
const adj = values => ({ adj: { ...E.NEUTRAL, ...values } });

const STRONG = { auto: { black: 0.05, white: 0.9, gamma: 0.7, curve: 0.3, wb: [1.1, 1, 0.9], sat: 1.1, sharpen: 0.35 },
  adj: { brightness: 120, contrast: 130, saturate: 80, hue: 40, temp: -20, blur: 3, sharpen: 1.5 } };

/* ---- Auto Enhance ---- */

describe('analysis', () => {
  test('percentiles, mean and neutral share of an even grey ramp', () => {
    const s = E.analyse(greys(0, 1));
    for (const [key, want] of [['p005', 0.005], ['p05', 0.05], ['p50', 0.5], ['p95', 0.95], ['p995', 0.995], ['mean', 0.5]]) {
      assert.ok(Math.abs(s[key] - want) < 0.01, `${key} = ${s[key]}`);
    }
    assert.equal(s.chroma, 0);
  });
  test('transparent pixels are ignored', () => {
    const photo = greys(0.2, 0.7), mixed = new Uint8ClampedArray(photo.length * 2);
    mixed.set(photo);                                                    // the other half: transparent, bright red
    for (let i = photo.length; i < mixed.length; i += 4) mixed.set([255, 0, 0, i % 8 ? 0 : 127], i);
    assert.deepEqual(E.analyse(mixed), E.analyse(photo));
    assert.equal(E.analyse(image(4, 4, () => [9, 9, 9, 0])), null);
    assert.equal(E.isNeutral({ auto: E.atStrength(E.autoRecipe(null), 1) }), true);
  });
});

describe('what Auto Enhance decides', () => {
  test('underexposed gets brighter, washed out gets darker', () => {
    const dark = greys(0, 0.35), pale = greys(0.4, 0.95);
    assert.ok(mean(enhanced(dark)) > mean(dark) * 1.4);
    assert.ok(recipeOf(dark).notes.includes('brightened'));
    assert.ok(mean(enhanced(pale)) < mean(pale) * 0.95);
    assert.ok(recipeOf(greys(0.5, 1)).gamma > 1);
    assert.ok(recipeOf(greys(0.5, 1)).notes.includes('darkened'));
  });
  test('a well exposed photo keeps its exposure', () => {
    const r = recipeOf(greys(0, 1));
    assert.deepEqual([r.gamma, r.black, r.white, r.curve], [1, 0, 1, 0]);
    assert.deepEqual(r.notes, ['good']);
    for (const m of [0.37, 0.5, 0.67]) assert.equal(recipeOf(greys(m - 0.33, m + 0.33)).gamma, 1, `median ${m}`);
  });
  test('levels and gamma stay inside their limits, whatever the photo', () => {
    for (let lo = 0; lo < 1; lo += 0.1) {
      for (let hi = lo + 0.05; hi <= 1; hi += 0.1) {
        const r = recipeOf(greys(lo, hi));
        const where = `${lo.toFixed(2)}..${hi.toFixed(2)}`;
        assert.ok(r.black >= 0 && r.black <= 0.12 && r.white >= 0.45 && r.white <= 1, where);
        assert.ok(r.gamma >= 0.55 && r.gamma <= 1.45 && r.curve >= 0 && r.curve <= 0.35, where);
        assert.ok(r.sat >= 1 && r.sat <= 1.1 && r.wb.every(x => x >= 0.88 && x <= 1.14), where);
      }
    }
  });
  test('night with bright highlights gets 35% of the lift', () => {
    const night = image(64, 64, (x, y, r) => { const v = r() < 0.02 ? 250 : 5 + r() * 40; return [v, v, v]; });
    const s = E.analyse(night), r = E.autoRecipe(s);
    const median = (s.p50 - r.black) / (r.white - r.black);
    const full = Math.log(0.36) / Math.log(median);
    assert.ok(Math.abs(r.gamma - (1 + (full - 1) * 0.35)) < 1e-9);
    assert.ok(r.notes.includes('low-key'));
    const noLights = image(64, 64, (x, y, r2) => { const v = 5 + r2() * 40; return [v, v, v]; });
    assert.ok(recipeOf(noLights).gamma < r.gamma);
  });
  test('a small bright object in front of black: the lift stays small, the backdrop stays dark', () => {
    // No highlights, so the scene counts as underexposed; the median lies in the backdrop.
    const object = (x, y) => x > 20 && x < 40 && y > 20 && y < 40;
    const backdrop = black => image(64, 64, (x, y, r) => { const v = object(x, y) ? 90 + r() * 60 : black + r() * 4; return [v, v, v]; });
    const onBlack = recipeOf(backdrop(2)), onGrey = recipeOf(backdrop(22));
    assert.ok(onBlack.gamma > onGrey.gamma + 0.1, `${onBlack.gamma} ${onGrey.gamma}`);
    const out = enhanced(backdrop(2)), corner = out.subarray(0, 40).filter((_, i) => i % 4 !== 3);
    assert.ok(Math.max(...corner) < 40, String(Math.max(...corner)));
  });
  test('a product in front of white: not darkened, and the white stays white', () => {
    const photo = image(64, 64, (x, y, r) => {
      if (x < 12 || x > 51 || y < 12 || y > 51) return [255, 255, 255];
      const v = 10 + r() * 190;
      return [v, v * 1.08, v * 1.12];                                      // a cast that would be corrected elsewhere
    });
    const r = recipeOf(photo), out = enhanced(photo);
    assert.ok(E.analyse(photo).white > 0.3 && r.gamma <= 1, String(r.gamma));
    noWhiteBalance(r);
    assert.deepEqual([...out.subarray(0, 3)], [255, 255, 255]);
    assert.ok(!r.notes.includes('darkened') && !r.notes.includes('white-balance'), r.notes.join());
  });
  test('white balance fades out as more of the photo is clipped white', () => {
    const cast = share => {
      const r = recipeOf(image(64, 64, (x, y, rnd) => { const v = 50 + rnd() * 150, n = () => rnd() * 24 - 12; return y < share * 64 ? [255, 255, 255] : [v * 1.06 + n(), v + n(), v * 0.94 + n()]; }));
      return Math.abs(r.wb[2] - 1);
    };
    assert.ok(cast(0) > 0.03 && cast(0) > cast(0.15) && cast(0.15) > cast(0.25), [0, 0.15, 0.25].map(cast).join());
    assert.equal(cast(0.35), 0);
  });
  test('the note about brightness is what happens to the photo', () => {
    let brightened = 0, darkened = 0, neither = 0;
    for (let lo = 0; lo < 0.9; lo += 0.08) {
      for (let hi = lo + 0.1; hi <= 1; hi += 0.09) {
        const d = greys(lo, hi, [1.06, 1, 0.95]), { notes } = recipeOf(d), shift = (mean(enhanced(d)) - mean(d)) / 255;
        const where = `${lo.toFixed(2)}..${hi.toFixed(2)} ${notes} ${shift.toFixed(3)}`;
        if (notes.includes('brightened')) { brightened++; assert.ok(shift > 0.02, where); }
        else if (notes.includes('darkened')) { darkened++; assert.ok(shift < -0.02, where); }
        else { neither++; assert.ok(Math.abs(shift) < 0.04, where); }
      }
    }
    assert.ok(brightened && darkened && neither);
  });
  test('high-key: no exposure or white-balance change', () => {
    const snow = greys(0.65, 1, [1, 0.97, 0.9]);
    const r = recipeOf(snow);
    assert.equal(r.gamma, 1);
    noWhiteBalance(r);
    assert.ok(r.notes.includes('high-key'));
    assert.ok(Math.abs(mean(enhanced(snow)) - mean(snow)) < 0.04 * 255);
  });
  test('sepia keeps its tint', () => {
    // The CSS sepia() filter over every grey: too few neutral pixels to judge the light by.
    noWhiteBalance(recipeOf(greys(0, 1, [1.351, 1.203, 0.937])));
    // A fainter tone whose pixels do count as neutral: recognised by its one uniform hue.
    const r = recipeOf(greys(0.4, 0.95, [1, 0.92, 0.8]));
    assert.ok(r.notes.includes('toned'));
    noWhiteBalance(r);
    assert.equal(r.sat, 1);
  });
  test('greyscale stays grey', () => {
    for (const d of [greys(0, 0.3), greys(0.3, 0.6), greys(0.5, 1)]) {
      const out = enhanced(d, 1.5);
      for (let i = 0; i < out.length; i += 4) assert.ok(out[i] === out[i + 1] && out[i] === out[i + 2]);
    }
  });
  test('a flat image does not change', () => {
    for (const p of [[0, 0, 0], [255, 255, 255], [100, 120, 140]]) {
      assert.deepEqual(enhanced(flat(...p), 1.5), flat(...p));
      assert.deepEqual(recipeOf(flat(...p)).notes, ['flat']);
    }
  });
  test('a light colour cast is reduced, not reversed', () => {
    const cast = image(64, 64, (x, y, r) => { const v = 40 + r() * 180, n = () => (r() - 0.5) * 60; return [v * 1.05 + n(), v + n(), v * 0.92 + n()]; });
    const r = recipeOf(cast);
    assert.ok(r.wb[0] < 1 && r.wb[2] > 1, r.wb.join());
    const before = E.analyse(cast).neutral, after = before.map((x, i) => x * r.wb[i]);
    assert.ok(after[0] > after[2]);
    assert.ok(after[0] / after[2] < before[0] / before[2]);
  });
  test('coloured stage light gets a much weaker lift and no white balance', () => {
    const stage = image(64, 64, (x, y, r) => [30 + r() * 120, r() * 12, 20 + r() * 60]);
    const s = E.analyse(stage), r = E.autoRecipe(s);
    assert.ok(r.notes.includes('coloured-light'));
    noWhiteBalance(r);
    assert.ok(r.gamma > E.autoRecipe({ ...s, neutralShare: 0.05 }).gamma);
  });
});

describe('strength', () => {
  const recipe = E.autoRecipe(E.analyse(greys(0.03, 0.4, [1, 0.95, 0.9])));
  test('0 is identity, 1 is the recipe', () => {
    for (const none of [0, -1, NaN, undefined]) {
      const d = noise(16, 16, 3, true);
      assert.deepEqual(E.render(d.slice(), 16, 16, { auto: E.atStrength(recipe, none) }), d);
      assert.equal(E.isNeutral({ auto: E.atStrength(recipe, none) }), true);
    }
    const one = E.atStrength(recipe, 1);
    for (const key of ['black', 'white', 'gamma', 'curve', 'sat', 'sharpen']) assert.ok(Math.abs(one[key] - recipe[key]) < 1e-12, key);
  });
  test('more strength, more change; the recipe itself is not touched', () => {
    const d = greys(0.03, 0.4), before = JSON.stringify(recipe);
    const m = [0, 0.5, 1, 1.5].map(k => mean(enhanced(d, k)));
    assert.ok(m[0] < m[1] && m[1] < m[2] && m[2] < m[3], m.join());
    assert.equal(JSON.stringify(recipe), before);
  });
  test('150% of the most extreme recipes stays valid, and tones keep their order', () => {
    for (const gamma of [0.6, 1.45]) {
      const extreme = { black: 0.12, white: 0.65, gamma, curve: 0.35, wb: [0.88, 1, 1.14], sat: 1.1, sharpen: 0.35, notes: [] };
      assert.deepEqual(E.atStrength(extreme, 99), E.atStrength(extreme, 1.5));
      const ramp = image(256, 1, x => [x, x, x]);
      E.applyTone(ramp, { ...E.atStrength(extreme, 1.5), sat: 1 });
      for (let i = 4; i < ramp.length; i++) if (i % 4 < 3) assert.ok(ramp[i] >= ramp[i - 4]);
    }
  });
});

/* ---- sliders ---- */

describe('sliders', () => {
  const one = values => Array.from(E.render(flat(100, 120, 140, 200), 8, 8, adj(values)).slice(0, 4));
  /** Within a few levels, as browsers round between the filters. */
  const near = (got, want) => got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) <= 3, `${got} vs ${want}`));

  test('neutral settings change no byte', () => {
    const d = noise(20, 20, 5, true);
    for (const s of [undefined, null, {}, { auto: null, adj: null }, { adj: E.NEUTRAL }, adj({ hue: 360 }), adj({ blur: 0.4 }), { adj: { brightness: NaN, blur: 'x' } }]) {
      assert.deepEqual(E.render(d.slice(), 20, 20, s), d);
      assert.equal(E.isNeutral(s), true);
      assert.equal(E.bandPadding(s), 0);
    }
  });
  test('each slider does what its CSS filter does', () => {
    assert.deepEqual(one({ brightness: 200 }), [200, 240, 255, 200]);
    near(one({ contrast: 200 }), [73, 113, 153, 200]);
    near(one({ saturate: 0 }), [117, 117, 117, 200]);
    near(one({ hue: 180 }), [134, 114, 94, 200]);
    assert.deepEqual(one({ hue: 360 }), [100, 120, 140, 200]);
    for (const [key, value] of [['brightness', 101], ['contrast', 99], ['saturate', 150], ['hue', 1], ['temp', 1], ['blur', 1], ['sharpen', 0.5]]) {
      assert.equal(E.isNeutral(adj({ [key]: value })), false, key);
    }
  });
  test('temperature: warm lowers blue most, cold lowers red most', () => {
    const [r, g, b] = one({ temp: 50 });
    assert.ok(r === 100 && g < 120 && 140 - b > 120 - g);
    const cold = one({ temp: -50 });
    assert.ok(cold[2] === 140 && cold[0] < 100);
  });
  test('settings for a smaller copy: same colours, less blur and sharpening, the original untouched', () => {
    const at = E.atScale(STRONG, 0.5);
    assert.deepEqual({ ...at.auto, sharpen: 0 }, { ...STRONG.auto, sharpen: 0 });
    assert.deepEqual([at.adj.brightness, at.adj.blur, at.adj.sharpen, at.auto.sharpen], [120, 1.5, 0.375, 0.35 / 4]);
    assert.equal(STRONG.adj.blur, 3);
    assert.equal(E.isNeutral(E.atScale({ auto: null, adj: { ...E.NEUTRAL } }, 0.1)), true);
  });
  test('missing sliders count as neutral', () => {
    const d = noise(9, 9);
    assert.deepEqual(E.render(d.slice(), 9, 9, { adj: { brightness: 130 } }), E.render(d.slice(), 9, 9, adj({ brightness: 130 })));
  });
  test('alpha never changes, with everything switched on', () => {
    const d = noise(40, 40, 9, true);
    assert.deepEqual(alphas(E.render(d.slice(), 40, 40, STRONG)), alphas(d));
  });
  test('the steps run in their fixed order', () => {
    const d = noise(24, 24, 4), want = d.slice();
    E.applyTone(want, STRONG.auto);
    E.applyManual(want, STRONG.adj);
    E.blur(want, 24, 24, STRONG.adj.blur);
    E.sharpen(want, 24, 24, STRONG.auto.sharpen);
    E.sharpenManual(want, 24, 24, STRONG.adj.sharpen);
    assert.deepEqual(E.render(d.slice(), 24, 24, STRONG), want);
  });
});

/* ---- blur and sharpening ---- */

describe('blur', () => {
  test('one bright pixel spreads exactly as far as the radius, evenly in all directions', () => {
    for (const radius of [1, 2, 3, 6]) {
      const size = 2 * radius + 5, c = radius + 2;
      const d = image(size, size, (x, y) => (x === c && y === c ? [255, 255, 255] : [0, 0, 0]));
      E.blur(d, size, size, radius);
      const v = (x, y) => d[(y * size + x) * 4];
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          if (Math.max(Math.abs(x - c), Math.abs(y - c)) > radius) assert.equal(v(x, y), 0);
          assert.ok(v(x, y) === v(size - 1 - x, y) && v(x, y) === v(y, x));
        }
      }
      assert.ok(v(c, c) < 255);
      // The far end is too faint to see in one pixel, so a bright half plane shows it.
      const edge = image(size, size, x => (x > c ? [255, 255, 255] : [0, 0, 0]));
      E.blur(edge, size, size, radius);
      assert.ok(edge[(c * size + c + 1 - radius) * 4] > 0 && edge[(c * size + c - radius) * 4] === 0, `radius ${radius}`);
    }
  });
  test('it matches the plain definition: two boxes each way, borders repeated', () => {
    const w = 13, h = 9, radius = 5, d = noise(w, h, 21, true), got = d.slice();
    E.blur(got, w, h, radius);
    const weights = new Array(2 * radius + 1).fill(0);
    for (let a = -2; a <= 2; a++) for (let b = -3; b <= 3; b++) weights[a + b + radius]++;
    const px = (x, y) => (Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))) * 4;
    const want = d.slice();
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const sum = [0, 0, 0]; let total = 0;
      for (let j = -radius; j <= radius; j++) for (let i = -radius; i <= radius; i++) {
        const p = px(x + i, y + j), k = weights[i + radius] * weights[j + radius] * d[p + 3];
        for (let c = 0; c < 3; c++) sum[c] += k * d[p + c];
        total += k;
      }
      if (d[px(x, y) + 3]) sum.forEach((s, c) => { want[px(x, y) + c] = s * 255 / (total * 255); });
    }
    // One level of play: the test and the code divide in a different order.
    got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) <= 1, `byte ${i}: ${v} vs ${want[i]}`));
  });
  test('no dark fringe next to transparent black', () => {
    const d = image(20, 20, x => (x < 10 ? [200, 150, 100, 255] : [0, 0, 0, 0])), before = d.slice();
    E.blur(d, 20, 20, 6);
    assert.deepEqual(d, before);
  });
  test('images smaller than the radius', () => {
    for (const [w, h] of [[1, 1], [2, 1], [1, 5], [3, 3]]) {
      const d = image(w, h, () => [10, 200, 30]);
      E.blur(d, w, h, 20);
      assert.deepEqual(d, image(w, h, () => [10, 200, 30]));
    }
  });
});

describe('sharpening', () => {
  test('auto: an edge gets steeper without colour fringes, faint noise stays', () => {
    const edge = image(9, 9, x => (x < 4 ? [80, 80, 80] : [160, 160, 160])), out = edge.slice();
    E.sharpen(out, 9, 9, 0.35);
    const at = x => out[(4 * 9 + x) * 4];
    assert.ok(at(3) < 80 && at(4) > 160 && at(1) === 80);
    for (let i = 0; i < out.length; i += 4) assert.ok(out[i] === out[i + 1] && out[i] === out[i + 2]);
    const faint = image(9, 9, (x, y) => { const v = 100 + (x + y) % 2 * 2; return [v, v, v]; }), copy = faint.slice();
    E.sharpen(faint, 9, 9, 1);
    assert.deepEqual(faint, copy);
  });
  test('auto: no bright rim along a cut-out', () => {
    const cut = image(9, 9, x => (x < 5 ? [120, 120, 120, 255] : [0, 0, 0, 0])), copy = cut.slice();
    E.sharpen(cut, 9, 9, 0.5);
    assert.deepEqual(cut, copy);
  });
  test('manual: identical to the kernel written out in full', () => {
    const full = (d, w, h, k) => {
      const copy = d.slice(), at = (x, y, c) => copy[(y * w + x) * 4 + c];
      for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) for (let c = 0; c < 3; c++) {
        d[(y * w + x) * 4 + c] = Math.min(255, Math.max(0,
          -k * at(x, y - 1, c) - k * at(x - 1, y, c) + (1 + 4 * k) * at(x, y, c) - k * at(x + 1, y, c) - k * at(x, y + 1, c)));
      }
      return d;
    };
    for (const k of [0.5, 1, 2.5, 5]) {
      for (const [w, h] of [[17, 11], [3, 3], [2, 9], [9, 2], [1, 1]]) {
        const d = noise(w, h, 31, true), got = d.slice();
        E.sharpenManual(got, w, h, k);
        assert.deepEqual(got, w < 3 || h < 3 ? d : full(d.slice(), w, h, k), `${k} on ${w}x${h}`);
      }
    }
  });
});

/* ---- bands ---- */

/** The parts of a 2D canvas that renderBands uses, over a plain array. */
function fakeCanvas(width, height, data = new Uint8ClampedArray(width * height * 4)) {
  const canvas = { width, height, data };
  const copy = (from, fw, sx, sy, w, h, to, tw, dx, dy) => {
    for (let y = 0; y < h; y++) to.set(from.subarray(((sy + y) * fw + sx) * 4, ((sy + y) * fw + sx + w) * 4), ((dy + y) * tw + dx) * 4);
  };
  canvas.context = {
    writes: [],
    clearRect() { data.fill(0); },
    drawImage(src, sx, sy, w = src.width, h = src.height, dx = 0, dy = 0) { copy(src.data, src.width, sx, sy, w, h, data, width, dx, dy); },
    getImageData(x, y, w, h) { const out = new Uint8ClampedArray(w * h * 4); copy(data, width, x, y, w, h, out, w, 0, 0); return { data: out, width: w, height: h }; },
    putImageData(img, dx, dy, x, y, w, h) { this.writes.push([dy + y, h]); copy(img.data, img.width, x, y, w, h, data, width, dx + x, dy + y); },
  };
  canvas.getContext = () => canvas.context;
  return canvas;
}

describe('rendering in bands', () => {
  const w = 23, h = 61;
  const cases = {
    'everything on': STRONG,
    'blur 20': adj({ blur: 20 }),
    'both sharpenings': { auto: STRONG.auto, adj: { sharpen: 5 } },
    'manual sharpening': adj({ sharpen: 0.5 }),
    'auto only': { auto: STRONG.auto },
    'colour only': adj({ hue: 90 }),
  };

  test('padding covers the blur and one row per sharpening', () => {
    assert.deepEqual(Object.values(cases).map(E.bandPadding), [5, 20, 2, 1, 1, 0]);
  });
  test('the plan covers every row once and never leaves the image', () => {
    for (const height of [1, 2, 511, 512, 513, 1300]) {
      for (const pad of [0, 1, 22]) {
        let next = 0;
        for (const b of E.bandPlan(height, 512, pad)) {
          assert.equal(b.y, next);
          assert.ok(b.rows > 0 && b.top >= 0 && b.top <= b.y && b.top + b.height <= height && b.top + b.height >= b.y + b.rows);
          assert.ok(b.y - b.top === Math.min(pad, b.y));
          next += b.rows;
        }
        assert.equal(next, height);
      }
    }
  });
  test('bands equal the whole, byte for byte', async () => {
    for (const alpha of [false, true]) {
      const src = noise(w, h, 77, alpha);
      for (const [name, settings] of Object.entries(cases)) {
        const whole = E.render(src.slice(), w, h, settings);
        for (const bandRows of [1, 2, 7, 16, 60, 61, 500]) {
          const dest = fakeCanvas(w, h);
          assert.equal(await E.renderBands(fakeCanvas(w, h, src.slice()), dest.context, w, h, settings, { bandRows, makeCanvas: fakeCanvas }), true);
          assert.deepEqual(dest.data, whole, `${name}, ${bandRows} rows`);
        }
      }
    }
  });
  test('neutral settings copy the image without reading a pixel', async () => {
    const src = noise(w, h, 78, true), dest = fakeCanvas(w, h, noise(w, h, 79));
    assert.equal(await E.renderBands(fakeCanvas(w, h, src), dest.context, w, h, {}, { makeCanvas: () => assert.fail('no canvas needed') }), true);
    assert.deepEqual(dest.data, src);
  });
  test('progress, waiting, cancelling, and the band canvas is always released', async () => {
    const src = fakeCanvas(w, h, noise(w, h, 80)), seen = [];
    let band, waiting = false;
    const makeCanvas = (cw, ch) => (band = fakeCanvas(cw, ch));
    const onYield = async (done, total) => { assert.equal(waiting, false); waiting = true; await new Promise(setImmediate); waiting = false; seen.push([done, total]); };
    const dest = fakeCanvas(w, h);
    await E.renderBands(src, dest.context, w, h, STRONG, { bandRows: 20, makeCanvas, onYield });
    assert.deepEqual(seen, [[20, h], [40, h], [60, h], [61, h]]);
    assert.deepEqual(dest.context.writes, [[0, 20], [20, 20], [40, 20], [60, 1]]);
    assert.deepEqual([band.width, band.height], [0, 0]);

    const part = fakeCanvas(w, h);
    let calls = 0;
    assert.equal(await E.renderBands(src, part.context, w, h, STRONG, { bandRows: 20, makeCanvas, isCancelled: () => ++calls > 2 }), false);
    assert.equal(part.context.writes.length, 1);
    assert.equal(band.width, 0);
    assert.equal(await E.renderBands(src, part.context, w, h, {}, { isCancelled: () => true }), false);

    await assert.rejects(E.renderBands(src, { putImageData() { throw new Error('boom'); } }, w, h, STRONG, { makeCanvas }), /boom/);
    assert.equal(band.width, 0);
  });
});
