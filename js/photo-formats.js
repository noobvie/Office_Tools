/* ---------- Photo formats: any supported file in, a blob the browser can draw out ------
   Global OTPhotoFormats (page only: the decoders need <img>, <canvas> and <script>);
   module.exports in node, where only the table and the limits work.

     input.accept = OTPhotoFormats.accept;
     const prepared = await OTPhotoFormats.prepare(file);   // rejects with a message for the user

   Needs photo-cr3.js, photo-tasks.js, and otIsHeic / otHeicToPng from common.js.

   To add a format, add one row to FORMATS:
     id, label      label is what the supported-formats badges show
     accept         extensions for the file picker (image/* covers the common ones)
     match(file)    the first row that matches wins
     maxBytes       checked before anything is read
     toBlob(file, options)
                    -> a Blob, or { blob, warning, finished, partial, method }. Check the pixel count with
                    checkPixels() before decoding where the header allows it.
     methods        optional: the ways to read the photo, as [{ id, label, hint }]. The page offers the labels
                    and shows the hint (see methodHint), and the chosen id reaches toBlob as options.method.
                    The first one is the default. toBlob says which one it used.
   A decoder is loaded the first time a file needs it, so pages pay nothing for formats
   nobody opens. No image data leaves the browser. */
(function (root) {
  'use strict';

  const MB = 1024 * 1024;

  /* maxPixels: beyond it, one photo needs about 500 MB while it is processed (decoded photo and
     output canvas, 4 bytes per pixel each).
     reducedPixels: the size a photo is scaled down to where full size does not fit. iPhones
     refuse a canvas above about 16.7 megapixels. */
  const LIMITS = Object.freeze({
    fileBytes: 100 * MB, tiffBytes: 200 * MB, maxPixels: 60e6, reducedPixels: 16e6,
  });

  /** The limits as a page shows them, after "Up to". */
  const limitsText = `${LIMITS.fileBytes / MB} MB (TIFF: ${LIMITS.tiffBytes / MB} MB) and ${LIMITS.maxPixels / 1e6} megapixels`;

  const CANNOT_OPEN = 'This file could not be opened as a photo. It may be damaged, or its format is not supported. ' +
    'If another program can open it, save it there as a JPG or PNG.';

  function checkPixels(width, height) {
    if (!(width > 0 && height > 0)) throw new Error(CANNOT_OPEN);
    if (width * height > LIMITS.maxPixels) {
      throw new Error(`This photo has ${Math.round(width * height / 1e6)} megapixels. The limit is ${LIMITS.maxPixels / 1e6}.`);
    }
  }

  /** True where full-size photos are likely to run out of memory. Only Chromium reports deviceMemory. */
  const isSmallDevice = () => typeof navigator !== 'undefined' && navigator.deviceMemory <= 4;

  /* ---- browser helpers ---- */

  const scripts = new Map();

  /**
   * Loads a script once. A failed load is forgotten, so the next call tries again.
   * @param {string} [integrity]  required for a CDN file; leave out for the site's own
   */
  function loadScript(src, integrity) {
    if (!scripts.has(src)) {
      scripts.set(src, new Promise((resolve, reject) => {
        const s = document.createElement('script');
        if (integrity) Object.assign(s, { integrity, crossOrigin: 'anonymous' });
        s.onload = resolve;
        s.onerror = () => {
          scripts.delete(src);
          s.remove();
          reject(new Error('A part of this tool could not be loaded. Check your connection and try again.'));
        };
        s.src = src;
        document.head.appendChild(s);
      }));
    }
    return scripts.get(src);
  }

  /** Calls fn with an <img> showing `blob`. The browser reads only the header for that:
      pixels are decoded when the image is drawn. */
  async function withImage(blob, fn) {
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error(CANNOT_OPEN));
        img.src = url;
      });
      return await fn(img);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /** A PNG of what draw(context) paints. */
  async function drawnPng(width, height, draw) {
    const canvas = Object.assign(document.createElement('canvas'), { width, height });
    try {
      const ctx = canvas.getContext('2d');
      if (ctx) draw(ctx);
      const png = ctx && await new Promise(done => canvas.toBlob(done, 'image/png'));
      if (!png) throw new Error('This photo is too large for this browser.');
      return png;
    } finally {
      canvas.width = canvas.height = 0;
    }
  }

  /* ---- Canon CR3 ---- */

  const burstWarning = count => (count > 1 ? `This is a burst file with ${count} photos. Only the first one is used.` : '');

  /** What the camera stored as a finished picture, or null. */
  function cameraPicture(file, info) {
    if (info.jpeg) {
      return { blob: root.OTCr3.jpegBlob(file, info), warning: burstWarning(info.jpeg.count), finished: true };
    }
    if (!info.preview) return null;
    let { width, height } = info.preview;
    if (info.orientation > 4) [width, height] = [height, width];     // 5 to 8 are turned by 90 degrees
    return {
      blob: root.OTCr3.jpegBlob(file, info, info.preview),
      warning: `Only a small preview (${width} x ${height}) was found in this file.`,
      finished: true, partial: true,
    };
  }

  /** Makes the picture from the sensor data, at half the width and height where the device is too small. */
  async function developRaw(file, { exposure = 0, signal }) {
    // The decoder's memory is only given back when its worker ends.
    const run = half => root.OTPhotoTasks.run('develop', { file, exposure, half }, { signal, once: true });
    let half = isSmallDevice(), out;
    try {
      out = await run(half);
    } catch (e) {
      if (half || e.code !== root.OTPhotoRender.CANVAS_TOO_LARGE) throw e;
      half = true;
      out = await run(half);
    }
    return { blob: out.blob, warning: half ? 'Developed at half its width and height: the full size needs more memory than this device offers.' : '' };
  }

  async function cr3ToBlob(file, { method, exposure, signal } = {}) {
    const info = await root.OTCr3.parse(file), picture = cameraPicture(file, info);
    const asked = method === 'develop';
    // Without a full-size picture inside, the sensor data is the only good source.
    if (!asked && info.jpeg) return { ...picture, method: 'quick' };
    try {
      const { blob, warning } = await developRaw(file, { exposure: asked ? exposure : 0, signal });
      return {
        blob, method: 'develop',
        warning: [
          !asked && `Developed from RAW, because ${info.hevc ? 'photos shot in HDR mode have' : 'this file has'} no ordinary picture inside.`,
          warning, info.jpeg && burstWarning(info.jpeg.count),
        ].filter(Boolean).join(' '),
      };
    } catch (e) {
      if (signal && signal.aborted) throw e;
      if (picture) {
        const failed = 'This photo could not be developed from RAW, so the picture from the camera is used.';
        return { ...picture, method: 'quick', warning: [asked && failed, picture.warning].filter(Boolean).join(' ') };
      }
      throw new Error(info.hevc
        ? 'This photo was shot in HDR mode and could not be developed here. Export it as a JPG in Canon\'s software.'
        : 'This CR3 file is damaged or incomplete. Copy it from the camera or its card again.');
    }
  }

  /* ---- HEIC ---- */

  /** Throws when the photo is too large. The full size is the largest `ispe` box in the metadata at
      the start of the file (the others describe tiles and thumbnails). */
  async function checkHeicPixels(file) {
    const view = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
    let best = null;
    for (let p = 0; p + 16 <= view.byteLength; p++) {
      if (view.getUint32(p) !== 0x69737065) continue;                // 'ispe', 4 bytes of flags, width, height
      const width = view.getUint32(p + 8), height = view.getUint32(p + 12);
      if (!best || width * height > best.width * best.height) best = { width, height };
    }
    if (best) checkPixels(best.width, best.height);
  }

  async function heicToBlob(file) {
    await checkHeicPixels(file);
    await root.otLoadHeic();                       // by itself, because its error message is worth showing
    try {
      return await root.otHeicToPng(file);
    } catch {
      // The decoder's own errors say nothing to a user, and some are not even Errors.
      throw new Error('This HEIC photo could not be decoded. It may be damaged, or this browser is too old.');
    }
  }

  /* ---- TIFF ---- */

  const TIFF_COMPRESSIONS = [1, 2, 3, 4, 5, 6, 7, 8, 32773, 32946];  // the ones UTIF decodes; for others it returns black
  const TIFF_MAX_COLOUR_MODEL = 6;                                   // grey, RGB, palette, CMYK, YCbCr

  /** Canvas transform (a, b, c, d) that shows a picture with this Orientation upright.
      The origin follows from it: see turned(). */
  const TURNS = {
    2: [-1, 0, 0, 1], 3: [-1, 0, 0, -1], 4: [1, 0, 0, -1],
    5: [0, 1, 1, 0], 6: [0, 1, -1, 0], 7: [0, -1, -1, 0], 8: [0, -1, 1, 0],
  };

  async function loadTiffDecoder() {
    // UTIF looks for pako while it loads.
    await loadScript('https://cdn.jsdelivr.net/npm/pako@2.1.0/dist/pako.min.js',
      'sha384-rNlaE5fs9dGIjmxWDALQh/RBAaGRYT5ChrzHo6tRfgrZ36iRFAiquP5g41Jsv+0j');
    await loadScript('https://cdn.jsdelivr.net/npm/utif2@4.1.0/UTIF.js',
      'sha384-3OkDLvanKP4HEK1kZmzFAw1sP4497oBXn/T0TdPKCWFbsKvPh5VZ1vQciyrv/EXb');
    return root.UTIF;
  }

  async function tiffToBlob(file) {
    const UTIF = await loadTiffDecoder();
    const buffer = await file.arrayBuffer();
    let page, width, height, pages, pixels;
    const tag = (id, fallback) => (page['t' + id] ? page['t' + id][0] : fallback);
    try {
      const all = UTIF.decode(buffer);                               // headers only
      page = all[0];
      pages = all.filter(p => p.t256 && !(p.t254 && p.t254[0] & 1)).length;   // bit 0 marks a thumbnail
      width = tag(256, 0);
      height = tag(257, 0);
    } catch {
      throw new Error('This TIFF file is damaged or incomplete.');
    }
    checkPixels(width, height);

    if (!TIFF_COMPRESSIONS.includes(tag(259, 1)) || tag(262, 2) > TIFF_MAX_COLOUR_MODEL ||
        (tag(284, 1) === 2 && tag(277, 1) > 1)) {                    // colours in separate planes
      throw new Error('This kind of TIFF is not supported. Save it as an ordinary RGB TIFF, a PNG or a JPG first.');
    }
    // UTIF fills missing data with black, so a cut-off file must be noticed here.
    const starts = page.t273 || page.t324 || [], lengths = page.t279 || page.t325 || [];
    if (starts.some((start, i) => start + (lengths[i] || 0) > buffer.byteLength)) {
      throw new Error('This TIFF file is damaged or incomplete.');
    }
    try {
      UTIF.decodeImage(buffer, page);
      pixels = new Uint8ClampedArray(UTIF.toRGBA8(page).buffer);     // 16 bits per colour become 8
      page.data = null;
    } catch {
      throw new Error('This TIFF file could not be decoded. It may be damaged, or an unusual kind of TIFF.');
    }
    const image = new ImageData(pixels, width, height);
    let blob = await drawnPng(width, height, ctx => ctx.putImageData(image, 0, 0));
    const turn = TURNS[tag(274, 1)];
    if (turn) blob = await turned(blob, turn);
    return { blob, warning: pages > 1 ? `This TIFF has ${pages} pages. Only the first one is used.` : '' };
  }

  function turned(png, [a, b, c, d]) {
    return withImage(png, img => {
      const w = img.naturalWidth, h = img.naturalHeight;
      const outW = a ? w : h, outH = a ? h : w;
      return drawnPng(outW, outH, ctx => {
        // A negative axis runs from the far edge back to zero.
        ctx.setTransform(a, b, c, d, a + c < 0 ? outW : 0, b + d < 0 ? outH : 0);
        ctx.drawImage(img, 0, 0);
      });
    });
  }

  /* ---- SVG ---- */

  /** createImageBitmap() cannot decode SVG, an <img> can. */
  const svgToBlob = file => withImage(file, img => {
    const width = img.naturalWidth || 1024, height = img.naturalHeight || 1024;    // 0 when the file names no size
    checkPixels(width, height);
    return drawnPng(width, height, ctx => ctx.drawImage(img, 0, 0, width, height));
  });

  /* ---- the table ---- */

  const named = (extensions, types) => file =>
    types.includes(file.type) || extensions.some(ext => (file.name || '').toLowerCase().endsWith(ext));

  function row(id, label, extensions, types, more = {}) {
    return Object.freeze({
      id, label, accept: extensions, match: named(extensions, types),
      maxBytes: LIMITS.fileBytes, toBlob: file => file, ...more,
    });
  }

  const FORMATS = Object.freeze([
    row('cr3', 'Canon CR3', ['.cr3'], [], {
      match: file => root.OTCr3.isCr3(file),
      toBlob: cr3ToBlob,
      methods: [
        { id: 'quick', label: 'Camera picture (fast)', hint: 'uses the picture your camera saved inside the file' },
        { id: 'develop', label: 'Develop from RAW (slower)', hint: 'developed from the sensor data, so colors differ a little from the camera\'s picture' },
      ],
    }),
    row('heic', 'HEIC/HEIF (iPhone)', ['.heic', '.heif'], [], { match: file => root.otIsHeic(file), toBlob: heicToBlob }),
    row('tiff', 'TIFF', ['.tif', '.tiff'], ['image/tiff'], { maxBytes: LIMITS.tiffBytes, toBlob: tiffToBlob }),
    row('svg', 'SVG', ['.svg'], ['image/svg+xml'], { toBlob: svgToBlob }),
    row('jpg', 'JPG', ['.jpg', '.jpeg'], ['image/jpeg']),
    row('png', 'PNG', ['.png'], ['image/png']),
    row('webp', 'WebP', ['.webp'], ['image/webp']),
    row('gif', 'GIF (first frame)', ['.gif'], ['image/gif']),
    row('bmp', 'BMP', ['.bmp'], ['image/bmp']),
  ]);
  /* Not in FORMATS, so that no page offers it. A browser would only say that it cannot open the file,
     or worse, show the tiny preview inside. */
  const OTHER_RAW = row('raw', 'RAW', ['.cr2', '.nef', '.arw', '.dng', '.raf', '.orf', '.rw2'], [], {
    maxBytes: Infinity,                                                // its size is not what is wrong with it
    toBlob: file => {
      const kind = file.name.split('.').pop().toUpperCase();
      throw new Error(`This photo is in ${kind} format. Canon CR3 is the only RAW format that can be opened here. ` +
        'Export the photo as a JPG or TIFF in your camera maker\'s software.');
    },
  });
  // Anything else goes to the browser as it is: it may know the format, and says so if not.
  const OTHER = row('other', '', [], []);

  const accept = ['image/*', ...FORMATS.flatMap(f => f.accept)].join(',');

  const formatOf = file => [...FORMATS, OTHER_RAW].find(f => f.match(file)) || OTHER;

  /** How this file is read, for the user, or ''. @param {object} [prepared]  of the file, once there is one */
  function methodHint(file, prepared) {
    const { label, methods } = formatOf(file);
    if (!methods || (prepared && prepared.partial)) return '';
    return `${label}: ${(methods.find(m => prepared && m.id === prepared.method) || methods[0]).hint}.`;
  }

  /** Throws when the file is empty or larger than its format allows. */
  function checkFile(file) {
    const { maxBytes } = formatOf(file);
    if (!file.size) throw new Error('This file is empty.');
    if (file.size > maxBytes) {
      throw new Error(`This file is ${Math.ceil(file.size / MB)} MB. The limit is ${maxBytes / MB} MB.`);
    }
  }

  /**
   * @param {File} file
   * @param {{method?:string, exposure?:number, signal?:AbortSignal}} [options]  passed on to the format's toBlob.
   *   method: one of the format's methods; exposure in EV, for a RAW photo that is developed
   * @returns {Promise<{blob:Blob, width:number, height:number, warning:string, source:string, method:string, finished:boolean, partial:boolean}>}
   *   width and height are as shown, after rotation. source is the format's id, method the way it was read, or ''. finished: the blob
   *   is a complete file by itself, so it may be saved unchanged when no edit is asked for. partial: it
   *   is not the whole photo, only a preview of it.
   */
  async function prepare(file, options = {}) {
    checkFile(file);
    const format = formatOf(file);
    const out = await format.toBlob(file, options);
    const { blob, warning = '', method = '', finished = false, partial = false } = out instanceof Blob ? { blob: out } : out;
    // Asks the blob itself: a header elsewhere in the file may state a smaller size than the image has.
    const { width, height } = await withImage(blob, img => ({ width: img.naturalWidth, height: img.naturalHeight }));
    checkPixels(width, height);
    return { blob, width, height, warning, source: format.id, method, finished, partial };
  }

  const api = Object.freeze({
    FORMATS, LIMITS, limitsText, accept, formatOf, methodHint, checkFile, checkPixels, isSmallDevice, loadScript, prepare,
  });
  root.OTPhotoFormats = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
