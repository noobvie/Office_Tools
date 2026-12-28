/* The large preview of the Convert tab: before and after, and Auto Enhance for one photo.
   Global icPreview, used by ic-batch.js. Holds the pixels of the photo on show only. */
const icPreview = (() => {
  'use strict';

  const PREVIEW_SIDE = 1600;
  const $ = id => document.getElementById(id);
  const dialog = $('icPreview'), canvas = $('icPreviewCanvas'), text = $('icPreviewText');

  let host = null;                 // see connect()
  let item = null, bitmap = null;
  let comparing = false;
  let latest = 0;                  // a drawing or loading step with an older number is out of date

  async function draw() {
    const mine = ++latest;
    if (!bitmap) return;
    const { width, height } = bitmap;
    if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
    const edits = comparing ? {} : host.editsOf(item);
    await OTEnhance.renderBands(bitmap, canvas.getContext('2d'), width, height, edits, {
      onYield: () => new Promise(next => setTimeout(next)),        // several slider steps can arrive meanwhile
      isCancelled: () => mine !== latest,
    });
  }

  function describe() {
    const { on, strength } = host.autoOf(item);
    text.textContent = on && strength > 0 ? OTPhotoUi.describeRecipe(item.recipe) + '.' : 'Auto Enhance is off for this photo.';
    $('icPreviewReset').hidden = !item.auto;
    $('icPreviewCompare').disabled = OTEnhance.isNeutral(host.editsOf(item));     // both would look the same
  }

  const strength = OTPhotoUi.strengthControl(
    { toggle: $('icPreviewAuto'), range: $('icPreviewStrength'), output: $('icPreviewStrengthValue') },
    value => { host.setAuto(item, value); describe(); draw(); });

  function release() {
    latest++;
    if (bitmap) bitmap.close();
    bitmap = null;
    canvas.width = canvas.height = 0;
  }

  async function show(next) {
    release();
    item = next;
    comparing = false;
    $('icPreviewName').textContent = item.file.name;
    strength.set(host.autoOf(item));
    const several = host.items().length > 1;
    $('icPreviewPrev').hidden = $('icPreviewNext').hidden = !several;
    $('icPreviewReset').hidden = $('icPreviewCompare').disabled = true;
    text.textContent = 'Loading…';
    if (!dialog.open) dialog.showModal();

    const mine = latest;
    try {
      const loaded = await OTPhotoBatch.proxy(item.prepared.blob, PREVIEW_SIDE);
      if (mine !== latest) { loaded.close(); return; }             // closed or moved on while it loaded
      bitmap = loaded;
      describe();
      await draw();
    } catch (e) {
      if (mine === latest) text.textContent = e.message;
    }
  }

  function step(by) {
    const items = host.items();
    show(items[(items.indexOf(item) + by + items.length) % items.length]);
  }

  $('icPreviewPrev').addEventListener('click', () => step(-1));
  $('icPreviewNext').addEventListener('click', () => step(1));
  $('icPreviewClose').addEventListener('click', () => dialog.close());
  $('icPreviewReset').addEventListener('click', () => {
    host.setAuto(item, null);
    strength.set(host.autoOf(item));
    describe();
    draw();
  });
  dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });       // the backdrop
  dialog.addEventListener('close', release);
  OTPhotoUi.holdToCompare($('icPreviewCompare'), $('icPreviewOriginal'), on => { comparing = on; draw(); });

  return {
    /**
     * @param {object} h  items() -> photos that can be shown; autoOf(item) -> { on, strength };
     *   setAuto(item, value), null = same as all; editsOf(item) -> settings for OTEnhance.renderBands()
     */
    connect(h) { host = h; },
    show,
  };
})();
