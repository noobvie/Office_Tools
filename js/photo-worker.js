/* ---------- Photo pixels: decode, scale, render, encode --------------------------------
   One file for two places, so both do exactly the same:
   - as a worker, it loads the scripts it needs itself and answers messages (see the end);
   - as an ordinary script after photo-enhance.js and photo-raw.js, it is the fallback for browsers without
     Worker or OffscreenCanvas. Global OTPhotoRender, module.exports in node (fit() only).

   Pages do not call the tasks here directly: OTPhotoTasks decides where they run. The canvas
   helpers (canvasContext, encode, release) are for pages that keep canvases of
   their own.

   One photo at a time. Bitmaps are closed and canvases emptied as soon as they are used, also after
   an error: a 45-megapixel photo holds 180 MB in each. */
(function (root) {
  'use strict';

  const isWorker = typeof WorkerGlobalScope !== 'undefined' && root instanceof WorkerGlobalScope;
  // The page's ?v= belongs to every photo script, so that a cached old one never meets a new one.
  if (isWorker) root.importScripts(...['photo-lut.js', 'photo-enhance.js', 'photo-raw.js'].map(name => name + root.location.search));

  const CANVAS_TOO_LARGE = 'canvas-too-large';

  /**
   * The largest size of the same shape inside the limits. Never larger than the photo itself.
   * @param {{longest?:number, maxPixels?:number}} limits  0 or missing = no limit
   */
  function fit(width, height, { longest = 0, maxPixels = 0 } = {}) {
    const scale = Math.min(1,
      longest ? longest / Math.max(width, height) : 1,
      maxPixels ? Math.sqrt(maxPixels / (width * height)) : 1);
    const side = n => Math.max(1, Math.round(n * scale));
    return { width: side(width), height: side(height) };
  }

  function release(...pictures) {
    for (const p of pictures) {
      if (!p) continue;
      if (p.close) p.close();
      else p.width = p.height = 0;          // Safari keeps a canvas's pixels until garbage collection otherwise
    }
  }

  /** A canvas context that really holds w x h pixels. Some browsers hand out a canvas above their
      limit that silently stays blank, so the far corner is written and read back. */
  function canvasContext(width, height) {
    const canvas = root.OTEnhance.makeCanvas(width, height);
    // willReadFrequently: pixels go in and out through plain memory here, never through the GPU.
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    try {
      ctx.fillRect(width - 1, height - 1, 1, 1);
      if (ctx.getImageData(width - 1, height - 1, 1, 1).data[3] === 255) {
        ctx.clearRect(0, 0, width, height);
        return ctx;
      }
    } catch { /* no context, or no memory for it: the same answer */ }
    release(canvas);
    throw Object.assign(new Error('This photo is too large for this browser.'), { code: CANVAS_TOO_LARGE });
  }

  /** Decodes a blob to a bitmap, upright (EXIF orientation applied) and in sRGB. */
  async function decode(blob) {
    try {
      return await createImageBitmap(blob);
    } catch { /* tried again below */ }
    try {
      // Firefox (seen in 162) refuses a blob put together from several parts, as OTCr3.jpegBlob()
      // makes them, but decodes the same bytes in one piece.
      return await createImageBitmap(new Blob([await blob.arrayBuffer()], { type: blob.type }));
    } catch {
      throw new Error('This photo could not be decoded. It may be damaged.');
    }
  }

  /** Bitmap at exactly w x h. Closes the one passed in. */
  async function scaled(bitmap, width, height) {
    if (bitmap.width === width && bitmap.height === height) return bitmap;
    let result = null, ctx = null;
    try {
      result = await createImageBitmap(bitmap, { resizeWidth: width, resizeHeight: height, resizeQuality: 'high' });
      if (result.width === width && result.height === height) return result;
      // A browser that ignores the resize options.
      release(result);
      ctx = canvasContext(width, height);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, width, height);
      return await createImageBitmap(ctx.canvas);
    } finally {
      release(bitmap, ctx && ctx.canvas);
    }
  }

  async function encode(canvas, type, quality) {
    const blob = canvas.convertToBlob
      ? await canvas.convertToBlob({ type, quality })
      : await new Promise(done => canvas.toBlob(done, type, quality));
    if (!blob) throw new Error('This photo could not be saved in this format.');
    return blob;
  }

  /** Paints white behind what is there: JPEG has no transparency and would show black. */
  function whiteBackground(ctx) {
    ctx.globalCompositeOperation = 'destination-over';
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  }

  /** The canvas as { blob }, white where a JPEG would be black. */
  async function toFile(ctx, type, quality) {
    if (type === 'image/jpeg') whiteBackground(ctx);
    return { blob: await encode(ctx.canvas, type, quality) };
  }

  /** For work on the page: resolves after the page had a chance to react to clicks and keys. Browsers
      slow timers down in a tab in the background, where only a message arrives without delay. */
  const nextTask = () => new Promise(next => {
    if (!document.hidden) {
      setTimeout(next);
      return;
    }
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); next(); };
    port2.postMessage(null);
  });

  /* ---- tasks: one plain object in, one plain object out ---- */

  const tasks = {
    /** { blob, maxSide } -> { bitmap }: a small copy to show on screen. Close it after use. */
    async proxy({ blob, maxSide }) {
      const full = await decode(blob);
      const { width, height } = fit(full.width, full.height, { longest: maxSide });
      return { bitmap: await scaled(full, width, height) };
    },

    /** { blob, maxSide } -> { blob, stats, transparent }: a small JPEG, what OTEnhance.analyse() says
        about it, and whether any part of the photo lets the background through. */
    async thumbnail({ blob, maxSide }) {
      const { bitmap } = await tasks.proxy({ blob, maxSide });
      const { width, height } = bitmap;
      let ctx = null;
      try {
        ctx = canvasContext(width, height);
        ctx.drawImage(bitmap, 0, 0);
        const rgba = ctx.getImageData(0, 0, width, height).data;
        const stats = root.OTEnhance.analyse(rgba);
        const transparent = rgba.some((value, i) => i % 4 === 3 && value < 255);
        return { ...await toFile(ctx, 'image/jpeg', 0.8), stats, transparent };
      } finally {
        release(bitmap, ctx && ctx.canvas);
      }
    },

    /** { file, exposure, half } -> { blob, width, height }: a RAW photo as a JPEG of the highest quality. As
        a PNG it would be three times as large, and there are many of them. See OTRaw.develop(). */
    async develop({ file, ...options }) {
      const { rgba, width, height } = await root.OTRaw.develop(file, options);
      let ctx = null;
      try {
        ctx = canvasContext(width, height);
        ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
        return { ...await toFile(ctx, 'image/jpeg', 1), width, height };
      } finally {
        release(ctx && ctx.canvas);
      }
    },

    /** { bitmap, type, quality } -> { blob }: a picture that the page already has, as a file. */
    async encode({ bitmap, type, quality }) {
      let ctx = null;
      try {
        ctx = canvasContext(bitmap.width, bitmap.height);
        ctx.drawImage(bitmap, 0, 0);
        return await toFile(ctx, type, quality);
      } finally {
        release(bitmap, ctx && ctx.canvas);
      }
    },

    /** { blob, width, height, edits, type, quality } -> { blob }: the finished file. edits = settings
        for OTEnhance.renderBands(), quality 0..1. The blob's type differs from `type` when the
        browser cannot write that format. options.paint(context) draws on top of the rendered photo. */
    async render({ blob, width, height, edits, type, quality }, options = {}) {
      let bitmap = null, ctx = null;
      try {
        ctx = canvasContext(width, height);      // first: cheap to find out before decoding
        bitmap = await scaled(await decode(blob), width, height);
        const done = await root.OTEnhance.renderBands(bitmap, ctx, width, height, edits, options);
        if (!done) throw new DOMException('Cancelled', 'AbortError');
        release(bitmap);
        bitmap = null;
        if (options.paint) await options.paint(ctx);
        return await toFile(ctx, type, quality);
      } finally {
        release(bitmap, ctx && ctx.canvas);
      }
    },
  };

  /* ---- worker side ----
     In: { task, input }. Out: { ready } once, then { output } or { error, code } per message. */
  if (isWorker) {
    root.onmessage = async ({ data: { task, input } }) => {
      try {
        const output = await tasks[task](input);
        root.postMessage({ output }, output.bitmap ? [output.bitmap] : []);
      } catch (e) {
        root.postMessage({ error: e.message || String(e), code: e.code });
      }
    };
    let ready = false;
    try {
      canvasContext(1, 1);
      ready = true;
    } catch { /* the page does the work itself */ }
    root.postMessage({ ready });
  }

  const api = Object.freeze({ fit, tasks, CANVAS_TOO_LARGE, canvasContext, encode, whiteBackground, release, nextTask });
  root.OTPhotoRender = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
