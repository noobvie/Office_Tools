/* ---------- Signature ink: a photo of a signature -> clean ink on a transparent background --------
   Global OTSignature. Used by tools/signature-extractor and by the Upload tab of tools/pdf-sign.

     const job = OTSignature.open(imageData);          // one photo, or the part of it the user marked
     const r   = await job.render({ scale: 2 });       // { data, width, height, crop, scale, ink } or { empty: true }
     const v   = await job.trace({ color: [0,0,0] });  // { path, width, height, ink } or { empty: true }
     job.close();

   How it works: the paper brightness around each pixel is divided out (so shadows go away), what is
   left is the ink density, 0 for paper. Small and stray marks are dropped, the density is enlarged,
   and only then cut into opaque and transparent. Cutting after enlarging keeps the edges sharp at any
   scale. The ink color comes from the middle of the strokes, so no paper color is left at the edges.

   The same file is the worker: open() starts it, and works on the page itself where a worker cannot
   start (a page opened from disk). */
(function (root) {
  'use strict';

  const DEFAULTS = Object.freeze({
    strength: 50,     // 0..100: higher keeps fainter ink
    crisp: 50,        // 0..100: how sharp the edges are
    smooth: 20,       // 0..100: evens out grain and jagged edges
    specks: 25,       // 0..100: size of the marks that count as dirt; 0 keeps everything
    stray: true,      // drop marks away from the signature
    margin: 4,        // empty border, in percent of the longer side
    scale: 1,         // output pixels per photo pixel
    color: null,      // [r, g, b], or null for the ink's own color
    erase: null,      // [{ x, y, r }] in photo pixels: discs without ink
  });
  const MAX_PIXELS = 24_000_000, MAX_SIDE = 8192;   // what phones can still hold as a canvas
  const TRACE_PIXELS = 4_000_000;
  const PAPER_SIDE = 400;                           // the paper is estimated on a copy of this size
  const CELL = 4;                                   // the ink color is kept per CELL x CELL pixels

  const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;

  /* ---- filters on one channel ---- */

  /** Largest (sign 1) or smallest (sign -1) value within r, along rows and then columns. */
  function extreme(src, w, h, r, sign) {
    const line = (from, to, start, step, n) => {
      const queue = new Int32Array(n);
      let head = 0, tail = 0;
      for (let i = 0; i < n + r; i++) {
        if (i < n) {
          const v = from[start + i * step] * sign;
          while (tail > head && from[start + queue[tail - 1] * step] * sign <= v) tail--;
          queue[tail++] = i;
        }
        const at = i - r;
        if (at < 0) continue;
        while (queue[head] < at - r) head++;
        to[start + at * step] = from[start + queue[head] * step];
      }
    };
    const mid = new Float32Array(src.length), out = new Float32Array(src.length);
    for (let y = 0; y < h; y++) line(src, mid, y * w, 1, w);
    for (let x = 0; x < w; x++) line(mid, out, x, w, h);
    return out;
  }

  function blur(src, w, h, sigma) {
    const r = Math.max(1, Math.ceil(sigma * 2.5)), kernel = [];
    let sum = 0;
    for (let i = -r; i <= r; i++) { const k = Math.exp(-i * i / (2 * sigma * sigma)); kernel.push(k); sum += k; }
    const mid = new Float32Array(src.length), out = new Float32Array(src.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0;
      for (let i = -r; i <= r; i++) s += kernel[i + r] * src[y * w + clamp(x + i, 0, w - 1)];
      mid[y * w + x] = s / sum;
    }
    for (let i = -r; i <= r; i++) {
      const k = kernel[i + r] / sum;
      for (let y = 0; y < h; y++) {
        const from = clamp(y + i, 0, h - 1) * w, to = y * w;
        for (let x = 0; x < w; x++) out[to + x] += k * mid[from + x];
      }
    }
    return out;
  }

  /* ---- step 1: the ink density of every pixel ---- */

  /** The photo without its ink, small: { k, w, h, planes: [r, g, b] }, one value per k x k pixels. */
  function paperOf(px, w, h, outside) {
    const k = Math.max(1, Math.ceil(Math.max(w, h) / PAPER_SIDE)), sw = Math.ceil(w / k), sh = Math.ceil(h / k);
    const planes = [0, 1, 2].map(() => new Float32Array(sw * sh)), count = new Float32Array(sw * sh);
    for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i += 4) {
      if (outside && px[i + 3] < 255) continue;
      const cell = ((y / k) | 0) * sw + ((x / k) | 0), a = px[i + 3] / 255, white = 255 * (1 - a);
      for (let c = 0; c < 3; c++) planes[c][cell] += px[i + c] * a + white;
      count[cell]++;
    }
    // "Largest, then smallest, value nearby" removes dark lines thinner than 2r but leaves the edge of a
    // shadow where it is. An average would smear that edge into a dark band that looks like ink. The second
    // step reaches 2 further, because the blur after it would otherwise carry the bright side over the edge.
    const r = Math.max(4, Math.round(Math.max(sw, sh) * 0.04));
    for (const p of planes) for (let i = 0; i < p.length; i++) if (count[i]) p[i] /= count[i];
    if (outside) spread(planes, count, sw, sh);
    return { k, w: sw, h: sh, planes: planes.map(p => {
      const even = blur(p, sw, sh, k === 1 ? 1 : 0.6);
      return blur(extreme(extreme(even, sw, sh, r, 1), sw, sh, r + 2, -1), sw, sh, 1);
    }) };
  }

  /** Gives every cell without a value (count 0) the value of the nearest cell that has one. */
  function spread(planes, count, w, h) {
    const queue = new Int32Array(w * h);
    let tail = 0;
    for (let i = 0; i < count.length; i++) if (count[i]) queue[tail++] = i;
    for (let head = 0; head < tail; head++) {
      const i = queue[head], x = i % w;
      for (const n of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (n < 0 || n >= count.length || count[n]) continue;
        for (const p of planes) p[n] = p[i];
        count[n] = 1; queue[tail++] = n;
      }
    }
  }

  /** outside: transparent pixels are not white paper but no photo at all, as in the corners of a straightened one */
  function prepare(px, w, h, outside = false) {
    const paper = paperOf(px, w, h, outside), { k, w: sw, h: sh, planes } = paper;
    const dark = new Float32Array(w * h);
    const cw = Math.ceil(w / CELL), ch = Math.ceil(h / CELL);
    const hue = [0, 1, 2, 3].map(() => new Float32Array(cw * ch));     // r, g, b times weight, and the weight
    const rgb = [0, 0, 0];
    for (let y = 0, i = 0, o = 0; y < h; y++) {
      const fy = clamp((y + 0.5) / k - 0.5, 0, sh - 1), y0 = fy | 0, y1 = Math.min(y0 + 1, sh - 1), ty = fy - y0;
      for (let x = 0; x < w; x++, i += 4, o++) {
        if (outside && px[i + 3] < 255) continue;
        const fx = clamp((x + 0.5) / k - 0.5, 0, sw - 1), x0 = fx | 0, x1 = Math.min(x0 + 1, sw - 1), tx = fx - x0;
        const a = px[i + 3] / 255, white = 255 * (1 - a);
        let most = 0, luma = 0;
        for (let c = 0; c < 3; c++) {
          const p = planes[c];
          const back = (p[y0 * sw + x0] * (1 - tx) + p[y0 * sw + x1] * tx) * (1 - ty) + (p[y1 * sw + x0] * (1 - tx) + p[y1 * sw + x1] * tx) * ty;
          const left = clamp((px[i + c] * a + white) / Math.max(back, 40), 0, 1);     // 40: no noise from a black table
          rgb[c] = left;
          if (1 - left > most) most = 1 - left;
          luma += (c === 0 ? 0.3 : c === 1 ? 0.59 : 0.11) * (1 - left);
        }
        // The channel the ink absorbs most finds light blue and red pens; the brightness calms JPEG color noise.
        const d = 0.6 * most + 0.4 * luma;
        dark[o] = d;
        const weight = d * d * d, cell = ((y / CELL) | 0) * cw + ((x / CELL) | 0);
        hue[0][cell] += weight * rgb[0]; hue[1][cell] += weight * rgb[1]; hue[2][cell] += weight * rgb[2]; hue[3][cell] += weight;
      }
    }
    return { w, h, dark, levels: levelsOf(dark), cw, ch, hue: hue.map(p => blur(p, cw, ch, 1)) };
  }

  /** Where paper and ink lie on the density scale: { paper, noise, ink }; ink is 0 when there is none. */
  function levelsOf(dark) {
    const BINS = 1024, hist = new Float64Array(BINS), away = new Float64Array(BINS);
    for (let i = 0; i < dark.length; i++) hist[Math.min(BINS - 1, dark[i] * BINS | 0)]++;
    const at = (counts, from, share) => {
      let total = 0, sum = 0, i = from;
      for (let j = from; j < BINS; j++) total += counts[j];
      for (; i < BINS - 1; i++) { sum += counts[i]; if (sum >= total * share) break; }
      return i;
    };
    const middle = at(hist, 0, 0.5);
    for (let i = 0; i < BINS; i++) away[Math.abs(i - middle)] += hist[i];
    const paper = middle / BINS, noise = Math.max(0.004, 1.4826 * at(away, 0, 0.5) / BINS);
    const from = Math.min(BINS - 1, Math.ceil(Math.max(paper + 6 * noise, 0.1) * BINS));
    let found = 0;
    for (let i = from; i < BINS; i++) found += hist[i];
    return { paper, noise, ink: found < Math.max(12, dark.length * 2e-5) ? 0 : at(hist, from, 0.7) / BINS };
  }

  /* ---- step 2: which marks belong to the signature ---- */

  /** Connected marks: { label: Int32Array (0 = none), marks: [{ id, area, edge, core, x0, y0, x1, y1, border }] };
      core counts the pixels above `solid`. */
  function findMarks(dark, w, h, limit, solid) {
    const label = new Int32Array(w * h), stack = new Int32Array(w * h), marks = [];
    for (let s = 0; s < label.length; s++) {
      if (label[s] || dark[s] <= limit) continue;
      const m = { id: marks.length + 1, area: 0, edge: 0, core: 0, x0: w, y0: h, x1: 0, y1: 0, border: [0, 0, 0, 0] };
      let top = 0;
      stack[top++] = s; label[s] = m.id;
      while (top) {
        const i = stack[--top], x = i % w, y = (i - x) / w;
        m.area++;
        if (dark[i] > solid) m.core++;
        if (x < m.x0) m.x0 = x; if (x > m.x1) m.x1 = x; if (y < m.y0) m.y0 = y; if (y > m.y1) m.y1 = y;
        if (x === 0) m.border[0]++; if (x === w - 1) m.border[1]++; if (y === 0) m.border[2]++; if (y === h - 1) m.border[3]++;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = x + dx, ny = y + dy, straight = !dx || !dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) { if (straight) m.edge++; continue; }
          const n = ny * w + nx;
          if (dark[n] <= limit) { if (straight) m.edge++; continue; }
          if (!label[n]) { label[n] = m.id; stack[top++] = n; }
        }
      }
      marks.push(m);
    }
    return { label, marks };
  }

  /** The width of the pen: half of the ink lies in marks at least this wide. Stains and dots do not count. */
  function penWidth(marks) {
    const lines = marks.filter(m => m.edge * m.edge > 30 * m.area);          // a square has 16, a disc 20
    const wide = (lines.length ? lines : marks).map(m => ({ width: 2 * m.area / m.edge, area: m.area })).sort((a, b) => b.width - a.width);
    let left = wide.reduce((sum, m) => sum + m.area, 0) / 2, i = 0;
    while (i < wide.length - 1 && (left -= wide[i].area) > 0) i++;
    return Math.max(1, wide[i].width);
  }

  function chooseMarks(marks, w, h, { specks, stray }) {
    if (!marks.length) return marks;
    // The signature is the mark with the longest outline; by area, a stain or a stamp could win.
    const longest = list => list.reduce((a, b) => b.edge > a.edge ? b : a);
    const pen = penWidth(marks), least = (specks / 100) ** 2 * 8 * pen * pen;
    let kept = marks.filter(m => {
      // A faint smudge can have a few dark pixels: too few to see, but the crop would grow around them.
      if (specks > 0 && (m.area < least || m.core < Math.max(1, least / 2, 0.05 * m.area))) return false;
      // The edge of the paper or a table lies along the border of the photo; a stroke only crosses it.
      return !stray || m.border.every((n, side) => n <= Math.max(6 * pen, 0.08 * (side < 2 ? h : w)));
    });
    if (!stray || !kept.length) return kept;
    // Start with the signature and take in what lies near, until nothing near is left.
    const first = longest(kept), box = { x0: first.x0, y0: first.y0, x1: first.x1, y1: first.y1 }, near = new Set([first]);
    for (let grown = true; grown;) {
      grown = false;
      // Words of a name stand further apart than lines of text, so it reaches further sideways.
      const wide = box.x1 - box.x0, high = box.y1 - box.y0;
      const dx = Math.max(8 * pen, 0.6 * high, 0.1 * wide), dy = Math.max(8 * pen, 0.35 * high, 0.08 * wide);
      const close = Math.max(3 * pen, 0.15 * Math.min(wide, high));     // the shorter side: the photo may lie on its side
      for (const m of kept) {
        if (near.has(m)) continue;
        // A small mark must be close: a dot of the name is, the letters of printed text are not.
        const own = close + Math.max(m.x1 - m.x0, m.y1 - m.y0), rx = Math.min(dx, own), ry = Math.min(dy, own);
        if (m.x0 > box.x1 + rx || m.x1 < box.x0 - rx || m.y0 > box.y1 + ry || m.y1 < box.y0 - ry) continue;
        near.add(m); grown = true;
        box.x0 = Math.min(box.x0, m.x0); box.y0 = Math.min(box.y0, m.y0); box.x1 = Math.max(box.x1, m.x1); box.y1 = Math.max(box.y1, m.y1);
      }
    }
    return [...near];
  }

  /* ---- step 3: enlarge, cut, color ---- */

  /** For every output pixel: the first of 4 source pixels, and their Catmull-Rom weights. */
  function cubic(n, from, step) {
    const first = new Int32Array(n), weight = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      const p = from + (i + 0.5) * step - 0.5, f = Math.floor(p), t = p - f;
      first[i] = f - 1;
      weight.set([((2 - t) * t - 1) * t / 2, ((3 * t - 5) * t * t + 2) / 2, ((4 - 3 * t) * t + 1) * t / 2, (t - 1) * t * t / 2], i * 4);
    }
    return { first, weight };
  }

  function render(prep, options) {
    const o = { ...DEFAULTS, ...options }, { w, h, levels } = prep;
    if (!levels.ink) return { empty: true };
    const sigma = o.smooth / 100 * 2.5;
    const dark = sigma > 0.15 ? blur(prep.dark, w, h, sigma) : prep.dark.slice();
    for (const { x, y, r } of o.erase || []) {
      for (let j = Math.max(0, Math.ceil(y - r)); j <= Math.min(h - 1, y + r); j++) {
        const half = Math.sqrt(r * r - (j - y) ** 2);
        const a = Math.max(0, Math.ceil(x - half)), b = Math.min(w - 1, Math.floor(x + half));
        if (b >= a) dark.fill(0, j * w + a, j * w + b + 1);
      }
    }

    const more = 2 ** ((50 - o.strength) / 35), span = levels.ink - levels.paper;
    const lo = levels.paper + Math.max(2 * levels.noise, Math.max(3 * levels.noise, 0.15 * span) * more);
    const hi = Math.max(lo + 0.02, levels.paper + 0.65 * span * more);
    const { label, marks } = findMarks(dark, w, h, lo + 0.2 * (hi - lo), Math.min(0.95, lo + 0.5 * (hi - lo)));
    const kept = chooseMarks(marks, w, h, o);
    if (!kept.length) return { empty: true };

    // Only the kept marks, with the soft pixels around them.
    const wanted = new Uint8Array(marks.length + 1);
    let x0 = w, y0 = h, x1 = 0, y1 = 0;
    for (const m of kept) { wanted[m.id] = 1; x0 = Math.min(x0, m.x0); y0 = Math.min(y0, m.y0); x1 = Math.max(x1, m.x1); y1 = Math.max(y1, m.y1); }
    const near = new Float32Array(w * h);
    for (let i = 0; i < near.length; i++) near[i] = wanted[label[i]];
    const mask = extreme(near, w, h, 2, 1);
    for (let i = 0; i < dark.length; i++) if (!mask[i] || (label[i] && !wanted[label[i]])) dark[i] = 0;

    const margin = Math.max(2, Math.round(o.margin / 100 * Math.max(x1 - x0 + 1, y1 - y0 + 1)));
    const crop = { x: x0 - margin, y: y0 - margin, w: x1 - x0 + 1 + 2 * margin, h: y1 - y0 + 1 + 2 * margin };
    const scale = Math.min(o.scale, Math.sqrt((o.maxPixels || MAX_PIXELS) / (crop.w * crop.h)), MAX_SIDE / Math.max(crop.w, crop.h));
    const W = Math.max(1, Math.round(crop.w * scale)), H = Math.max(1, Math.round(crop.h * scale));

    const across = cubic(W, crop.x, crop.w / W), down = cubic(H, crop.y, crop.h / H);
    const rows = new Float32Array(W * h);
    for (let y = Math.max(0, crop.y - 2); y < Math.min(h, crop.y + crop.h + 2); y++) for (let x = 0; x < W; x++) {
      let s = 0;
      for (let j = 0; j < 4; j++) { const at = across.first[x] + j; if (at >= 0 && at < w) s += across.weight[x * 4 + j] * dark[y * w + at]; }
      rows[y * W + x] = s;
    }

    // A larger picture has softer steps from pixel to pixel, so the cut gets steeper with the scale.
    const crisp = o.crisp / 100, width = (hi - lo) / (1 + crisp * Math.max(1, 2 * scale - 1));
    const start = lo + (0.5 - 0.15 * crisp) * (hi - lo) - width / 2;
    const data = new Uint8ClampedArray(W * H * 4), ink = o.color || averageInk(prep, crop);
    const { cw, ch, hue } = prep;
    for (let y = 0, i = 0; y < H; y++) {
      const cy = clamp(((crop.y + (y + 0.5) * crop.h / H) / CELL) - 0.5, 0, ch - 1), cy0 = cy | 0, cy1 = Math.min(cy0 + 1, ch - 1), ty = cy - cy0;
      for (let x = 0; x < W; x++, i += 4) {
        let v = 0;
        for (let j = 0; j < 4; j++) { const at = down.first[y] + j; if (at >= 0 && at < h) v += down.weight[y * 4 + j] * rows[at * W + x]; }
        const alpha = clamp((v - start) / width, 0, 1) * 255;
        if (alpha < 0.5) continue;
        data[i + 3] = alpha;
        if (o.color) { data[i] = ink[0]; data[i + 1] = ink[1]; data[i + 2] = ink[2]; continue; }
        const cx = clamp(((crop.x + (x + 0.5) * crop.w / W) / CELL) - 0.5, 0, cw - 1), cx0 = cx | 0, cx1 = Math.min(cx0 + 1, cw - 1), tx = cx - cx0;
        const a = (1 - tx) * (1 - ty), b = tx * (1 - ty), c = (1 - tx) * ty, d = tx * ty;
        const p = cy0 * cw + cx0, q = cy0 * cw + cx1, r = cy1 * cw + cx0, s = cy1 * cw + cx1;
        const weight = hue[3][p] * a + hue[3][q] * b + hue[3][r] * c + hue[3][s] * d;
        for (let k = 0; k < 3; k++) data[i + k] = weight > 1e-6 ? 255 * (hue[k][p] * a + hue[k][q] * b + hue[k][r] * c + hue[k][s] * d) / weight : ink[k];
      }
    }
    return { data, width: W, height: H, crop, scale, ink };
  }

  function averageInk({ cw, ch, hue }, crop) {
    const sum = [0, 0, 0, 0];
    for (let y = Math.max(0, crop.y / CELL | 0); y < Math.min(ch, (crop.y + crop.h) / CELL); y++) {
      for (let x = Math.max(0, crop.x / CELL | 0); x < Math.min(cw, (crop.x + crop.w) / CELL); x++) for (let k = 0; k < 4; k++) sum[k] += hue[k][y * cw + x];
    }
    return sum.slice(0, 3).map(v => sum[3] ? Math.round(255 * v / sum[3]) : 0);
  }

  /* ---- outlines, for SVG ---- */

  /** Closed outlines where the alpha crosses one half: arrays [x, y, x, y, ...]. The picture's border must be empty. */
  function outlines(data, w, h) {
    const HALF = 127.5, a = (x, y) => data[(y * w + x) * 4 + 3];
    // Every crossing lies on an edge between two pixels: 2i to the right of pixel i, 2i+1 below it.
    // next[] leads from one crossing to the following one, always with the ink on the same side.
    const next = new Int32Array(w * h * 2).fill(-1);
    for (let y = 0; y < h - 1; y++) for (let x = 0; x < w - 1; x++) {
      const i = y * w + x, tl = a(x, y) > HALF, tr = a(x + 1, y) > HALF, br = a(x + 1, y + 1) > HALF, bl = a(x, y + 1) > HALF;
      const top = 2 * i, left = 2 * i + 1, right = 2 * (i + 1) + 1, bottom = 2 * (i + w);
      const into = [], out = [];                                      // clockwise around the cell
      for (const [from, to, edge] of [[tl, tr, top], [tr, br, right], [br, bl, bottom], [bl, tl, left]]) {
        if (from && !to) out.push(edge);
        else if (!from && to) into.push(edge);
      }
      if (out.length === 1) next[out[0]] = into[0];
      else if (out.length === 2) {                                    // two corners: does the ink join in the middle?
        const joined = (a(x, y) + a(x + 1, y) + a(x + 1, y + 1) + a(x, y + 1)) / 4 > HALF;
        const [p, q] = tl ? [left, right] : [top, bottom];            // where the ink begins, for the two corners
        if (tl) { next[top] = joined ? q : p; next[bottom] = joined ? p : q; }
        else { next[right] = joined ? q : p; next[left] = joined ? p : q; }
      }
    }
    const loops = [];
    for (let s = 0; s < next.length; s++) {
      if (next[s] < 0) continue;
      const loop = [];
      for (let e = s; next[e] >= 0;) {
        const i = e >> 1, x = i % w, y = (i - x) / w, below = e & 1;
        const p = a(x, y), q = below ? a(x, y + 1) : a(x + 1, y), t = (HALF - p) / (q - p);
        loop.push(x + 0.5 + (below ? 0 : t), y + 0.5 + (below ? t : 0));
        const to = next[e]; next[e] = -1; e = to;
      }
      if (loop.length >= 6) loops.push(loop);
    }
    return loops;
  }

  /** Douglas-Peucker on a closed outline: fewer points, none further off than the tolerance. */
  function simplify(loop, tolerance) {
    const n = loop.length / 2, keep = new Uint8Array(n);
    let far = 0, best = -1;
    for (let i = 1; i < n; i++) { const d = (loop[2 * i] - loop[0]) ** 2 + (loop[2 * i + 1] - loop[1]) ** 2; if (d > best) { best = d; far = i; } }
    keep[0] = keep[far] = 1;
    const work = [[0, far], [far, n]];
    while (work.length) {
      const [s, e] = work.pop(), ax = loop[2 * s], ay = loop[2 * s + 1], bx = loop[2 * (e % n)] - ax, by = loop[2 * (e % n) + 1] - ay, len = bx * bx + by * by;
      let most = tolerance * tolerance, at = -1;
      for (let i = s + 1; i < e; i++) {
        const px = loop[2 * i] - ax, py = loop[2 * i + 1] - ay, t = len ? clamp((px * bx + py * by) / len, 0, 1) : 0;
        const d = (px - t * bx) ** 2 + (py - t * by) ** 2;
        if (d > most) { most = d; at = i; }
      }
      if (at > 0) { keep[at] = 1; work.push([s, at], [at, e]); }
    }
    return loop.filter((_, i) => keep[i >> 1]);
  }

  /** A closed curve through all points as SVG path data; sharp corners stay sharp. */
  function curve(loop) {
    const n = loop.length / 2, f = v => String(Math.round(v * 100) / 100);
    const at = i => { i = (i + n) % n; return [loop[2 * i], loop[2 * i + 1]]; };
    const direction = i => {
      const [px, py] = at(i - 1), [x, y] = at(i), [nx, ny] = at(i + 1);
      const a = Math.hypot(x - px, y - py) || 1, b = Math.hypot(nx - x, ny - y) || 1;
      const ux = (x - px) / a, uy = (y - py) / a, vx = (nx - x) / b, vy = (ny - y) / b;
      if (ux * vx + uy * vy < 0.5) return [0, 0];
      const tx = ux * b + vx * a, ty = uy * b + vy * a, len = Math.hypot(tx, ty) || 1;     // the shorter side counts more
      return [tx / len, ty / len];
    };
    let d = `M${f(loop[0])} ${f(loop[1])}`;
    for (let i = 0; i < n; i++) {
      const [x, y] = at(i), [X, Y] = at(i + 1), s = Math.hypot(X - x, Y - y) / 3, [ax, ay] = direction(i), [bx, by] = direction(i + 1);
      d += `C${f(x + ax * s)} ${f(y + ay * s)} ${f(X - bx * s)} ${f(Y - by * s)} ${f(X)} ${f(Y)}`;
    }
    return d + 'Z';
  }

  function trace(prep, options) {
    const r = render(prep, { ...options, scale: 4, maxPixels: TRACE_PIXELS, crisp: Math.min(40, (options && options.crisp) ?? 40) });
    if (r.empty) return r;
    const loops = outlines(r.data, r.width, r.height).map(l => simplify(l, 0.25)).filter(l => l.length >= 6);
    return { path: loops.map(curve).join(''), width: r.width, height: r.height, ink: r.ink };
  }

  const engine = Object.freeze({ DEFAULTS, prepare, render, trace, outlines, simplify, curve });

  /* ---- the worker's side ---- */

  if (typeof WorkerGlobalScope !== 'undefined' && root instanceof WorkerGlobalScope) {
    let prep = null;
    root.onmessage = ({ data: { id, op, args } }) => {
      try {
        let result = null;
        if (op === 'load') prep = prepare(...args);
        else result = engine[op](prep, ...args);
        root.postMessage({ id, result }, result && result.data ? [result.data.buffer] : []);
      } catch (e) {
        root.postMessage({ id, error: String(e && e.message || e) });
      }
    };
    return;
  }

  /* ---- the page's side ---- */

  const SELF = typeof document !== 'undefined' && document.currentScript ? document.currentScript.src : '';

  /** @param {{data:Uint8ClampedArray,width:number,height:number}} image
      @param {{outside?:boolean}} [options]  see prepare() */
  function open(image, { outside = false } = {}) {
    const args = [image.data, image.width, image.height, outside], waiting = new Map();
    let worker = null, prep = null, count = 0, closed = false;

    const here = (op, rest) => { prep = prep || prepare(...args); return op === 'load' ? null : engine[op](prep, ...rest); };
    const ask = (op, rest) => new Promise((resolve, reject) => {
      if (closed) { reject(new Error('closed')); return; }
      const run = () => { try { resolve(here(op, rest)); } catch (e) { reject(e); } };
      if (!worker) { run(); return; }
      const id = ++count;
      waiting.set(id, { resolve, reject, run });
      worker.postMessage({ id, op, args: rest });
    });

    try { worker = SELF ? new Worker(SELF) : null; } catch { worker = null; }
    if (worker) {
      worker.onmessage = ({ data }) => {
        const w = waiting.get(data.id);
        waiting.delete(data.id);
        if (w) { if (data.error) w.reject(new Error(data.error)); else w.resolve(data.result); }
      };
      worker.onerror = e => {            // the worker did not start: do its work here
        e.preventDefault();
        worker.terminate(); worker = null;
        const left = [...waiting.values()];
        waiting.clear();
        for (const w of left) w.run();
      };
      ask('load', args).catch(() => {});
    }
    return {
      render: options => ask('render', [options]),
      trace: options => ask('trace', [options]),
      close() {
        closed = true;
        if (worker) worker.terminate();
        for (const w of waiting.values()) w.reject(new Error('closed'));
        waiting.clear(); prep = null;
      },
    };
  }

  /* ---- helpers both pages need ---- */

  /** Does the picture already have a transparent background? (canvas pixels) */
  function hasTransparency({ data }) {
    let clear = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] < 128) clear++;
    return clear > data.length / 4 * 0.05;
  }

  // "Use in Sign PDF": the picture waits in this tab's session storage and is removed when it is read.
  const HANDOFF = 'ot-signature-handoff';
  function handOff(dataUrl) { sessionStorage.setItem(HANDOFF, dataUrl); }
  function takeHandOff() {
    try {
      const url = sessionStorage.getItem(HANDOFF);
      sessionStorage.removeItem(HANDOFF);
      return url && url.startsWith('data:image/png;base64,') ? url : null;
    } catch { return null; }
  }

  root.OTSignature = Object.freeze({ ...engine, open, hasTransparency, handOff, takeHandOff });
  if (typeof module !== 'undefined' && module.exports) module.exports = root.OTSignature;
})(typeof self !== 'undefined' ? self : globalThis);
