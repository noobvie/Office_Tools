/* What is behind the subject of a photo: nothing, a color, the blurred photo or another picture, and a shadow.
   Global peBackdrop, module.exports in node.

   The photo's pixels stay whole. photo.cut says what of them is shown, as data like the texts and shapes:
     { mask, back, shadow }
       mask     { id, width, height, alpha, bytes }: how much of each pixel belongs to the subject, 0 to 255. It
                covers the whole photo and has MASK_SIDE pixels at most
       back     { kind: 'none' }, { kind: 'color', color }, { kind: 'gradient', from, to }, from top to bottom,
                { kind: 'blur', strength } in percent, or { kind: 'photo', image }, image as from picture()
       shadow   strength in percent, 0 = none
   Each of them is replaced and never changed in place. The editor and "Download all" draw with dress(). */
const peBackdrop = (() => {
  'use strict';

  const MASK_SIDE = 1600;
  const PICTURE_SIDE = 3000;

  let lastId = 0;

  const canvasOf = ({ width, height }) => OTPhotoRender.canvasContext(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)));

  /* ── masks ── */

  /** The alpha of a canvas as a mask. */
  function readMask(ctx) {
    const { width, height } = ctx.canvas;
    const { data } = ctx.getImageData(0, 0, width, height), alpha = new Uint8Array(width * height);
    for (let i = 0; i < alpha.length; i++) alpha[i] = data[i * 4 + 3];
    return { id: ++lastId, width, height, alpha, bytes: alpha.length };
  }

  /** A canvas with the mask, black where the subject is. Release it after use. */
  function openMask({ width, height, alpha }) {
    const ctx = canvasOf({ width, height }), image = ctx.createImageData(width, height);
    for (let i = 0; i < alpha.length; i++) image.data[i * 4 + 3] = alpha[i];
    ctx.putImageData(image, 0, 0);
    return ctx;
  }

  function drawnMask(size, draw) {
    const ctx = canvasOf(OTPhotoRender.fit(size.width, size.height, { longest: MASK_SIDE }));
    ctx.imageSmoothingQuality = 'high';
    draw(ctx, ctx.canvas);
    const mask = readMask(ctx);
    OTPhotoRender.release(ctx.canvas);
    return mask;
  }

  /** A mask for a photo of this size from a picture of any size, as OTCutout.findSubject() gives it. */
  const maskFrom = (picture, size) => drawnMask(size, (ctx, { width, height }) => ctx.drawImage(picture, 0, 0, width, height));

  /** The mask after the photo was cropped, turned or resized to `size`. matrix as from peGeometry.relative() */
  function movedMask(mask, [a, b, c, d, e, f], size) {
    const source = openMask(mask);
    const moved = drawnMask(size, (ctx, { width: w, height: h }) => {
      ctx.setTransform(a * w, b * h, c * w, d * h, e * w, f * h);
      ctx.drawImage(source.canvas, 0, 0, 1, 1);
      ctx.resetTransform();
    });
    OTPhotoRender.release(source.canvas);
    return moved;
  }

  /* ── drawing ── */

  /** The part of a picture that fills a photo of another shape. */
  function cover(picture, { width, height }) {
    const scale = Math.min(picture.width / width, picture.height / height), w = width * scale, h = height * scale;
    return { x: (picture.width - w) / 2, y: (picture.height - h) / 2, w, h };
  }

  /** How far the background is blurred, in parts of the photo's shorter side. */
  const reachOf = strength => 0.004 + 0.096 * strength / 100;

  /** The photo without its subject, blurred. Small, because nobody sees that; the subject's place is filled from
      around it, so that it leaves no glow. */
  function blurred(photo, mask, strength) {
    const reach = reachOf(strength), short = Math.min(photo.width, photo.height);
    const scale = Math.min(1, Math.max(300, Math.min(1200, 12 / reach)) / short);
    const ctx = canvasOf({ width: photo.width * scale, height: photo.height * scale }), { width, height } = ctx.canvas;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(photo, 0, 0, width, height);
    ctx.globalCompositeOperation = 'destination-out';
    for (let i = 0; i < 3; i++) ctx.drawImage(mask, 0, 0, width, height);        // three times: also where it is faint
    const image = ctx.getImageData(0, 0, width, height), { data } = image;
    for (let i = 3; i < data.length; i += 4) data[i] = data[i] || 1;             // blur() leaves out what cannot be seen
    OTEnhance.blur(data, width, height, reach * short * scale);
    for (let i = 3; i < data.length; i += 4) data[i] = 255;
    ctx.putImageData(image, 0, 0);
    return ctx.canvas;
  }

  const SHADOW = { short: 240, reach: 0.05, down: 0.025, most: 0.75 };

  /** The subject in black with soft edges. */
  function shadowOf(mask) {
    const scale = SHADOW.short / Math.min(mask.width, mask.height);
    const ctx = canvasOf({ width: mask.width * scale, height: mask.height * scale }), { width, height } = ctx.canvas;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(mask, 0, 0, width, height);
    const image = ctx.getImageData(0, 0, width, height), { data } = image;
    for (let i = 0; i < data.length; i += 4) { data[i] = data[i + 3]; data[i + 3] = 255; }       // blur() leaves alpha alone
    OTEnhance.blur(data, width, height, SHADOW.reach * SHADOW.short);
    for (let i = 0; i < data.length; i += 4) { data[i + 3] = data[i]; data[i] = data[i + 1] = data[i + 2] = 0; }
    ctx.putImageData(image, 0, 0);
    return ctx.canvas;
  }

  /** parts[name], made anew when its key is another one. */
  function part(parts, name, key, make) {
    if (!parts[name] || parts[name].key !== key) {
      const before = parts[name];
      parts[name] = { key, canvas: make() };
      if (before) OTPhotoRender.release(before.canvas);
    }
    return parts[name].canvas;
  }

  function empty(parts) {
    for (const name of Object.keys(parts)) {
      OTPhotoRender.release(parts[name].canvas);
      delete parts[name];
    }
  }

  /**
   * Puts the background behind the subject of the photo that fills this canvas.
   * @param {{mask, back, shadow}} cut  mask.canvas = a mask that is being painted; shadow and blur wait then
   * @param {object} [parts]  keeps what was made for the photo on screen, for the next call; see empty()
   * @param {string} [key]  another one when the photo has other pixels. Without it they do not matter now
   */
  function dress(ctx, { mask, back, shadow }, parts = null, key = '') {
    const { canvas } = ctx, { width, height } = canvas, mine = parts || {};
    const keyFor = (name, wanted) => (mine[name] && (mask.canvas || !key) && parts ? mine[name].key : wanted);
    const shape = mask.canvas || part(mine, 'mask', mask.id, () => openMask(mask).canvas);
    const soft = shadow > 0 && part(mine, 'shadow', keyFor('shadow', mask.id), () => shadowOf(shape));
    const picture = back.kind === 'photo' ? back.image.canvas
      : back.kind === 'blur' ? part(mine, 'blur', keyFor('blur', [mask.id, back.strength, key].join()), () => blurred(canvas, shape, back.strength)) : null;
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.globalCompositeOperation = 'destination-in';
    ctx.drawImage(shape, 0, 0, width, height);
    ctx.globalCompositeOperation = 'destination-over';               // from here on, each goes under what is there
    if (soft) {
      ctx.globalAlpha = SHADOW.most * shadow / 100;
      ctx.drawImage(soft, 0, SHADOW.down * Math.min(width, height), width, height);
      ctx.globalAlpha = 1;
    }
    if (picture) {
      const { x, y, w, h } = cover(picture, canvas);
      ctx.drawImage(picture, x, y, w, h, 0, 0, width, height);
    } else if (back.kind !== 'none') {
      ctx.fillStyle = back.color || ctx.createLinearGradient(0, 0, 0, height);
      if (!back.color) [back.from, back.to].forEach((color, i) => ctx.fillStyle.addColorStop(i, color));
      ctx.fillRect(0, 0, width, height);
    }
    ctx.restore();
    if (!parts) empty(mine);
  }

  const api = Object.freeze({
    maskFrom, movedMask, openMask, cover, reachOf, dress, empty,
    readMask,
    /** Does more than the edge change with the mask? */
    followsMask: ({ back, shadow }) => back.kind === 'blur' || shadow > 0,
    /** What peState.fingerprint() needs of it. */
    printOf: cut => cut && [cut.mask.id, cut.shadow, { ...cut.back, image: cut.back.image && cut.back.image.id }],
    /** A picture for the background from the file of a photo -> { id, canvas, bytes } */
    async picture(blob) {
      const bitmap = await OTPhotoBatch.proxy(blob, PICTURE_SIDE), ctx = canvasOf(bitmap);
      ctx.drawImage(bitmap, 0, 0);
      OTPhotoRender.release(bitmap);
      return { id: ++lastId, canvas: ctx.canvas, bytes: ctx.canvas.width * ctx.canvas.height * 4 };
    },
    /** Draws everything that lies on a photo's own pixels, as it is now: paint(context), or null for nothing. */
    painterOf({ cut, overlays, size }) {
      const list = [...overlays];
      return cut || list.length ? ctx => {
        if (cut) dress(ctx, cut);
        peOverlays.drawAll(ctx, list, size);
      } : null;
    },
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  return api;
})();
