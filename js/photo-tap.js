/* ---------- Photo tap: which thing is at this place of the photo ------------------------
   Global OTTap, module.exports in node. On the page it needs photo-ai.js and photo-worker.js. The network
   works in photo-tap-worker.js, which uses lightOf() and choicesFrom() of this file as well.

     const area = OTTap.areaFor(point, seen, photo, last);
     const { choices, best } = await OTTap.find(photoCanvas, key, area, point, { signal, onProgress });
     choices[best]      // { side, alpha }: a square picture that is laid over the area */
(function (root) {
  'use strict';

  const SIDE = 1024;                        // of the picture that the network takes, and of the masks given here
  const SMALL = 256;                        // of the masks that the network gives

  /* ── what the network looks at ── */

  const MUCH = 0.5;                         // from this share of the photo on, it looks at all of it
  const MARGIN = 0.1;                       // around what is seen, and where a place is too near the border of an area
  const LEAST = 128;                        // pixels of the photo

  /**
   * The part of the photo for the network, in its pixels. Small things are found only when it is not much more
   * than what the user sees.
   * @param {{x:number, y:number}} point
   * @param {object} seen  { x, y, width, height }: what the user sees of the photo
   * @param {{width:number, height:number}} photo
   * @param {object} [last]  the area of the tap before. It is taken again if it is as good: that is much faster
   */
  function areaFor(point, seen, photo, last = null) {
    const all = { x: 0, y: 0, width: photo.width, height: photo.height };
    const span = (from, length, most) => {
      const size = Math.min(most, Math.max(LEAST, Math.round(length * (1 + 2 * MARGIN))));
      return [Math.round(Math.max(0, Math.min(most - size, from + length / 2 - size / 2))), size];
    };
    let wanted = all;
    if (seen.width * seen.height < MUCH * photo.width * photo.height) {
      const [x, width] = span(seen.x, seen.width, photo.width), [y, height] = span(seen.y, seen.height, photo.height);
      wanted = { x, y, width, height };
    }
    if (!last) return wanted;
    const inside = (at, from, size, most) => (from === 0 || at >= from + MARGIN * size) && (from + size >= most || at <= from + size - MARGIN * size);
    const ratio = Math.sqrt((last.width * last.height) / (wanted.width * wanted.height));
    const isGood = ratio > 0.6 && ratio < 1.6
      && inside(point.x, last.x, last.width, photo.width) && inside(point.y, last.y, last.height, photo.height);
    return isGood ? last : wanted;
  }

  /* ── from the network's numbers to masks ── */

  /** The mean of every pixel's neighbours up to `radius` away. */
  function mean(values, width, height, radius) {
    const rows = new Float32Array(values.length), result = new Float32Array(values.length);
    for (let y = 0; y < height; y++) {
      const start = y * width;
      let sum = 0;
      for (let x = 0; x < Math.min(radius, width); x++) sum += values[start + x];
      for (let x = 0; x < width; x++) {
        if (x + radius < width) sum += values[start + x + radius];
        if (x > radius) sum -= values[start + x - radius - 1];
        rows[start + x] = sum / (Math.min(width - 1, x + radius) - Math.max(0, x - radius) + 1);
      }
    }
    const sums = new Float64Array(width);            // row by row as well: jumping from row to row is slow
    const count = (y, sign) => { for (let x = 0; x < width; x++) sums[x] += sign * rows[y * width + x]; };
    for (let y = 0; y < Math.min(radius, height); y++) count(y, 1);
    for (let y = 0; y < height; y++) {
      if (y + radius < height) count(y + radius, 1);
      if (y > radius) count(y - radius - 1, -1);
      const share = 1 / (Math.min(height - 1, y + radius) - Math.max(0, y - radius) + 1);
      for (let x = 0; x < width; x++) result[y * width + x] = sums[x] * share;
    }
    return result;
  }

  /** Patches of pixels that touch each other and are all in the mask, or all out of it.
      -> { label: of each pixel, patches: [{ isIn, size, atBorder }] } */
  function patchesOf(isIn, side) {
    const label = new Int32Array(isIn.length).fill(-1), patches = [], stack = [];
    for (let start = 0; start < isIn.length; start++) {
      if (label[start] >= 0) continue;
      const patch = { isIn: isIn[start], size: 0, atBorder: false }, id = patches.push(patch) - 1;
      label[start] = id;
      stack.push(start);
      while (stack.length) {
        const i = stack.pop(), x = i % side, y = (i - x) / side;
        patch.size++;
        if (x === 0 || y === 0 || x === side - 1 || y === side - 1) patch.atBorder = true;
        for (const [next, exists] of [[i - 1, x > 0], [i + 1, x + 1 < side], [i - side, y > 0], [i + side, y + 1 < side]]) {
          if (!exists || label[next] >= 0 || isIn[next] !== patch.isIn) continue;
          label[next] = id;
          stack.push(next);
        }
      }
    }
    return { label, patches };
  }

  const CRUMB = 0.1, HOLE = 0.01;           // parts of the largest patch
  const SURE = 8;

  /** Takes crumbs away that lie far from the thing, and closes tiny holes. values: above 0 = in the mask */
  function cleaned(values, side, at) {
    const soft = mean(values, side, side, 1), { label, patches } = patchesOf(Uint8Array.from(soft, v => (v > 0 ? 1 : 0)), side);
    const largest = patches.reduce((most, p) => (p.isIn ? Math.max(most, p.size) : most), 0), tapped = label[at];
    return soft.map((v, i) => {
      const { isIn, size, atBorder } = patches[label[i]];
      if (isIn) return size < CRUMB * largest && label[i] !== tapped ? -SURE : v;
      return !atBorder && size < HOLE * largest ? SURE : v;
    });
  }

  const REACH = 6, EVEN = 1e-4;             // of the guided filter: pixels, and how little brightness may change

  /** What refined() has to know of a picture, SIDE x SIDE: its brightness from 0 to 1, and how much that changes. */
  function lightOf(rgba) {
    const grey = new Float32Array(SIDE * SIDE), squares = new Float32Array(SIDE * SIDE);
    for (let i = 0; i < grey.length; i++) {
      grey[i] = (0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2]) / 255;
      squares[i] = grey[i] * grey[i];
    }
    const average = mean(grey, SIDE, SIDE, REACH), spread = mean(squares, SIDE, SIDE, REACH);
    for (let i = 0; i < spread.length; i++) spread[i] -= average[i] * average[i];
    return { grey, average, spread };
  }

  /** A small mask at full size, with its edge where the photo has one (a guided filter, He et al. 2010).
      light: from lightOf() -> Uint8Array, alpha */
  function refined(values, { grey, average, spread }) {
    const scale = SIDE / SMALL, alpha = new Uint8Array(SIDE * SIDE);
    let left = SMALL, top = SMALL, right = 0, bottom = 0;
    for (let i = 0; i < values.length; i++) {
      if (values[i] <= 0) continue;
      const x = i % SMALL, y = (i - x) / SMALL;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
    const away = Math.ceil(2 * REACH / scale) + 1;   // only there can anything be seen
    const x0 = Math.max(0, left - away) * scale, y0 = Math.max(0, top - away) * scale;
    const width = Math.min(SMALL, right + 1 + away) * scale - x0, height = Math.min(SMALL, bottom + 1 + away) * scale - y0, size = width * height;
    const rough = new Float32Array(size), both = new Float32Array(size);
    for (let y = 0; y < height; y++) {
      const v = Math.max(0, Math.min(SMALL - 1.001, (y0 + y + 0.5) / scale - 0.5)), row = Math.floor(v), down = v - row;
      for (let x = 0; x < width; x++) {
        const u = Math.max(0, Math.min(SMALL - 1.001, (x0 + x + 0.5) / scale - 0.5)), column = Math.floor(u), across = u - column, k = row * SMALL + column;
        const value = (values[k] * (1 - across) + values[k + 1] * across) * (1 - down) + (values[k + SMALL] * (1 - across) + values[k + SMALL + 1] * across) * down;
        const i = y * width + x;
        rough[i] = 1 / (1 + Math.exp(-2 * value));
        both[i] = rough[i] * grey[(y0 + y) * SIDE + x0 + x];
      }
    }
    const roughMean = mean(rough, width, height, REACH), slope = mean(both, width, height, REACH), level = roughMean;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x, p = (y0 + y) * SIDE + x0 + x;
        slope[i] = (slope[i] - average[p] * roughMean[i]) / (spread[p] + EVEN);
        level[i] = roughMean[i] - slope[i] * average[p];
      }
    }
    const steep = mean(slope, width, height, REACH), base = mean(level, width, height, REACH);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x, p = (y0 + y) * SIDE + x0 + x;
        alpha[p] = Math.max(0, Math.min(1, (steep[i] * grey[p] + base[i] - 0.1) / 0.8)) * 255;
      }
    }
    return alpha;
  }

  /** How much of two masks is the same: what both have, by what one of them has. */
  function likeness(a, b) {
    let both = 0, either = 0;
    for (let i = 0; i < a.length; i++) {
      const inA = a[i] > 0, inB = b[i] > 0;
      if (inA && inB) both++;
      if (inA || inB) either++;
    }
    return either ? both / either : 1;
  }

  /**
   * The network's guesses what is meant, for example a wheel, its car, and the car with its driver.
   * @param {Float32Array} masks  SMALL x SMALL numbers for each guess
   * @param {Float32Array} scores  how good the network thinks each guess is
   * @param {{x:number, y:number}} point  0 to 1
   * @param {object} light  of the picture, from lightOf()
   * @returns {{ choices: {side:number, alpha:Uint8Array}[], best:number }} the smallest first; none that is empty or
   *   nearly the same as another one
   */
  function choicesFrom(masks, scores, point, light) {
    const size = SMALL * SMALL, pixel = v => Math.max(0, Math.min(SMALL - 1, Math.floor(v * SMALL)));
    const at = pixel(point.y) * SMALL + pixel(point.x), guesses = [];
    for (const k of [...scores.keys()].sort((a, b) => scores[b] - scores[a])) {        // the best of those that are alike stays
      const values = cleaned(masks.subarray(k * size, (k + 1) * size), SMALL, at);
      const count = values.reduce((sum, v) => sum + (v > 0 ? 1 : 0), 0);
      if (count && !guesses.some(g => likeness(g.values, values) > 0.9)) guesses.push({ values, count });
    }
    if (!guesses.length) return { choices: [], best: -1 };
    const [first] = guesses;
    guesses.sort((a, b) => a.count - b.count);
    return { choices: guesses.map(({ values }) => ({ side: SIDE, alpha: refined(values, light) })), best: guesses.indexOf(first) };
  }

  /* ── finding ── */

  /**
   * @param {HTMLCanvasElement} photo
   * @param {string} key  another one whenever the photo has other pixels
   * @param {object} area  from areaFor()
   * @param {{x:number, y:number}} point  in pixels of the photo
   * @param {{signal?:AbortSignal, onProgress?:function}} [options]  see OTAi.ask()
   * @returns {Promise<object>} as from choicesFrom(). Rejects with a message for the user
   */
  async function find(photo, key, area, point, options = {}) {
    const ctx = root.OTPhotoRender.canvasContext(SIDE, SIDE), { x, y, width, height } = area;
    ctx.fillStyle = 'white';                         // behind transparent parts, which would be black otherwise
    ctx.fillRect(0, 0, SIDE, SIDE);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(photo, x, y, width, height, 0, 0, SIDE, SIDE);
    const { data } = ctx.getImageData(0, 0, SIDE, SIDE);
    root.OTPhotoRender.release(ctx.canvas);
    const message = { rgba: data, key: [key, x, y, width, height].join(), point: { x: (point.x - x) / width, y: (point.y - y) / height } };
    return root.OTAi.ask('photo-tap-worker.js', message, [data.buffer], { ...options, failed: 'Nothing could be marked here.' });
  }

  const api = Object.freeze({ SIDE, SMALL, areaFor, lightOf, choicesFrom, find });
  root.OTTap = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
