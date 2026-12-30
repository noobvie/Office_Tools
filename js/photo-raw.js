/* ---------- RAW photos: from sensor data to pixels -------------------------------------
   Used by photo-worker.js, in the worker and on the page. Global OTRaw, module.exports in node (only
   the functions that take plain arrays).

   The decoder is FlashRaw (https://github.com/ybouane/flashraw, MIT), in js/vendor/. It is on this site and
   not on a CDN, because it loads several files by itself, which an integrity attribute does not cover. Only
   its build for one thread and without a graphics card is there; that one needs no special headers.
   To change the version, use a new folder: browsers keep the files for days. Then run all sample photos again. */
(function (root) {
  'use strict';

  const DECODER = './vendor/flashraw-0.7.2/browser.js';

  /* ---- white that would turn pink ----
     The decoder takes the largest number the file can hold for the sensor's limit. At ISO values between the
     full steps (125, 160, 640 ...) Canon cameras stop lower. Where the light was too bright, green is then
     too low, which shows as pink as soon as the photo is made darker. */

  const MIN_SHARE = 1e-4;                   // of all green pixels: fewer do not show
  const MIN_PEAK = 50;                      // times as many pixels as at the values just below

  /**
   * Finds where the green of the sensor is at its limit, when that is lower than the decoder believes.
   * @param {{data:Uint16Array, width:number, height:number, whiteLevel:number[], cfa:{pattern:string}}} raw
   * @returns {?{cells:Uint8Array, columns:number}} one cell for 2 x 2 sensor pixels, 1 = at the limit or
   *   next to it; null when nothing needs correction
   */
  function clippedCells({ data, width, height, whiteLevel, cfa }) {
    const counts = new Uint32Array(65536);
    const greens = [0, 1, 2, 3].filter(i => cfa.pattern[i] === 'G').map(i => (i >> 1) * width + (i & 1));
    const columns = width >> 1, rows = height >> 1;
    let max = 0;
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        for (const offset of greens) {
          const value = data[2 * (row * width + column) + offset];
          counts[value]++;
          if (value > max) max = value;
        }
      }
    }
    let limit = max;
    for (let v = max; v > max * 0.9; v--) if (counts[v] > counts[limit]) limit = v;
    let below = 0;
    for (let v = Math.max(0, limit - 60); v < limit - 10; v++) below += counts[v];
    const total = rows * columns * greens.length;
    if (limit > whiteLevel[0] * 0.97 || counts[limit] < total * MIN_SHARE || counts[limit] < MIN_PEAK * (below / 50 + 1)) return null;

    const cells = new Uint8Array(columns * rows);
    for (let row = 1; row + 1 < rows; row++) {
      for (let column = 1; column + 1 < columns; column++) {
        if (!greens.some(offset => data[2 * (row * width + column) + offset] >= limit * 0.99)) continue;
        // The decoder mixes neighbouring pixels.
        for (let near = (row - 1) * columns + column; near <= (row + 1) * columns + column; near += columns) cells.fill(1, near - 1, near + 2);
      }
    }
    return { cells, columns };
  }

  /**
   * Gives the pixels in those cells the green that they lack. Changes picture.rgba in place.
   * @param {{rgba:Uint8ClampedArray, width:number, height:number}} picture  upright
   * @param {{cells:Uint8Array, columns:number}} clipped
   * @param {{crop:{x:number,y:number,width:number,height:number}, orientation:number}} place  the part of the
   *   sensor that the picture shows, and its EXIF orientation
   */
  function fillGreen({ rgba, width, height }, { cells, columns }, { crop, orientation }) {
    const turned = orientation > 4;         // 5 to 8 swap the sides
    const scale = crop.width / (turned ? height : width);
    const mirrored = [2, 3, 7, 8].includes(orientation), upsideDown = [3, 4, 6, 7].includes(orientation);
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i += 4) {
        const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
        if (r <= g || b <= g) continue;
        const across = (turned ? y : x) * scale, down = (turned ? x : y) * scale;
        const column = (crop.x + (mirrored ? crop.width - 1 - across : across)) >> 1;
        const row = (crop.y + (upsideDown ? crop.height - 1 - down : down)) >> 1;
        if (cells[row * columns + column]) rgba[i + 1] = Math.min(r, b);
      }
    }
  }

  /* ---- developing ---- */

  /**
   * @param {Blob} file
   * @param {{exposure?:number, half?:boolean}} options  exposure in EV, from the sensor's full range of
   *   brightness; half: half the width and height, which needs a quarter of the memory
   * @returns {Promise<{rgba:Uint8ClampedArray, width:number, height:number}>} upright, in sRGB
   */
  async function develop(file, { exposure = 0, half = false }) {
    const { FlashRaw, init } = await import(DECODER);
    await init({ threads: false });
    const raw = await FlashRaw.open(file);
    try {
      // Without darkening, clipped white is at the top of all three colours anyway.
      const sensor = exposure < 0 ? await raw.decode({ output: 'raw-u16' }) : null;
      const clipped = sensor && clippedCells(sensor);
      const { data: rgba, width, height } = await raw.decode({
        output: 'rgba8', exposure, demosaic: half ? 'half-size' : 'auto', corruptionPolicy: 'strict',
      });
      const picture = { rgba, width, height };
      if (clipped) fillGreen(picture, clipped, sensor);
      return picture;
    } finally {
      raw.close();
    }
  }

  const api = Object.freeze({ develop, clippedCells, fillGreen });
  root.OTRaw = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
