/* What can be told from the pixels of a photo: where the subject and its head are, which part of the photo suits a
   goal, whether the photo is tilted, and whether it has an empty border. Global peMeasure, module.exports in node:
   plain numbers, no page in here.

   A frame is { x, y, w, h } by its middle, like in pe-geometry.js; it may reach beyond the photo. These are rules of
   thumb. What they lead to is always a step that the user can take back. */
const peMeasure = (() => {
  'use strict';

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  /* ── the subject ── */

  const SPECKS = 0.002;                  // this part of the subject may lie outside its box: leftovers of the cut-out
  const HEAD_TALL = 1.35;                // a head from chin to crown, in widths

  /** The first and the last place in a list between which nearly everything is. */
  function middlePart(sums) {
    const least = sums.reduce((a, b) => a + b, 0) * SPECKS;
    const find = list => { let seen = 0; return list.findIndex(v => (seen += v) > least); };
    return [find(sums), sums.length - find([...sums].reverse())];
  }

  /**
   * @param {{width, height, alpha}} mask  see pe-backdrop.js
   * @param {{width, height}} size  of the photo; everything is in its pixels
   * @returns {{left, top, right, bottom, touches:{left, top, right, bottom}, head:{x, top, width}, columns:number[]} | null}
   *   touches: the subject goes on beyond this side of the photo. head: of a person; of anything else, what is at the
   *   top. columns: how much of the subject is in each column of the mask
   */
  function subjectOf({ width, height, alpha }, size) {
    const rows = new Array(height).fill(0), across = new Array(width).fill(0), columns = new Array(width).fill(0);
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i++) {
        columns[x] += alpha[i] * alpha[i];           // what is only half there counts for little
        if (alpha[i] > 127) { rows[y]++; across[x]++; }
      }
    }
    if (!rows.some(Boolean)) return null;
    const [top, bottom] = middlePart(rows), [left, right] = middlePart(across), away = 0.01;
    const sx = size.width / width, sy = size.height / height;
    const head = headOf({ width, alpha }, { left, top, right, bottom });
    return {
      left: left * sx, right: right * sx, top: top * sy, bottom: bottom * sy,
      touches: { left: left <= width * away, right: right >= width * (1 - away), top: top <= height * away, bottom: bottom >= height * (1 - away) },
      head: { x: head.x * sx, top: head.top * sy, width: head.width * sx }, columns,
    };
  }

  /** Goes down from the top until it has seen a piece that is taller than wide. That is the head, before the
      shoulders begin. An ear or a raised finger is one as well, and too narrow to count. */
  function headOf({ width, alpha }, { left, top, right, bottom }) {
    const w = right - left, h = bottom - top, runs = [];
    let widest = 0;
    for (let y = top; y < bottom; y++) {
      const run = longestRun(alpha, y * width, left, right);
      runs.push(run);
      widest = Math.max(widest, run.length);
      const deep = y - top + 1;
      if (deep >= 1.25 * widest && widest >= 0.28 * w && deep >= 0.04 * h) break;
    }
    const wide = runs.filter(r => r.length > widest / 2);
    return {
      x: wide.reduce((sum, r) => sum + r.from + r.length / 2, 0) / wide.length, top,
      width: Math.min(widest, h / HEAD_TALL),                          // a face that fills the photo
    };
  }

  function longestRun(alpha, row, left, right) {
    let best = { from: left, length: 0 };
    for (let x = left, from = left; x <= right; x++) {
      if (x < right && alpha[row + x] > 127) continue;
      if (x - from > best.length) best = { from, length: x - from };
      from = x + 1;
    }
    return best;
  }

  /* ── the frame for a goal ── */

  /** Moves a frame, and makes it smaller where it has to be, until it is inside the photo. */
  function inside(f, { width, height }) {
    const k = Math.min(1, width / f.w, height / f.h), w = f.w * k, h = f.h * k;
    return { x: clamp(f.x, w / 2, width - w / 2), y: clamp(f.y, h / 2, height - h / 2), w, h };
  }

  /** A frame that may go beyond the photo, but not where the subject is cut off by its border: that would show. */
  function besideCuts(f, { width, height }, touches) {
    const out = { ...f };
    const align = (at, extent, length, near, far) => {
      const first = f[extent] / 2, last = length - f[extent] / 2;
      if (touches[near] && touches[far]) return length / 2;
      if (touches[near]) return Math.max(f[at], first);
      return touches[far] ? Math.min(f[at], last) : f[at];
    };
    out.x = align('x', 'w', width, 'left', 'right');
    out.y = align('y', 'h', height, 'top', 'bottom');
    return out;
  }

  /** Where a frame of this width has most of the subject in it -> its middle, as close to `wanted` as possible. */
  function busiest(columns, w, wanted, width) {
    const step = width / columns.length, count = Math.min(columns.length, Math.round(w / step)), sums = [];
    let sum = 0;
    columns.forEach((v, i) => {
      sum += v - (i >= count ? columns[i - count] : 0);
      if (i >= count - 1) sums.push({ x: (i + 1 - count / 2) * step, sum });
    });
    const most = Math.max(...sums.map(s => s.sum)), good = sums.filter(s => s.sum >= 0.99 * most);
    return good.reduce((a, b) => (Math.abs(b.x - wanted) < Math.abs(a.x - wanted) ? b : a)).x;
  }

  /**
   * The part of the photo for a goal.
   * @param {object|null} subject  from subjectOf(); null = not known, then it is the middle of the photo
   * @param {{kind:string, ratio:number, share?:number, above?:number}} goal  ratio = width to height
   *     'object'  all of the subject, which fills `share` of the frame
   *     'head'    the head is `share` of the height and has `above` of it over it
   *     'scene'   as much of the photo as possible around the subject
   * @param {boolean} canExtend  the frame may go beyond the photo, because the background is made anew
   */
  function frameFor(subject, size, { kind, ratio, share = 1, above = 0 }, canExtend) {
    const most = Math.min(size.width, size.height * ratio);
    if (!subject) return { x: size.width / 2, y: size.height / 2, w: most, h: most / ratio };
    const { left, top, right, bottom, touches, head, columns } = subject, middle = { x: (left + right) / 2, y: (top + bottom) / 2 };
    let f;
    if (kind === 'head') {
      const h = head.width * HEAD_TALL / share;
      f = { x: head.x, y: head.top + (0.5 - above) * h, w: h * ratio, h };
    } else {
      const needed = Math.max(right - left, (bottom - top) * ratio) / share, w = kind === 'scene' ? clamp(needed, 0.6 * most, most) : needed;
      const h = w / ratio;
      // Where not all of it fits, the upper part counts: that is where the face is.
      f = { x: kind === 'scene' ? busiest(columns, w, middle.x, size.width) : middle.x, y: bottom - top > h ? top + 0.46 * h : middle.y, w, h };
    }
    return canExtend ? besideCuts(f, size, touches) : inside(f, size);
  }

  /** Is what lies around the subject inside this frame even and bright, as for a passport photo?
      The first argument is a copy of the photo of any size, as ImageData; size is that of the photo. */
  function hasPlainBackground({ width, height, data }, mask, frame, size) {
    const kx = width / size.width, ky = height / size.height;
    const x0 = clamp(Math.floor((frame.x - frame.w / 2) * kx), 0, width), x1 = clamp(Math.ceil((frame.x + frame.w / 2) * kx), 0, width);
    const y0 = clamp(Math.floor((frame.y - frame.h / 2) * ky), 0, height), y1 = clamp(Math.ceil((frame.y + frame.h / 2) * ky), 0, height);
    let n = 0, sum = 0, squares = 0, color = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const at = Math.floor(y * mask.height / height) * mask.width + Math.floor(x * mask.width / width);
        if (mask.alpha[at] > 5) continue;
        const i = (y * width + x) * 4, r = data[i], g = data[i + 1], b = data[i + 2], light = (r + g + b) / 3;
        n++;
        sum += light;
        squares += light * light;
        color += Math.max(r, g, b) - Math.min(r, g, b);
      }
    }
    if (n < 50) return false;
    const mean = sum / n;
    return mean > 200 && Math.sqrt(Math.max(0, squares / n - mean * mean)) < 14 && color / n < 26;
  }

  /* ── a tilted photo ── */

  const TILT = { most: 7, step: 0.25, least: 0.7 };
  const FAINT = 10;                      // of 255: a horizon in haze has not much more

  /**
   * How far the photo has to be turned to be level, in degrees; 0 when it is level or when that is not clear. Looks
   * for one long straight line that is nearly level, or nearly upright: at its angle, its edges fall into one row.
   * The first argument is a copy of about 500 pixels, as ImageData.
   */
  function tiltOf({ width, height, data }) {
    const light = new Float32Array(width * height);
    for (let i = 0; i < light.length; i++) light[i] = 0.2126 * data[i * 4] + 0.7152 * data[i * 4 + 1] + 0.0722 * data[i * 4 + 2];
    /** How steep it is across a line at i; 0 beside the steepest place. */
    const across = (i, step) => {
      const here = Math.abs(light[i + step] - light[i - step]);
      return here < Math.abs(light[i + 2 * step] - light[i]) || here < Math.abs(light[i] - light[i - 2 * step]) ? 0 : here;
    };
    const level = [], upright = [];                  // for each edge: the place along the line, and across it
    for (let y = 2; y < height - 2; y++) {
      for (let x = 2; x < width - 2; x++) {
        const i = y * width + x, sideways = Math.abs(light[i + 1] - light[i - 1]), down = Math.abs(light[i + width] - light[i - width]);
        if (Math.max(sideways, down) < FAINT) continue;
        if (down > 3 * sideways && across(i, width)) level.push(x - width / 2, y - height / 2);
        else if (sideways > 3 * down && across(i, 1)) upright.push(y - height / 2, width / 2 - x);
      }
    }
    // Upright lines need to be clearer: buildings lean when they are photographed from below.
    const a = longestLine(level, width, height, 0.36, 0.7), b = longestLine(upright, height, width, 0.45, 0.6);
    if (!a && !b || a && b && Math.abs(a.angle - b.angle) > 0.8) return 0;
    const angle = a && b ? (a.angle + b.angle) / 2 : (a || b).angle;
    return Math.abs(angle) >= TILT.least ? -Math.round(angle * 10) / 10 : 0;
  }

  /** The angle of the longest line among edges, or null when it has less than `least` of the length of the photo, or
      when at other angles there is one of more than `rival` of its length. */
  function longestLine(points, length, depth, least, rival) {
    if (points.length < length * least) return null;
    const middle = Math.ceil(depth / 2 + length * 0.15) + 10, rows = new Float32Array(2 * middle + 1), found = [];
    for (let angle = -TILT.most - 1; angle <= TILT.most + 1; angle += TILT.step) {
      const slope = Math.tan(angle * Math.PI / 180);
      rows.fill(0);
      for (let i = 0; i < points.length; i += 2) {
        const at = points[i + 1] - points[i] * slope + middle, row = Math.floor(at);
        rows[row] += 1 - at + row;
        rows[row + 1] += at - row;
      }
      let longest = 0;
      for (let i = 9; i < rows.length - 9; i++) {
        const here = rows[i] + Math.max(rows[i - 1], rows[i + 1]);
        if (here <= longest) continue;
        let around = 0;                              // in leaves and other textures every row has as many edges
        for (let k = 3; k <= 8; k++) around += rows[i - k] + rows[i + k];
        longest = Math.max(longest, here - around / 6);
      }
      found.push({ angle, longest });
    }
    const best = found.reduce((x, y) => (y.longest > x.longest ? y : x)), away = f => Math.abs(f.angle - best.angle);
    if (best.longest < least * length || Math.abs(best.angle) > TILT.most) return null;
    if (found.some(f => away(f) >= 1.5 && f.longest > rival * best.longest)) return null;
    let sum = 0, weights = 0;                        // between two steps
    for (const f of found) if (away(f) <= TILT.step) { sum += f.angle * f.longest ** 2; weights += f.longest ** 2; }
    return { angle: sum / weights };
  }

  /* ── an empty border ── */

  /**
   * The part of a scan or a screenshot without its border of one color -> frame in parts of the picture, 0 to 1,
   * or null when there is none. The picture has to begin with a straight line: an object in front of a white wall
   * has no border.
   */
  function withoutBorder({ width, height, data }) {
    const differs = (i, j) => Math.max(Math.abs(data[i] - data[j]), Math.abs(data[i + 1] - data[j + 1]), Math.abs(data[i + 2] - data[j + 2]), Math.abs(data[i + 3] - data[j + 3]));
    /** Lines of one side that are empty. at(line, place) = index of a pixel */
    const depth = (lines, length, at) => {
      const color = at(0, length >> 1);
      let line = 0;
      for (; line < lines; line++) {
        let other = 0;
        for (let place = 0; place < length; place++) if (differs(at(line, place), color) > 12) other++;
        if (other <= length * 0.005) continue;
        // One line can be a mixture of border and picture.
        let full = 0;
        for (let place = 0; place < length; place++) if (differs(at(Math.min(lines - 1, line + 2), place), color) > 24) full++;
        return { line: line && line + 1, isStraight: full > length * 0.5 };
      }
      return { line: lines, isStraight: false };
    };
    const rowAt = (y, x) => (y * width + x) * 4, columnAt = (x, y) => (y * width + x) * 4;
    const top = depth(height, width, rowAt), bottom = depth(height, width, (y, x) => rowAt(height - 1 - y, x));
    if (top.line >= height) return null;             // one color all over
    // The columns only between those: a black bar above and below does not count as a side.
    const y0 = top.line, rows = height - top.line - bottom.line;
    if (rows < height * 0.2) return null;
    const left = depth(width, rows, (x, y) => columnAt(x, y0 + y)), right = depth(width, rows, (x, y) => columnAt(width - 1 - x, y0 + y));
    const sides = [top, bottom, left, right], lines = [height, height, width, width];
    if (sides.some(s => s.line && !s.isStraight)) return null;
    if (!sides.some((s, i) => s.line >= Math.max(3, lines[i] * 0.01))) return null;
    const w = (width - left.line - right.line) / width, h = rows / height;
    return w < 0.2 ? null : { x: left.line / width + w / 2, y: top.line / height + h / 2, w, h };
  }

  const api = Object.freeze({ subjectOf, frameFor, hasPlainBackground, tiltOf, withoutBorder });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  return api;
})();
