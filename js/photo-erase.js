/* ---------- Photo erase: takes something away and makes up what was behind it ------------
   Global OTErase, module.exports in node. On the page it needs photo-ai.js and photo-worker.js. The network
   works in photo-erase-worker.js, which uses holeOf() and addDetail() of this file as well.

     for (const area of OTErase.areasOf(marks, photo)) {
       const patch = await OTErase.fill(photoCanvas, marksCanvas, area, { signal, onProgress });
       context.drawImage(patch, area.x, area.y, area.side, area.side);
     } */
(function (root) {
  'use strict';

  const SIDE = 512;                         // of the pictures that the network takes and gives
  const MARKED = 64;                        // alpha of a pixel that counts as marked
  const DETAIL_SIDE = 2048;                 // a finished square has this size at most
  const GROW = 4, SOFT = 4;                 // pixels of these pictures: around what was marked, then to fade out

  /* ── which parts of the photo ── */

  /** The marked places as boxes, those near each other as one. mask: { width, height, alpha } */
  function boxesOf({ width, height, alpha }) {
    const seen = new Uint8Array(alpha.length), boxes = [], stack = [];
    for (let start = 0; start < alpha.length; start++) {
      if (seen[start] || alpha[start] < MARKED) continue;
      const box = { left: width, top: height, right: 0, bottom: 0 };
      seen[start] = 1;
      stack.push(start);
      while (stack.length) {
        const i = stack.pop(), x = i % width, y = (i - x) / width;
        box.left = Math.min(box.left, x);
        box.right = Math.max(box.right, x + 1);
        box.top = Math.min(box.top, y);
        box.bottom = Math.max(box.bottom, y + 1);
        for (const [next, inside] of [[i - 1, x > 0], [i + 1, x + 1 < width], [i - width, y > 0], [i + width, y + 1 < height]]) {
          if (!inside || seen[next] || alpha[next] < MARKED) continue;
          seen[next] = 1;
          stack.push(next);
        }
      }
      boxes.push(box);
    }
    return boxes;
  }

  const longest = b => Math.max(b.right - b.left, b.bottom - b.top);
  const union = (a, b) => ({
    left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom),
  });

  /** The network has to see this much around a hole to know how to go on. */
  const AROUND = 2.4;

  /** Squares of the photo that are filled one after another: { x, y, side } in its pixels. They can reach over the
      right and the lower border of a narrow photo. mask: { width, height, alpha } of the whole photo */
  function areasOf(mask, { width, height }) {
    const scale = width / mask.width;
    let boxes = boxesOf(mask);
    // Two places that one square can show just as sharp are one job.
    for (let i = 0; i < boxes.length; i++) {
      for (let k = i + 1; k < boxes.length; k++) {
        const both = union(boxes[i], boxes[k]);
        if (longest(both) * AROUND * scale > Math.max(SIDE, 1.3 * AROUND * scale * Math.max(longest(boxes[i]), longest(boxes[k])))) continue;
        boxes[i] = both;
        boxes.splice(k, 1);
        k = i;                                       // it may reach others now
      }
    }
    return boxes.map(b => {
      const side = Math.round(Math.min(Math.max(width, height), Math.max(SIDE, longest(b) * scale * AROUND)));
      const place = (from, to, size) => Math.round(Math.max(0, Math.min(size - side, (from + to) / 2 * scale - side / 2)));
      return { x: place(b.left, b.right, width), y: place(b.top, b.bottom, height), side };
    });
  }

  /* ── the hole ── */

  /** The largest value, or the mean, of every pixel's neighbours up to `radius` away in both directions. */
  function overNeighbours(values, side, radius, largest) {
    let from = values;
    for (const step of [1, side]) {
      const to = new Float32Array(from.length), line = step === 1 ? side : 1;
      for (let l = 0; l < side; l++) {
        for (let i = 0; i < side; i++) {
          let result = 0;
          for (let d = -radius; d <= radius; d++) {
            const v = from[l * line + Math.max(0, Math.min(side - 1, i + d)) * step];
            result = largest ? Math.max(result, v) : result + v;
          }
          to[l * line + i * step] = largest ? result : result / (2 * radius + 1);
        }
      }
      from = to;
    }
    return from;
  }

  /** alpha: what was marked in the square, a byte for each pixel. -> { hole, cover }: hole = 1 where the network
      makes something up; cover = 0 to 1, how much of that is shown. Around the hole it fades out over pixels that
      are the same in both. */
  function holeOf(alpha, side = SIDE) {
    const marked = Float32Array.from(alpha, a => (a >= MARKED ? 1 : 0));
    const hole = overNeighbours(marked, side, GROW, true);
    const wide = overNeighbours(hole, side, SOFT / 2, true), soft = overNeighbours(wide, side, SOFT / 2, false);
    return { hole: Uint8Array.from(hole), cover: soft.map((v, i) => (hole[i] ? 1 : v)) };
  }

  /* ── fine detail ── */

  const BLOCK = 8, STEP = 6;                // pixels of a small picture: what is taken over at once, and how far apart
  const MAX_SOURCES = 3000;
  // What counts against a place, in the units of difference(): being far away, and being used once more. Going on
  // where the block before was taken from is worth more than a slightly better match, or the seams show.
  const FAR = 1600, AGAIN = 60, GOES_ON = 0.35;

  /** The mean of its four corners' values at a place between the pixels of a picture. */
  function between(picture, side, x, y, c) {
    const x0 = Math.max(0, Math.min(side - 1, Math.floor(x))), y0 = Math.max(0, Math.min(side - 1, Math.floor(y)));
    const x1 = Math.min(side - 1, x0 + 1), y1 = Math.min(side - 1, y0 + 1), u = Math.max(0, x - x0), v = Math.max(0, y - y0);
    const at = (px, py) => picture[(py * side + px) * 4 + c];
    return (at(x0, y0) * (1 - u) + at(x1, y0) * u) * (1 - v) + (at(x0, y1) * (1 - u) + at(x1, y1) * u) * v;
  }

  /** What a block looks like: its color, and in 4 x 4 fields how the brightness changes. */
  function describe(small, side, x, y) {
    const about = new Float32Array(19);
    for (let dy = 0; dy < BLOCK; dy++) {
      for (let dx = 0; dx < BLOCK; dx++) {
        const i = ((y + dy) * side + x + dx) * 4, field = 3 + (dy >> 1) * 4 + (dx >> 1);
        for (let c = 0; c < 3; c++) {
          about[c] += small[i + c] / (BLOCK * BLOCK);
          about[field] += small[i + c] / 12;
        }
      }
    }
    const mean = (about[0] + about[1] + about[2]) / 3;
    for (let k = 3; k < about.length; k++) about[k] -= mean;
    return about;
  }

  /** The network knows nothing of details that a small picture cannot show, so a large hole would look blurred. This
      takes them from the most similar places around it.
      @param small  the filled square at the size of the network, RGBA
      @param sharp  the same square of the photo with largeSide pixels, RGBA. Its hole is filled here
      @param {{width:number, height:number}} inside  how much of the small picture is photo, and not a mirror image */
  function addDetail(small, sharp, largeSide, { hole, cover }, inside, side = SIDE) {
    const scale = largeSide / side, isFree = (x, y) => {
      for (let dy = 0; dy < BLOCK; dy++) for (let dx = 0; dx < BLOCK; dx++) if (hole[(y + dy) * side + x + dx]) return false;
      return true;
    };
    let sources = [];
    for (let y = 0; y + BLOCK <= inside.height; y += 3) for (let x = 0; x + BLOCK <= inside.width; x += 3) if (isFree(x, y)) sources.push({ x, y });
    const every = Math.max(1, sources.length / MAX_SOURCES);
    sources = Array.from({ length: Math.floor(sources.length / every) }, (_, i) => sources[Math.floor(i * every)]);
    for (const source of sources) Object.assign(source, { about: describe(small, side, source.x, source.y), used: 0 });
    const difference = (a, b, most) => {
      let sum = 0;
      for (let k = 0; k < a.length && sum < most; k++) sum += (a[k] - b[k]) ** 2;
      return sum;
    };

    const taken = new Map();                         // place in the hole -> where its detail comes from
    function bestFor(x, y) {
      const about = describe(small, side, x, y);
      let best = null, least = Infinity;
      for (const source of sources) {
        const against = FAR * ((source.x - x) ** 2 + (source.y - y) ** 2) / side ** 2 + AGAIN * source.used;
        if (against >= least) continue;
        const cost = against + difference(about, source.about, least - against);
        if (cost < least) { least = cost; best = source; }
      }
      let next = best;
      for (const [dx, dy] of [[STEP, 0], [0, STEP]]) {
        const before = taken.get((y - dy) * side + x - dx), px = before && before.x + dx, py = before && before.y + dy;
        if (!before || px + BLOCK > inside.width || py + BLOCK > inside.height || !isFree(px, py)) continue;
        const cost = GOES_ON * difference(about, describe(small, side, px, py), least / GOES_ON);
        if (cost < least) { least = cost; next = { x: px, y: py }; }
      }
      if (next === best) best.used++;
      taken.set(y * side + x, next);
      return next;
    }

    const sums = new Map();                          // row of the large picture -> { detail, weight }
    const length = Math.ceil(BLOCK * scale), edge = (BLOCK - STEP) * scale;
    const fade = i => Math.min(1, (i + 0.5) / edge, (length - i - 0.5) / edge);
    for (let y = 0; y + BLOCK <= side && sources.length; y += STEP) {
      for (let x = 0; x + BLOCK <= side; x += STEP) {
        if (isFree(x, y)) continue;
        const best = bestFor(x, y);
        const toX = Math.round(x * scale), toY = Math.round(y * scale), fromX = Math.round(best.x * scale), fromY = Math.round(best.y * scale);
        for (let dy = 0; dy < length && toY + dy < largeSide && fromY + dy < largeSide; dy++) {
          if (!sums.has(toY + dy)) sums.set(toY + dy, { detail: new Float32Array(3 * largeSide), weight: new Float32Array(largeSide) });
          const { detail, weight } = sums.get(toY + dy), sy = (fromY + dy + 0.5) / scale - 0.5;
          for (let dx = 0; dx < length && toX + dx < largeSide && fromX + dx < largeSide; dx++) {
            const w = fade(dx) * fade(dy), sx = (fromX + dx + 0.5) / scale - 0.5, i = ((fromY + dy) * largeSide + fromX + dx) * 4;
            weight[toX + dx] += w;
            for (let c = 0; c < 3; c++) detail[(toX + dx) * 3 + c] += w * (sharp[i + c] - between(small, side, sx, sy, c));
          }
        }
      }
    }

    const covers = new Float32Array(cover.length * 4);
    cover.forEach((v, i) => { covers[i * 4] = v * 255; });
    for (let y = 0; y < largeSide; y++) {
      const row = sums.get(y), sy = (y + 0.5) / scale - 0.5;
      for (let x = 0; x < largeSide; x++) {
        const i = (y * largeSide + x) * 4, sx = (x + 0.5) / scale - 0.5, shown = between(covers, side, sx, sy, 0);
        if (shown > 0) {
          const w = row && row.weight[x] > 0 ? 1 / Math.max(row.weight[x], 0.05) : 0;
          for (let c = 0; c < 3; c++) sharp[i + c] = between(small, side, sx, sy, c) + (w && row.detail[x * 3 + c] * w);
        }
        sharp[i + 3] = shown;
      }
    }
    return sharp;
  }

  /* ── filling ── */

  /** A square of a canvas with `size` pixels. What lies outside the canvas is a mirror image. scale: between the
      area's pixels and those of the canvas. -> { ctx, inside }, inside = how much of it is not mirrored */
  function squareOf(source, { x, y, side }, size, scale = 1) {
    const ctx = root.OTPhotoRender.canvasContext(size, size), k = size / side;
    const w = Math.min(side, source.width / scale - x), h = Math.min(side, source.height / scale - y);
    ctx.imageSmoothingQuality = 'high';
    for (const [flipX, flipY] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      if ((flipX && w * k > size - 0.5) || (flipY && h * k > size - 0.5)) continue;
      ctx.setTransform(flipX ? -1 : 1, 0, 0, flipY ? -1 : 1, flipX * 2 * w * k, flipY * 2 * h * k);
      ctx.drawImage(source, x * scale, y * scale, w * scale, h * scale, 0, 0, w * k, h * k);
    }
    ctx.resetTransform();
    return { ctx, inside: { width: Math.floor(w * k), height: Math.floor(h * k) } };
  }

  /**
   * @param {HTMLCanvasElement} photo
   * @param {HTMLCanvasElement} marks  the whole photo at any size, opaque where something has to go
   * @param {object} area  one of areasOf()
   * @param {{signal?:AbortSignal, onProgress?:function}} [options]  see OTAi.ask()
   * @returns {Promise<HTMLCanvasElement>} a picture for this square, transparent where the photo stays
   */
  async function fill(photo, marks, area, options = {}) {
    const { release } = root.OTPhotoRender;
    const take = (source, size, scale) => {
      const { ctx, inside } = squareOf(source, area, size, scale), { data } = ctx.getImageData(0, 0, size, size);
      release(ctx.canvas);
      return { data, inside };
    };
    const { data: marked } = take(marks, SIDE, marks.width / photo.width);
    const { data: image, inside } = take(photo, SIDE), largeSide = Math.min(DETAIL_SIDE, area.side);
    const { data: sharp } = largeSide > SIDE ? take(photo, largeSide) : { data: null };
    const { patch, side } = await root.OTAi.ask('photo-erase-worker.js', { marked, image, sharp, largeSide, inside },
      [marked.buffer, image.buffer, ...(sharp ? [sharp.buffer] : [])], { ...options, failed: 'This could not be erased.' });
    const ctx = root.OTPhotoRender.canvasContext(side, side);
    ctx.putImageData(new ImageData(patch, side, side), 0, 0);
    return ctx.canvas;
  }

  const api = Object.freeze({ SIDE, areasOf, holeOf, addDetail, fill });
  root.OTErase = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
