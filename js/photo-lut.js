/* ---------- Color tables (LUTs): make, read from a .cube file, apply to pixels ------------
   Global OTLut (page and worker), module.exports in node. No DOM, no canvas.

     const lut = OTLut.fromFormula((r, g, b) => [r, g * 0.9, b]);        // all 0..1
     const lut = OTLut.parseCube(text);                                 // or an Error that the user can read
     OTLut.apply(rgba, lut, 0.8);                                       // in place, 80% strong

   A table says for size x size x size colors what becomes of them; a color in between is interpolated.
   It is a plain object, so that it can be sent to a worker:
     size    points along each side
     table   Float32Array of size^3 * 3 values, 0..255. As in a .cube file, red changes fastest
     axes    for red, green and blue: where each of the 256 input values lies along its side, 0..size-1.
             A curve per channel (a 1D LUT) is the plain 2-point table with the curve in its axes. */
(function (root) {
  'use strict';

  const SIZE = 33;                      // what is common for photos; own looks are smooth, so it is plenty
  const MAX_SIZE = 65, MAX_CURVE = 65536;
  const MAX_FILE_BYTES = 20e6;          // a table of 65 with nine digits per value has 10 MB

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  const axis = position => Float32Array.from({ length: 256 }, (_, i) => position(i / 255));
  const evenAxes = size => { const even = axis(v => v * (size - 1)); return [even, even, even]; };

  /** @param {function} colour  (r, g, b) -> [r, g, b], each 0..1 */
  function fromFormula(colour, size = SIZE) {
    const table = new Float32Array(size ** 3 * 3), last = size - 1;
    for (let b = 0, i = 0; b < size; b++) {
      for (let g = 0; g < size; g++) {
        for (let r = 0; r < size; r++, i += 3) {
          const out = colour(r / last, g / last, b / last);
          for (let c = 0; c < 3; c++) table[i + c] = out[c] * 255;
        }
      }
    }
    return { size, table, axes: evenAxes(size) };
  }

  /**
   * Changes `rgba` in place; alpha stays. strength 0..1 mixes with the photo as it was.
   * A color is interpolated between the four corners of the tetrahedron around it and not between the eight
   * of the cube: that is faster, and greys stay as neutral as the table has them. A pixel depends on
   * nothing but itself, so parts of a photo fit together.
   */
  function apply(rgba, { size, table, axes }, strength = 1) {
    const step = [3, size * 3, size * size * 3], [red, green, blue] = step, far = red + green + blue;
    // For each input value: its cell as an offset into the table, and how far into the cell it lies.
    const cells = axes.map((positions, c) => Int32Array.from(positions, p => Math.min(Math.floor(p), size - 2) * step[c]));
    const parts = axes.map((positions, c) => Float64Array.from(positions, (p, i) => p - cells[c][i] / step[c]));
    const [cellR, cellG, cellB] = cells, [partR, partG, partB] = parts;

    for (let i = 0; i < rgba.length; i += 4) {
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      const x = partR[r], y = partG[g], z = partB[b];
      // From the near corner to the far one along the sides, the longest way first: two corners in between.
      let first, second, most, middle, least;
      if (x >= y) {
        if (y >= z) { first = red; second = red + green; most = x; middle = y; least = z; }
        else if (x >= z) { first = red; second = red + blue; most = x; middle = z; least = y; }
        else { first = blue; second = red + blue; most = z; middle = x; least = y; }
      } else if (z >= y) { first = blue; second = green + blue; most = z; middle = y; least = x; }
      else if (z >= x) { first = green; second = green + blue; most = y; middle = z; least = x; }
      else { first = green; second = red + green; most = y; middle = x; least = z; }

      const o = cellR[r] + cellG[g] + cellB[b], p = o + first, q = o + second, s = o + far;
      const a0 = 1 - most, a1 = most - middle, a2 = middle - least;
      const newR = table[o] * a0 + table[p] * a1 + table[q] * a2 + table[s] * least;
      const newG = table[o + 1] * a0 + table[p + 1] * a1 + table[q + 1] * a2 + table[s + 1] * least;
      const newB = table[o + 2] * a0 + table[p + 2] * a1 + table[q + 2] * a2 + table[s + 2] * least;
      rgba[i] = r + (newR - r) * strength;
      rgba[i + 1] = g + (newG - g) * strength;
      rgba[i + 2] = b + (newB - b) * strength;
    }
  }

  /* ══ .cube files ══ */

  const fail = message => { throw new Error(message); };

  /**
   * Reads the text of a .cube file: a table (3D), a curve per channel (1D), or both, where the curve comes first.
   * The error's message is for the user, without the name of the file.
   */
  function parseCube(text) {
    const sizes = { LUT_1D_SIZE: 0, LUT_3D_SIZE: 0 };
    const range = { DOMAIN_MIN: [0, 0, 0], DOMAIN_MAX: [1, 1, 1], LUT_1D_INPUT_RANGE: null, LUT_3D_INPUT_RANGE: null };
    const values = [];
    let lineNumber = 0;
    const numbers = (words, count) => {
      const list = words.map(Number);
      if (list.length !== count || !list.every(Number.isFinite)) fail(`Line ${lineNumber} of this LUT is damaged.`);
      return list;
    };

    for (const raw of text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/)) {
      lineNumber++;
      const line = raw.trim();
      if (!line || line[0] === '#') continue;
      if (!/^[A-Za-z]/.test(line)) {
        if (!sizes.LUT_1D_SIZE && !sizes.LUT_3D_SIZE) fail('This is not a .cube LUT.');
        const [r, g, b] = numbers(line.split(/\s+/), 3);
        values.push(r, g, b);
        if (values.length > (MAX_SIZE ** 3 + MAX_CURVE) * 3) fail('This LUT has too many lines.');
        continue;
      }
      const [word, ...rest] = line.split(/\s+/);
      if (word in sizes) {
        [sizes[word]] = numbers(rest, 1);
        const largest = word === 'LUT_3D_SIZE' ? MAX_SIZE : MAX_CURVE;
        if (!Number.isInteger(sizes[word]) || sizes[word] < 2) fail(`Line ${lineNumber} of this LUT is damaged.`);
        if (sizes[word] > largest) fail(`This LUT has ${sizes[word]} steps, and the editor can use up to ${largest}.`);
      } else if (word in range) {
        range[word] = numbers(rest, word.startsWith('DOMAIN') ? 3 : 2);
      }                                                               // TITLE, and words of other programs
    }

    const { LUT_1D_SIZE: curveSize, LUT_3D_SIZE: size } = sizes;
    if (!curveSize && !size) fail('This is not a .cube LUT.');
    const wanted = curveSize + size ** 3, found = values.length / 3;
    if (found !== wanted) fail(`This LUT is ${found < wanted ? 'incomplete' : 'damaged'}: it has ${found} colors instead of ${wanted}.`);

    /** Where a value lies between the lowest and the highest one of a table, 0..1. */
    const within = (kind, c) => {
      const [low, high] = range[kind] || [range.DOMAIN_MIN[c], range.DOMAIN_MAX[c]];
      if (!(high > low)) fail('This LUT is damaged: its input range is empty.');
      return v => clamp((v - low) / (high - low), 0, 1);
    };
    const curve = c => {
      const place = within('LUT_1D_INPUT_RANGE', c), last = curveSize - 1;
      return v => {
        const p = place(v) * last, k = Math.min(Math.floor(p), last - 1);
        return values[k * 3 + c] * (k + 1 - p) + values[(k + 1) * 3 + c] * (p - k);
      };
    };
    if (!size) {
      const plain = fromFormula((r, g, b) => [r, g, b], 2);
      return { ...plain, axes: [0, 1, 2].map(c => { const at = curve(c); return axis(v => clamp(at(v), 0, 1)); }) };
    }
    return {
      size,
      table: Float32Array.from({ length: size ** 3 * 3 }, (_, i) => clamp(values[curveSize * 3 + i], -10, 10) * 255),
      axes: [0, 1, 2].map(c => {
        const before = curveSize ? curve(c) : v => v, place = within('LUT_3D_INPUT_RANGE', c);
        return axis(v => place(before(v)) * (size - 1));
      }),
    };
  }

  const api = Object.freeze({ fromFormula, apply, parseCube, SIZE, MAX_SIZE, MAX_FILE_BYTES });
  root.OTLut = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
