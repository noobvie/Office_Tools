/* The pixels of the photo being edited. Global peRender.

     base       full size, without adjustments, texts and shapes. The only pixels that are ever edited
     main       #mainCanvas: base with all of that. This is what is saved
     small      base at PREVIEW_SIDE at most; toned = small with the adjustments
     preview    #previewCanvas: toned with texts and shapes, laid exactly over main

   After a change the preview is shown at once, and main is rendered when the user pauses. Every
   change raises `version`; main is up to date when `done` has caught up with it.

   Only the photo on screen has these canvases. clear() empties them, and store() before it keeps
   edited pixels as a file. While there is no photo, `base` is null. */
const peRender = (() => {
  'use strict';

  const { fit, canvasContext, release, nextTask } = OTPhotoRender;
  const { draw, drawAll } = peOverlays;

  const PREVIEW_SIDE = 1600;
  const PAUSE_MS = 250;
  // Work between two yields: the page reacts to the next click or key after one band at the latest.
  const BAND_PIXELS = 5e5;

  const stage = document.getElementById('peStage');
  const main = document.getElementById('mainCanvas');
  const preview = document.getElementById('previewCanvas');
  const mainCtx = main.getContext('2d', { willReadFrequently: true });
  const previewCtx = preview.getContext('2d');

  let base = null, small = null, toned = null;       // 2d contexts
  let tonedFor = '';                                 // the settings that `toned` was rendered with
  let version = 0, done = 0;
  let timer = 0, running = null;                     // running: { version, promise } of the last full render
  let draft = null;                                  // a text or shape while it is drawn, moved or turned
  let draftCut = null, isExact = false;              // photo.cut while its mask is painted; isExact: main shows it as well
  const behind = {};                                 // what pe-backdrop.js made for this photo
  let comparing = false, resting = false;
  let kept = null;                                   // the parts of base that a brush changed, see pe-tiles.js

  /** A band has to be much taller than the rows it needs from its neighbours, or most of the work is
      done twice. That matters for a wide blur. */
  const rowsPerBand = (width, wanted) => Math.max(16, Math.round(BAND_PIXELS / width)) + 4 * OTEnhance.bandPadding(wanted);

  /* ── settings ── */

  /** The photo without settings, texts and shapes at 512 px at most, on a canvas of its own. */
  function makeMini() {
    makeSmall();
    const { width, height } = fit(small.canvas.width, small.canvas.height, { longest: 512 });
    const ctx = canvasContext(width, height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(small.canvas, 0, 0, width, height);
    return ctx;
  }

  function measure() {
    const { photo } = peState;
    if (photo.stats) return photo.stats;
    const ctx = makeMini(), { width, height } = ctx.canvas;
    photo.stats = OTEnhance.analyse(ctx.getImageData(0, 0, width, height).data);
    release(ctx.canvas);
    return photo.stats;
  }

  /** The photo's pixels without settings, texts and shapes, `longest` at most -> ImageData */
  function sample(longest) {
    const mini = makeMini(), { width, height } = fit(mini.canvas.width, mini.canvas.height, { longest });
    const ctx = canvasContext(width, height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(mini.canvas, 0, 0, width, height);
    const image = ctx.getImageData(0, 0, width, height);
    release(mini.canvas, ctx.canvas);
    return image;
  }

  /** The same as a small JPEG, for the list. */
  async function copy() {
    const ctx = makeMini();
    try {
      return await OTPhotoBatch.encode(ctx.canvas, 'image/jpeg', 0.8);
    } finally {
      release(ctx.canvas);
    }
  }

  /** Changes with everything that the background of the photo is made from, other than photo.cut. */
  const lookKey = photo => photo.id + peState.fingerprint({ ...photo, overlays: [], cut: null });

  function settings() {
    if (peState.photo.auto.on) measure();
    return peState.settingsOf(peState.photo);
  }

  /* ── preview ── */

  function makeSmall() {
    if (small) return;
    const { width, height } = fit(main.width, main.height, { longest: PREVIEW_SIDE });
    small = canvasContext(width, height);
    toned = canvasContext(width, height);
    tonedFor = '';
    small.imageSmoothingQuality = 'high';
    small.drawImage(base.canvas, 0, 0, width, height);
  }

  /** Other pixels in base: its copies are out of date. They are not emptied, a preview may be using them. */
  function dropCopies() {
    small = toned = null;
  }

  function markEdited() {
    const { photo } = peState;
    dropCopies();
    Object.assign(photo, { edits: peState.nextEdit(), edited: null, stats: null });
  }

  /** Brings `toned` up to date. -> false when base changed meanwhile, so that it has to be done again */
  async function tone() {
    const source = small, target = toned, { width, height } = small.canvas;
    const wanted = OTEnhance.atScale(settings(), width / main.width), key = OTEnhance.keyOf(wanted);
    if (key === tonedFor) return true;
    tonedFor = '';
    await OTEnhance.renderBands(source.canvas, target, width, height, wanted, { bandRows: rowsPerBand(width, wanted), onYield: nextTask });
    if (target !== toned) return false;
    tonedFor = key;
    return true;
  }

  function compose() {
    const { width, height } = small.canvas;
    if (preview.width !== width || preview.height !== height) Object.assign(preview, { width, height });
    previewCtx.clearRect(0, 0, width, height);
    previewCtx.drawImage((comparing ? small : toned).canvas, 0, 0);
    const { photo } = peState, { overlays } = photo, cut = draftCut || photo.cut;
    if (cut && !comparing) peBackdrop.dress(previewCtx, cut, { parts: behind, key: lookKey(photo), isPreview: true });
    const known = draft && overlays.some(o => o.id === draft.id);
    drawAll(previewCtx, known ? overlays.map(o => (o.id === draft.id ? draft : o)) : draft ? [...overlays, draft] : overlays, main);
  }

  const needsPreview = () => !!base && (comparing || resting || !!draft || (!!draftCut && !isExact) || done !== version);
  let painting = false, paintAgain = false;

  function choosePreview() {
    stage.classList.toggle('pe-live', needsPreview());
    if (base) stage.classList.remove('pe-loading');
  }

  /** Shows the preview while it is needed, and main otherwise. Changes that arrive during a preview
      are drawn together in the next one, so that the photo keeps moving under a dragged slider. */
  async function paint() {
    paintAgain = true;
    if (painting) return;
    painting = true;
    try {
      while (paintAgain && needsPreview()) {
        paintAgain = false;
        makeSmall();
        if (comparing || await tone()) {
          compose();
          choosePreview();
        } else {
          paintAgain = true;
        }
      }
    } finally {
      painting = false;
    }
    choosePreview();
  }

  /* ── full size ── */

  async function renderFull(mine) {
    const { width, height } = main, { photo } = peState, wanted = settings(), isCancelled = () => mine !== version;
    const complete = await OTEnhance.renderBands(base.canvas, mainCtx, width, height, wanted, {
      bandRows: rowsPerBand(width, wanted), onYield: nextTask, isCancelled,
    });
    if (!complete || isCancelled()) return;
    if (photo.cut && !await peBackdrop.dressAll(mainCtx, photo.cut, { parts: behind, key: lookKey(photo), isCancelled })) return;
    if (isCancelled()) return;
    drawAll(mainCtx, photo.overlays);
    done = mine;
    paint();
  }

  /** Renders main now. A render of older settings stops at its next band. */
  function finish() {
    clearTimeout(timer);
    if (done === version) return Promise.resolve();
    if (!running || running.version !== version) running = { version, promise: renderFull(version) };
    return running.promise;
  }

  /** finish() for callers that do not wait for it. */
  const finishSoon = () => { finish().catch(e => peState.say(e.message, 'err')); };

  /** Resolves when main shows the photo as it is now. */
  async function settled() {
    while (done !== version) await finish();
  }

  /** After a change of settings, or of texts and shapes other than a new one on top. */
  function update() {
    if (!base) return;
    version++;
    paint();
    clearTimeout(timer);
    timer = setTimeout(finishSoon, PAUSE_MS);
  }

  function showSize({ width, height }) {
    stage.parentElement.style.setProperty('--w', width);
    stage.parentElement.style.setProperty('--h', height);
  }

  /** Goes on with other pixels. The caller starts the full render. */
  function setBase(ctx) {
    kept = null;
    if (base) release(base.canvas);
    base = ctx;
    const { width, height } = ctx.canvas;
    peState.photo.size = { width, height };
    Object.assign(main, { width, height });
    showSize(main);
    stage.inert = false;
    dropCopies();
    version++;
    peState.changed();
    if (peState.photo.cut || !OTEnhance.isNeutral(settings())) paint();
  }

  /* ── opening and editing: call these through peState.exclusive() ── */

  const isBehind = photo => photo.edits > 0 && !photo.edited;
  let storing = null;                                // { edits, promise } of the last snapshot()

  /** Keeps the edited pixels of the current photo with it, as a file, unless they change meanwhile. The user can
      go on working. */
  function snapshot() {
    const { photo } = peState, { edits } = photo;
    if (!isBehind(photo)) return Promise.resolve();
    if (!storing || storing.edits !== edits) {
      const promise = OTPhotoBatch.encode(base.canvas, 'image/png')
        .then(blob => { if (edits === photo.edits) photo.edited = { blob, ...photo.size }; })
        .finally(() => { storing = null; });
      storing = { edits, promise };
    }
    return storing.promise;
  }

  /** snapshot() until the photo is data like the others. Settings, texts and shapes are that anyway, and pixels
      that were never edited come from the original. -> true when there was something to do */
  async function store() {
    const { photo } = peState, needed = isBehind(photo);
    if (needed) peState.say('Saving edits…');
    while (isBehind(photo)) await snapshot();        // again when they changed meanwhile
    return needed;
  }

  /** Lets go of the current photo and its canvases. @param {object} [next]  shown as its thumbnail
      until its pixels are there */
  function clear(next) {
    clearTimeout(timer);
    done = ++version;                                // stops a render at its next band
    release(base && base.canvas, main);
    base = draft = draftCut = kept = null;
    peBackdrop.empty(behind);
    comparing = false;
    dropCopies();
    peState.select(null);
    stage.inert = true;
    choosePreview();
    if (!next) return;
    showSize(next.size || next.prepared);
    stage.style.setProperty('--thumb', next.thumbUrl ? `url("${next.thumbUrl}")` : 'none');
    stage.classList.add('pe-loading');
  }

  /** Makes `photo` the current one, after clear(). It is on screen as soon as its preview is ready; the
      full size follows. @returns {Promise<string>} a note for the user, or '' */
  async function open(photo) {
    const { value: ctx, note } = await OTPhotoBatch.decode(peState.pixelsOf(photo));
    peState.select(photo);
    setBase(ctx);
    finishSoon();
    return note;
  }

  /** Back to the photo as it was opened. */
  async function reset() {
    const { photo } = peState;
    const original = photo.edits ? await OTPhotoBatch.decode(photo.prepared) : null;
    peState.resetEdits(photo);
    if (original) {
      setBase(original.value);
    } else {
      version++;
      peState.changed();
    }
    return finish();
  }

  /** Goes on with other pixels from the photo's file. Settings, texts and shapes stay, edits of the pixels do
      not. prepared = what OTPhotoFormats.prepare() gave -> a note for the user, or '' */
  async function reread(prepared) {
    const { photo } = peState, { value, note } = await OTPhotoBatch.decode(prepared), { auto, look, adj } = photo;
    const overlays = peOverlays.scaled(photo.overlays, value.canvas.width / main.width), cut = photo.frame ? null : photo.cut;
    peState.resetEdits(photo);
    Object.assign(photo, { prepared, overlays, cut, auto, look, adj, saved: '' });       // the fingerprint does not know the file
    setBase(value);
    await finish();
    return note;
  }

  /** Brings a photo to another state. state = peState.stateOf(photo) from then, tiles = the pixels in which the
      two differ, if they were kept; else its file is read. The photo may be off the screen; then its data is
      all there is to change. */
  async function restore(photo, state, tiles = null) {
    const visible = photo === peState.photo;
    const other = visible && (state.edits !== photo.edits || state.prepared !== photo.prepared);
    const pixels = other && !tiles ? await OTPhotoBatch.decode(state.edited || state.prepared) : null;
    Object.assign(photo, state, state.prepared !== photo.prepared && { saved: '' });
    if (pixels) {
      setBase(pixels.value);                         // tells the panels
      await finish();
      return;
    }
    if (other) {
      peTiles.swap(tiles, base);
      dropCopies();
    }
    if (visible) update();
    peState.changed();
    if (visible) finishSoon();
  }

  /** From now on edit() keeps the pixels that it is about to change -> where. Until dropTiles(). */
  function keepTiles() {
    kept = peTiles.create(main);
    return kept;
  }

  /** Makes the adjustments part of the pixels and sets their controls back, because an edit of base has
      to happen on what the user sees. Texts and shapes stay separate. -> true when there were any */
  async function applySettings() {
    const { photo } = peState;
    await settled();
    const wanted = settings(), needed = !OTEnhance.isNeutral(wanted);
    if (needed) {
      if (photo.overlays.length || photo.cut) {      // main has them on it
        version++;
        paint();
        await OTEnhance.renderBands(base.canvas, mainCtx, main.width, main.height, wanted,
          { bandRows: rowsPerBand(main.width, wanted), onYield: nextTask });
      }
      base.clearRect(0, 0, main.width, main.height);
      base.drawImage(main, 0, 0);
      markEdited();
      if (!photo.cut) drawAll(mainCtx, photo.overlays);
    }
    // Even when it changes nothing now, Auto Enhance would judge the edited photo anew.
    peState.resetSettings(photo);
    version++;
    if (needed && photo.cut) {
      paint();
      await finish();                                // the background is made anew
    } else {
      done = version;
      paint();
    }
    if (needed) peState.changed();
    return needed;
  }

  /** Edits base inside a rectangle of whole pixels and shows it. After applySettings() only, and with
      endEdit() after the last one. change(context) must stay inside the rectangle. */
  function edit(area, change) {
    if (kept) peTiles.save(kept, base, area);
    change(base);
    markEdited();
    redraw(area);
  }

  /** Edits base inside a rectangle of whole pixels, and leaves the adjustments what they are. The caller goes on
      with update(). */
  function mend(area, change) {
    const { photo } = peState, { stats } = photo;
    if (kept) peTiles.save(kept, base, area);
    change(base);
    markEdited();
    photo.stats = stats;                             // or Auto Enhance would change the colors of all of it
  }

  /** Shows a rectangle of base in main, which has no adjustments then. */
  function redraw({ x, y, width, height }) {
    mainCtx.save();
    mainCtx.beginPath();
    mainCtx.rect(x, y, width, height);
    mainCtx.clip();
    mainCtx.clearRect(x, y, width, height);
    mainCtx.drawImage(base.canvas, x, y, width, height, x, y, width, height);
    const { photo } = peState, cut = draftCut || photo.cut;
    if (cut) peBackdrop.dress(mainCtx, cut, { parts: behind, area: { x, y, width, height } });
    drawAll(mainCtx, photo.overlays);
    mainCtx.restore();
  }

  /** The browser smooths the edges of a shape a little differently when only a part of it is drawn, as edit()
      does. Drawn whole again, the photo is the same as after any other full render. */
  function endEdit() {
    const { overlays, cut } = peState.photo;
    peState.changed();
    if (cut) update();                               // what was made from the old pixels has changed as well
    if (cut || !overlays.length || done !== version) return;
    mainCtx.clearRect(0, 0, main.width, main.height);
    mainCtx.drawImage(base.canvas, 0, 0);
    drawAll(mainCtx, overlays);
  }

  /** change(rgba) for all pixels of the photo, part by part. After applySettings() only. */
  async function editPixels(change) {
    const { width } = main;
    for (const { y, rows } of OTEnhance.bandPlan(main.height, rowsPerBand(width, null), 0)) {
      edit({ x: 0, y, width, height: rows }, ctx => {
        const image = ctx.getImageData(0, y, width, rows);
        change(image.data);
        ctx.putImageData(image, 0, y);
      });
      await nextTask();
    }
    endEdit();
  }

  /** Goes on with pixels of another size or order. Adjustments stay.
      @param {number[]} matrix  where they go, as for a canvas; of whole numbers = exactly the same pixels
      @param {function} [move]  text or shape -> the same one in its new place, or null when it is gone. Without it
        they become part of the pixels, with the adjustments and the background */
  async function reframe({ width, height }, matrix, move) {
    const ctx = canvasContext(width, height), { photo } = peState, { stats, frame } = photo;
    ctx.imageSmoothingEnabled = !matrix.every(Number.isInteger);
    ctx.imageSmoothingQuality = 'high';
    ctx.setTransform(...matrix);
    ctx.drawImage(move ? base.canvas : main, 0, 0);
    ctx.resetTransform();
    ctx.imageSmoothingEnabled = true;
    const way = peGeometry.relative(matrix, main, ctx.canvas);
    photo.frame = peGeometry.compose(way, frame || peGeometry.SAME);
    if (!move) photo.hasTransparency = peState.isTransparent(photo);
    photo.cut = move && photo.cut ? { ...photo.cut, mask: peBackdrop.movedMask(photo.cut.mask, way, ctx.canvas) } : null;
    photo.overlays = move ? photo.overlays.map(move).filter(Boolean) : [];
    markEdited();
    photo.stats = stats;                             // or Auto Enhance would change the colors of a cropped photo
    setBase(ctx);
    await finish();
  }

  /* ── texts and shapes on the photo ── */

  /** Shows a text or shape that is not part of the photo yet, or another state of one that is; null ends it. */
  function showDraft(overlay) {
    draft = overlay;
    paint();
  }

  /** Gives the photo other texts and shapes. */
  function setOverlays(overlays) {
    const { photo } = peState, before = photo.overlays;
    const onTop = overlays.length === before.length + 1 && before.every((o, i) => o === overlays[i]);
    draft = null;
    photo.overlays = overlays;
    if (onTop && done === version) {
      draw(mainCtx, overlays.at(-1));                // on top of all others: nothing else to render
      paint();
    } else {
      update();
    }
    peState.changed();
  }

  /* ── the subject and what is behind it ── */

  /** Shows the photo with another cut while its mask is painted; the rectangle has everything that is new. When
      main has nothing but base and this, it can show that at full size, else it is the preview. */
  function showCut(next, { left, top, right, bottom }) {
    if (!draftCut) isExact = done === version && OTEnhance.isNeutral(settings());
    draftCut = next;
    if (!isExact) {
      paint();
      return;
    }
    const x = Math.max(0, Math.floor(left)), y = Math.max(0, Math.floor(top));
    const width = Math.min(main.width, Math.ceil(right)) - x, height = Math.min(main.height, Math.ceil(bottom)) - y;
    if (width > 0 && height > 0) redraw({ x, y, width, height });
  }

  /** Gives the photo another cut, or none. */
  function setCut(next) {
    draftCut = null;
    peState.photo.cut = next;
    update();                                        // also after showCut(), which leaves out what lies around the edge
    peState.changed();
  }

  /** Draws the photo with its adjustments alone, at the size of the preview. -> false when it changed meanwhile */
  async function drawToned(canvas) {
    makeSmall();
    if (!await tone()) return false;
    Object.assign(canvas, { width: toned.canvas.width, height: toned.canvas.height });
    canvas.getContext('2d').drawImage(toned.canvas, 0, 0);
    return true;
  }

  /* ── reading ── */

  /** The point of the photo under the pointer. */
  function pointAt({ clientX, clientY }) {
    const box = stage.getBoundingClientRect();
    return { x: (clientX - box.left) * main.width / box.width, y: (clientY - box.top) * main.height / box.height };
  }

  /** Sizes of texts, lines and brushes are chosen in percent of the photo's shorter side: 36 pixels are a
      headline on a small picture and a speck on one from a camera. */
  const toPixels = percent => Math.round(Math.min(main.width, main.height) * percent / 100);

  /** The visible colour of one pixel -> [r, g, b] */
  async function colourAt({ x, y }) {
    await settled();
    return [...mainCtx.getImageData(x, y, 1, 1).data.slice(0, 3)];
  }

  /** The finished photo as a file. type = MIME type, quality 0..1
      @returns {Promise<{blob:Blob, print:string}>} print = fingerprint of what is in the file */
  async function toFile(type, quality) {
    await settled();
    const print = peState.fingerprint(peState.photo);                // encode() copies the canvas before it first waits
    return { blob: await OTPhotoBatch.encode(main, type, quality), print };
  }

  return {
    isBehind,
    /** A brush is on the photo. */
    get hasStroke() { return !!kept; },
    get size() { return { width: main.width, height: main.height }; },
    open, store, snapshot, clear, reset, reread, restore, keepTiles, dropTiles() { kept = null; }, applySettings, edit, mend, endEdit, editPixels, reframe, showCut, setCut, drawToned,
    update, finishSoon, measure, sample, copy, showDraft, setOverlays, colourAt, pointAt, toPixels, toFile,
    /** The photo without adjustments at full size. Only to look at. */
    get pixels() { return base.canvas; },
    /** The same with 1600 pixels at most. */
    smallCopy() { makeSmall(); return small.canvas; },
    /** Draws the photo without adjustments, texts and shapes over all of a canvas. */
    drawBase(ctx) { ctx.drawImage(base.canvas, 0, 0, ctx.canvas.width, ctx.canvas.height); },
    /** Shows the photo without its adjustments while `on`. */
    compare(on) { comparing = on; paint(); },
    /** Keeps main off the screen while `on`: without a GPU, each frame that redraws it slows all other work. */
    rest(on) { resting = on; paint(); },
  };
})();
