/* What is behind the subject of a photo: nothing, a color, the blurred photo or another picture, and a shadow.
   Global peBackdrop, module.exports in node.

   The photo's pixels stay whole. photo.cut says what of them is shown, as data like the texts and shapes:
     { mask, back, shadow }
       mask     { id, width, height, alpha, bytes }: how much of each pixel belongs to the subject, 0 to 255. It
                covers the whole photo and has MASK_SIDE pixels at most
       back     { kind: 'none' }, { kind: 'color', color }, { kind: 'gradient', from, to }, from top to bottom,
                { kind: 'blur', strength } in percent, or { kind: 'photo', image }, image as from picture()
       shadow   strength in percent, 0 = none
   Each of them is replaced and never changed in place. The editor and "Download all" draw with dressAll(). */
const peBackdrop = (() => {
  'use strict';

  const MASK_SIDE = 1600;
  const PICTURE_SIDE = 3000;

  let lastId = 0;

  const canvasOf = ({ width, height }) => OTPhotoRender.canvasContext(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)));

  /* ── masks ── */

  const newMask = ({ width, height, alpha }) => ({ id: ++lastId, width, height, alpha, bytes: alpha.length });

  /** The alpha of a canvas as a mask. */
  function readMask(ctx) {
    const { width, height } = ctx.canvas;
    const { data } = ctx.getImageData(0, 0, width, height), alpha = new Uint8Array(width * height);
    for (let i = 0; i < alpha.length; i++) alpha[i] = data[i * 4 + 3];
    return newMask({ width, height, alpha });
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

  /** Enlarging a soft picture smoothly takes several times as long and looks the same. */
  function drawOver(ctx, picture, from = { x: 0, y: 0, w: picture.width, h: picture.height }, down = 0) {
    const { width, height } = ctx.canvas;
    ctx.imageSmoothingQuality = from.w > width ? 'high' : 'low';
    ctx.drawImage(picture, from.x, from.y, from.w, from.h, 0, down, width, height);
  }

  /** The part of a picture that fills a photo of another shape. */
  function cover(picture, { width, height }) {
    const scale = Math.min(picture.width / width, picture.height / height), w = width * scale, h = height * scale;
    return { x: (picture.width - w) / 2, y: (picture.height - h) / 2, w, h };
  }

  /** How far the background is blurred, in parts of the photo's shorter side. */
  const reachOf = strength => 0.004 + 0.096 * strength / 100;

  /** The alpha of an image, blurred, as the alpha of other data. OTEnhance.blur() itself leaves alpha alone. */
  function softened({ data, width, height }, radius) {
    const soft = new Uint8ClampedArray(data.length);
    for (let i = 0; i < soft.length; i += 4) { soft[i] = data[i + 3]; soft[i + 3] = 255; }
    OTEnhance.blur(soft, width, height, radius);
    for (let i = 0; i < soft.length; i += 4) { soft[i + 3] = soft[i]; soft[i] = 0; }
    return soft;
  }

  /** The photo without its subject, blurred. Small, because nobody sees that; the subject's place is filled from
      around it, so that it leaves no glow.
      withTrust: its alpha says how much background there is within reach, for cleanEdge() */
  function blurred(photo, mask, reach, withTrust = false) {
    const short = Math.min(photo.width, photo.height);
    const scale = Math.min(1, Math.max(300, Math.min(1200, 12 / reach)) / short);
    const ctx = canvasOf({ width: photo.width * scale, height: photo.height * scale }), { width, height } = ctx.canvas;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(photo, 0, 0, width, height);
    ctx.globalCompositeOperation = 'destination-out';
    for (let i = 0; i < 3; i++) ctx.drawImage(mask, 0, 0, width, height);        // three times: also where it is faint
    const image = ctx.getImageData(0, 0, width, height), { data } = image;
    for (let i = 3; i < data.length; i += 4) data[i] = data[i] || 1;             // blur() leaves out what cannot be seen
    const near = withTrust && softened(image, reach * short * scale);
    OTEnhance.blur(data, width, height, reach * short * scale);
    for (let i = 3; i < data.length; i += 4) data[i] = near ? near[i] : 255;
    ctx.putImageData(image, 0, 0);
    return ctx.canvas;
  }

  const AROUND = 0.02;                     // how far around the edge the old background is looked at
  const TILE = 256;
  const BAND_PIXELS = 1e6;

  /** The mask of a square of the photo has an edge in it. */
  function hasEdge({ width, height, alpha }, { x, y, w, h }, photo) {
    const left = Math.max(0, Math.floor(x * width / photo.width) - 1), right = Math.min(width, Math.ceil((x + w) * width / photo.width) + 1);
    const top = Math.max(0, Math.floor(y * height / photo.height) - 1), bottom = Math.min(height, Math.ceil((y + h) * height / photo.height) + 1);
    const first = alpha[top * width + left];
    for (let row = top; row < bottom; row++) {
      for (let i = row * width + left; i < row * width + right; i++) if (alpha[i] !== first || (first > 0 && first < 255)) return true;
    }
    return false;
  }

  /** Takes the old background out of the pixels at the edge, which are a mixture of both: on another background
      they would be an outline in its color. Hair needs it most. Where no background is near, a pixel that lets some
      through is part of the subject and stays, and so do most of the faintest ones, which would become streaks.
      around = the old background there, see blurred(); area = the only part of the photo to work on */
  function cleanEdge(ctx, mask, shape, around, area) {
    const { width, height } = ctx.canvas, scratch = canvasOf({ width: TILE, height: TILE });
    const read = (picture, { x, y, w, h }) => {
      scratch.globalCompositeOperation = 'copy';
      scratch.drawImage(picture, -x, -y, width, height);
      return scratch.getImageData(0, 0, w, h).data;
    };
    for (let y = area.y; y < area.y + area.height; y += TILE) {
      for (let x = area.x; x < area.x + area.width; x += TILE) {
        const tile = { x, y, w: Math.min(TILE, area.x + area.width - x), h: Math.min(TILE, area.y + area.height - y) };
        if (!mask.canvas && !hasEdge(mask, tile, ctx.canvas)) continue;
        const alpha = read(shape, tile), old = read(around, tile), image = ctx.getImageData(x, y, tile.w, tile.h), { data } = image;
        for (let i = 0; i < data.length; i += 4) {
          const a = alpha[i + 3] / 255;
          if (a === 0 || a === 1) continue;
          const part = Math.min(1, old[i + 3] / 64) * Math.min(1, a / 0.4);
          for (let c = i; c < i + 3; c++) data[c] += part * ((data[c] - (1 - a) * old[c]) / a - data[c]);
        }
        ctx.putImageData(image, x, y);
      }
    }
    OTPhotoRender.release(scratch.canvas);
  }

  const SHADOW = { short: 240, reach: 0.05, down: 0.025, most: 0.75 };

  /** The subject in black with soft edges. */
  function shadowOf(mask) {
    const scale = SHADOW.short / Math.min(mask.width, mask.height);
    const ctx = canvasOf({ width: mask.width * scale, height: mask.height * scale }), { width, height } = ctx.canvas;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(mask, 0, 0, width, height);
    const soft = softened(ctx.getImageData(0, 0, width, height), SHADOW.reach * SHADOW.short);
    ctx.putImageData(new ImageData(soft, width, height), 0, 0);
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
   * Puts the background behind the subject of the photo that fills this canvas, or a part of it.
   * @param {{mask, back, shadow}} cut  mask.canvas = a mask that is being painted; what is made from it waits then
   * @param {object} options
   *   parts    keeps what was made for this photo, for the next call; see empty()
   *   key      another one when the photo has other pixels. Without it they do not matter now
   *   area     { x, y, width, height } when only this part is new
   *   isPreview  is drawn often, from the same photo
   */
  function dress(ctx, { mask, back, shadow }, { parts, key = '', area = null, isPreview = false }) {
    const { canvas } = ctx, { width, height } = canvas, isPart = !!mask.canvas || !key;
    const own = (name, wanted, make) => part(parts, name, isPart && parts[name] ? parts[name].key : wanted, make);
    const shape = mask.canvas || part(parts, 'mask', mask.id, () => openMask(mask).canvas);
    const soft = shadow > 0 && own('shadow', mask.id, () => shadowOf(shape));
    const picture = back.kind === 'photo' ? back.image.canvas
      : back.kind === 'blur' ? own('blur', [mask.id, back.strength, key].join(), () => blurred(canvas, shape, reachOf(back.strength))) : null;
    const around = own('around', mask.id + key, () => blurred(canvas, shape, AROUND, true));
    if (isPreview) {
      const clean = own('clean', mask.id + key, () => {
        const copy = canvasOf(canvas);
        copy.drawImage(canvas, 0, 0);
        cleanEdge(copy, mask, shape, around, { x: 0, y: 0, width, height });
        return copy.canvas;
      });
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(clean, 0, 0, width, height);
    } else {
      cleanEdge(ctx, mask, shape, around, area || { x: 0, y: 0, width, height });
    }
    ctx.save();
    if (area) {
      ctx.beginPath();
      ctx.rect(area.x, area.y, area.width, area.height);
      ctx.clip();
    }
    ctx.imageSmoothingEnabled = true;
    ctx.globalCompositeOperation = 'destination-in';
    drawOver(ctx, shape);
    ctx.globalCompositeOperation = 'destination-over';               // from here on, each goes under what is there
    if (soft) {
      ctx.globalAlpha = SHADOW.most * shadow / 100;
      drawOver(ctx, soft, undefined, SHADOW.down * Math.min(width, height));
      ctx.globalAlpha = 1;
    }
    if (picture) {
      drawOver(ctx, picture, cover(picture, canvas));
    } else if (back.kind !== 'none') {
      ctx.fillStyle = back.color || ctx.createLinearGradient(0, 0, 0, height);
      if (!back.color) [back.from, back.to].forEach((color, i) => ctx.fillStyle.addColorStop(i, color));
      ctx.fillRect(0, 0, width, height);
    }
    ctx.restore();
  }

  /** dress() for a photo of any size, in bands, so that the page can react meanwhile.
      -> false when it was cancelled, and the canvas is half done */
  async function dressAll(ctx, cut, { parts = {}, key = 'once', isCancelled = () => false } = {}) {
    const { width, height } = ctx.canvas;
    for (const { y, rows } of OTEnhance.bandPlan(height, BAND_PIXELS / width, 0)) {
      if (isCancelled()) return false;
      dress(ctx, cut, { parts, key, area: { x: 0, y, width, height: rows } });
      await OTPhotoRender.nextTask();
    }
    return true;
  }

  const api = Object.freeze({
    maskFrom, movedMask, openMask, cover, reachOf, dress, dressAll, empty,
    readMask,
    /** A mask from { width, height, alpha } that were kept. */
    newMask,
    /** What peState.fingerprint() needs of it. */
    printOf: cut => cut && [cut.mask.id, cut.shadow, { ...cut.back, image: cut.back.image && cut.back.image.id }],
    /** A picture for the background from the file of a photo -> { id, blob, canvas, bytes } */
    async picture(blob) {
      const bitmap = await OTPhotoBatch.proxy(blob, PICTURE_SIDE), ctx = canvasOf(bitmap);
      ctx.drawImage(bitmap, 0, 0);
      OTPhotoRender.release(bitmap);
      return { id: ++lastId, blob, canvas: ctx.canvas, bytes: ctx.canvas.width * ctx.canvas.height * 4 };
    },
    /** Draws everything that lies on a photo's own pixels, as it is now: async paint(context), or null for nothing. */
    painterOf({ cut, overlays, size }) {
      const list = [...overlays];
      return cut || list.length ? async ctx => {
        const parts = {};
        try {
          if (cut) await dressAll(ctx, cut, { parts });
        } finally {
          empty(parts);
        }
        if (list.length) peOverlays.drawAll(ctx, list, size);        // a photo that was never on screen has no size, and no texts
      } : null;
    },
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  return api;
})();
