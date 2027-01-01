/* ---------- Photo batch: work on many photos, one at a time -------------------------------
   Global OTPhotoBatch, module.exports in node. Needs photo-enhance.js, photo-formats.js,
   photo-worker.js and photo-tasks.js. Knows nothing about file formats (photo-formats.js) or page elements.

     const { blob, stats } = await OTPhotoBatch.thumbnail(prepared.blob);
     const out = await OTPhotoBatch.process({ prepared }, { format: 'jpg', quality: 90 });
     OTPhotoBatch.saveBlob(out.blob, OTPhotoBatch.outputName(file.name, out.blob));

   All pixel work goes through OTPhotoTasks.run(), so only one photo is worked on at a time. */
(function (root) {
  'use strict';

  const runTask = (...args) => root.OTPhotoTasks.run(...args);

  const OUTPUTS = Object.freeze({
    jpg: { label: 'JPG', type: 'image/jpeg', lossy: true },
    png: { label: 'PNG', type: 'image/png', lossy: false },
    webp: { label: 'WebP', type: 'image/webp', lossy: true },
  });

  const THUMBNAIL_SIDE = 512;               // also the size that Auto Enhance's statistics are made for
  // JSZip builds the archive in memory next to the photos.
  const ZIP_MAX_BYTES = 1024 * 1024 * 1024;

  /* ══ Photos ══ */

  /** A small JPEG of a photo, the statistics for OTEnhance.autoRecipe(), and whether the photo has
      transparent parts. -> { blob, stats, transparent } */
  const thumbnail = (blob, options) => runTask('thumbnail', { blob, maxSide: THUMBNAIL_SIDE }, options);

  const PICTURE_SIDE = 256;                 // in a list, on a screen with two pixels per point
  const PAUSE_MS = 300;

  /**
   * Pictures for a list of photos that follow each photo's settings. They are made from the thumbnails,
   * one after another once the user pauses, so ten of them cost less than a look at one full-size photo.
   * @param {object} host
   *   source(item)   the small copy to draw from: { blob, width, height }, the size being that of the full photo
   *   look(item)     { edits, paint, key }: as for process(), and a text that changes with them
   *   show(item, url)  puts the picture in the list
   *   renew(item)    optional: brings the small copy up to date first, where the photo's own pixels changed
   * @returns {{update:function, forget:function}} update(items) after any change, forget(item) for good
   */
  function livePictures({ source, look, show, renew = () => {} }) {
    const made = new Map();                 // item -> { from, key, blob, url }
    const gone = new WeakSet();             // items that were let go, perhaps while their picture was being drawn
    let timer = 0, latest = 0;

    function place(item, from, key, blob) {
      if (gone.has(item)) return;
      const before = made.get(item);
      if (before && before.blob === blob) {
        before.key = key;
        return;
      }
      release(item);
      const url = URL.createObjectURL(blob);
      made.set(item, { from: from.blob, key, blob, url });
      show(item, url);
    }

    async function draw(item) {
      await renew(item);
      const from = source(item), before = made.get(item);
      if (!from) return;
      const { edits, paint, key } = look(item);
      if (before && before.from === from.blob && before.key === key) return;
      let { blob } = from;
      if (paint || !root.OTEnhance.isNeutral(edits)) {
        const size = root.OTPhotoRender.fit(from.width, from.height, { longest: PICTURE_SIDE });
        const scale = size.width / from.width;
        ({ blob } = await runTask('render', {
          blob, ...size, type: 'image/jpeg', quality: 0.8, edits: root.OTEnhance.atScale(edits, scale),
        }, { paint }));
      }
      place(item, from, key, blob);
    }

    async function drawAll(items, mine) {
      for (const item of items) {
        if (mine !== latest) return;        // changed again: the next round has everything
        try { await draw(item); } catch { /* the picture before stays, and the photo itself reports errors */ }
      }
    }

    function release(item) {
      if (made.has(item)) URL.revokeObjectURL(made.get(item).url);
      made.delete(item);
    }

    function forget(item) {
      gone.add(item);
      release(item);
    }

    return {
      update(items) {
        const mine = ++latest;
        clearTimeout(timer);
        for (const item of items) {         // a photo that has none yet gets its plain one at once
          const from = !made.has(item) && source(item);
          if (from) place(item, from, null, from.blob);
        }
        timer = setTimeout(() => drawAll([...items], mine), PAUSE_MS);
      },
      forget,
    };
  }

  /** A copy of at most maxSide pixels to show and edit on screen. -> ImageBitmap; close() it after use. */
  const proxy = async (blob, maxSide, options) => (await runTask('proxy', { blob, maxSide }, options)).bitmap;

  /**
   * A canvas of the page as a file. A JPEG gets a white background. Encoding on the page itself would
   * take several times as long and hold up the page: for 45 megapixels 7 s against 1 s.
   * @param {string} type  MIME type; the blob has another one when the browser cannot write it
   * @param {number} [quality]  0..1
   */
  const encode = async (canvas, type, quality) =>
    (await runTask('encode', { bitmap: await createImageBitmap(canvas), type, quality })).blob;

  /**
   * Runs make({ width, height }) at the wanted size, or at the reduced one (see LIMITS) where the
   * device cannot hold a picture that large.
   * @param {function} make  rejects with code CANVAS_TOO_LARGE when the size does not fit
   * @returns {Promise<{value:*, width:number, height:number, note:string}>} value: what make() gave;
   *   note: for the user when the size was reduced, otherwise ''
   */
  async function atDeviceSize({ width, height }, make) {
    const { fit, CANVAS_TOO_LARGE } = root.OTPhotoRender;
    const { LIMITS, isSmallDevice } = root.OTPhotoFormats;
    const reduced = fit(width, height, { maxPixels: LIMITS.reducedPixels });
    const fits = reduced.width === width && reduced.height === height;
    if (fits || !isSmallDevice()) {
      try {
        return { value: await make({ width, height }), width, height, note: '' };
      } catch (e) {
        if (fits || e.code !== CANVAS_TOO_LARGE) throw e;
      }
    }
    return {
      value: await make(reduced), ...reduced,
      note: `Scaled down to ${reduced.width} x ${reduced.height}: the full size needs more memory than this device offers`,
    };
  }

  /** The pixels of { blob, width, height } on a new canvas -> { value: context, width, height, note } */
  const decode = source => atDeviceSize(source, async ({ width, height }) => {
    const { canvasContext, release } = root.OTPhotoRender;
    const ctx = canvasContext(width, height);        // first: cheap to find out before decoding
    try {
      const bitmap = await proxy(source.blob, Math.max(width, height));
      ctx.drawImage(bitmap, 0, 0, width, height);
      release(bitmap);
      return ctx;
    } catch (e) {
      release(ctx.canvas);
      throw e;
    }
  });

  /**
   * True when the photo's own file already is the wanted result, so that encoding it again would only
   * lose quality. That is the case for a camera's JPEG at quality 100 with no edit and no resize.
   */
  function isFinished(prepared, settings, size) {
    return !!prepared.finished && settings.quality >= 100 &&
      prepared.blob.type === OUTPUTS[settings.format].type &&
      size.width === prepared.width && size.height === prepared.height &&
      root.OTEnhance.isNeutral(settings);
  }

  /**
   * Makes the finished file for one photo.
   * @param {{prepared:object}} item  prepared = the result of OTPhotoFormats.prepare()
   * @param {object} settings
   *   format   'jpg' | 'png' | 'webp'
   *   quality  1..100, ignored for png
   *   longest  longest side in pixels; 0 = as it is. Never enlarges.
   *   width, height   exact size instead of longest
   *   auto, look, adj  edits, as in OTEnhance.renderBands()
   * @param {{signal?:AbortSignal, paint?:function}} [options]  paint(context) draws on top of the
   *   photo before it is encoded, for example a text; its canvas has the size of the finished file
   * @returns {Promise<{blob:Blob, width:number, height:number, note:string}>} note: what differs from
   *   the request, for the user; '' when nothing does. blob.type is the format really written.
   */
  async function process({ prepared }, settings, { signal, paint } = {}) {
    const { type, label } = OUTPUTS[settings.format];
    const wanted = settings.width && settings.height
      ? { width: settings.width, height: settings.height }
      : root.OTPhotoRender.fit(prepared.width, prepared.height, settings);
    root.OTPhotoFormats.checkPixels(wanted.width, wanted.height);
    if (!paint && isFinished(prepared, settings, wanted)) {
      return { blob: prepared.blob, ...wanted, note: 'Camera JPEG, saved unchanged' };
    }

    const { value: { blob }, width, height, note } = await atDeviceSize(wanted, size => runTask('render', {
      blob: prepared.blob, ...size, type, quality: settings.quality / 100,
      edits: { auto: settings.auto, look: settings.look, adj: settings.adj },
    }, { signal, paint }));
    const notes = [note, blob.type !== type && `This browser cannot write ${label}, so it is a PNG`];
    return { blob, width, height, note: notes.filter(Boolean).join('. ') };
  }

  /* ══ Queue ══ */

  /**
   * Runs fn(item, { signal }) for each item, one after another. An error is recorded and the next
   * item starts.
   * @param {{onProgress?:function, signal?:AbortSignal}} options
   *   onProgress({ done, total, item }) before each item, and once at the end without item
   * @returns {Promise<{results:{item, value?, error?}[], cancelled:boolean}>} no result for the item
   *   that was cancelled halfway, nor for those after it
   */
  async function runQueue(items, fn, { onProgress = () => {}, signal } = {}) {
    const queue = [...items], results = [];
    const stopped = () => !!signal && signal.aborted;
    for (const item of queue) {
      if (stopped()) break;
      onProgress({ done: results.length, total: queue.length, item });
      try {
        results.push({ item, value: await fn(item, { signal }) });
      } catch (error) {
        if (stopped()) break;
        results.push({ item, error });
      }
    }
    onProgress({ done: results.length, total: queue.length, item: null });
    return { results, cancelled: results.length < queue.length };
  }

  /* ══ Names and saving ══ */

  /** The name for a converted photo. The extension follows what the blob really is. */
  function outputName(originalName, blob, suffix = '') {
    const format = Object.keys(OUTPUTS).find(key => OUTPUTS[key].type === blob.type) || 'png';
    return String(originalName || 'photo').replace(/\.[^.]*$/, '') + suffix + '.' + format;
  }

  /**
   * A file name that is valid on every system and not yet in `used`, which it is added to.
   * "IMG_1.jpg" and "img_1.jpg" are the same file on Windows and macOS, so case does not count.
   */
  function uniqueName(used, name) {
    const clean = String(name).replace(/[/\\:*?"<>|\u0000-\u001f\u007f]/g, '_').trim();
    const [, stem, ext] = /^(.*?)(\.[^.]*)?$/.exec(clean);
    let candidate = (stem || 'photo') + (ext || '');
    for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${stem || 'photo'} (${n})${ext || ''}`;
    used.add(candidate.toLowerCase());
    return candidate;
  }

  /** False when the archive would be too large; saveFiles() then saves the files one by one. */
  const canZip = files => files.reduce((sum, f) => sum + f.blob.size, 0) <= ZIP_MAX_BYTES;

  /**
   * One archive of all files, not compressed again: photos do not get smaller.
   * @param {{name:string, blob:Blob}[]} files  names must be unique; see uniqueName()
   */
  async function zip(files) {
    await root.OTPhotoFormats.loadScript('https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js',
      'sha384-+mbV2IY1Zk/X1p/nWllGySJSUN8uMs+gUAN10Or95UBH0fpj6GfKgPmgC5EXieXG');
    const archive = new root.JSZip();
    for (const { name, blob } of files) archive.file(name, blob);
    return archive.generateAsync({ type: 'blob', compression: 'STORE' });
  }

  function saveBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // The browser reads the URL after click() returns; a large file on a slow disk takes a while.
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  }

  /**
   * Saves finished files: one as it is, several in one ZIP. One by one when a ZIP is not possible, so
   * that finished work is never lost.
   * @param {{name:string, blob:Blob}[]} files  names must be unique; see uniqueName()
   * @returns {Promise<string>} for the user: how they were saved
   */
  async function saveFiles(files, zipName) {
    let reason = '';
    if (files.length > 1) {
      if (!canZip(files)) {
        reason = ', because together they are too large for a ZIP';
      } else {
        try {
          saveBlob(await zip(files), zipName);
          return `Saved as ${zipName}.`;
        } catch (e) {
          reason = `, because the ZIP could not be built (${e.message})`;
        }
      }
    }
    for (const [i, { blob, name }] of files.entries()) {
      if (i) await new Promise(next => setTimeout(next, 400));       // browsers drop downloads that start together
      saveBlob(blob, name);
    }
    return files.length === 1 ? `Saved as ${files[0].name}.` : `Saved one by one${reason}.`;
  }

  const api = Object.freeze({
    OUTPUTS, thumbnail, livePictures, proxy, encode, decode, process, atDeviceSize, isFinished, runQueue,
    outputName, uniqueName, canZip, zip, saveBlob, saveFiles,
  });
  root.OTPhotoBatch = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
