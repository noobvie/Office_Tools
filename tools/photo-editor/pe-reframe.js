/* Cropping, straightening, turning, mirroring and resizing the photo. Global peReframe.

   They work on the photo's own pixels, and texts and shapes go along as data. Adjustments stay adjustable,
   except for resize(), after which a blur of so many pixels would be another one. Call these inside
   peUndo.around(). The numbers come from pe-geometry.js. */
const peReframe = (() => {
  'use strict';

  const G = peGeometry;

  const middleOf = ({ width, height }) => ({ x: width / 2, y: height / 2 });

  /** Moves a text or shape along; one that is not on the photo any more is gone. */
  const along = (map, size) => o => {
    const moved = peOverlays.mapped(o, map);
    return G.touches(peOverlays.frameOf(moved), size) ? moved : null;
  };

  /** Keeps what is in the frame, after the photo was turned by `angle` degrees and enlarged just so much that
      it still fills its place: see peGeometry.coverFactor(). The pixels are not enlarged. */
  async function crop(frame, angle) {
    const { size } = peRender, factor = G.coverFactor(size, angle), from = middleOf(size);
    const left = Math.round(frame.x - frame.w / 2), top = Math.round(frame.y - frame.h / 2);
    const cut = {
      width: Math.max(1, Math.floor(Math.round(frame.w) / factor)), height: Math.max(1, Math.floor(Math.round(frame.h) / factor)),
    };
    const to = { x: (from.x - left) / factor, y: (from.y - top) / factor };
    await peRender.reframe(cut, (ctx, { base }) => {
      ctx.imageSmoothingEnabled = angle !== 0;
      ctx.imageSmoothingQuality = 'high';
      ctx.translate(to.x, to.y);
      ctx.rotate(angle * Math.PI / 180);
      ctx.drawImage(base, -from.x, -from.y);
    }, along({ from, to, angle }, cut));
  }

  /** The photo by a quarter to the right (1) or to the left (-1). */
  async function turn(by) {
    const { size } = peRender, { width, height } = size, turned = { width: height, height: width };
    await peRender.reframe(turned, (ctx, { base }) => {
      ctx.imageSmoothingEnabled = false;
      if (by > 0) ctx.setTransform(0, 1, -1, 0, height, 0);
      else ctx.setTransform(0, -1, 1, 0, 0, width);
      ctx.drawImage(base, 0, 0);
    }, along({ from: middleOf(size), to: middleOf(turned), angle: 90 * by }, turned));
  }

  /** Left and right ('x') or top and bottom ('y') change places. Texts move but stay readable. */
  async function mirror(axis) {
    const { size } = peRender, { width, height } = size, middle = middleOf(size);
    await peRender.reframe(size, (ctx, { base }) => {
      ctx.imageSmoothingEnabled = false;
      if (axis === 'x') ctx.setTransform(-1, 0, 0, 1, width, 0);
      else ctx.setTransform(1, 0, 0, -1, 0, height);
      ctx.drawImage(base, 0, 0);
    }, along({ from: middle, to: middle, mirror: axis }, size));
  }

  /**
   * The photo at exactly this size. When that has another shape, the borders are cut off, or with `stretch` the
   * photo is stretched; texts and shapes cannot be, so they become part of the pixels then.
   * @returns {Promise<{applied:boolean, cut:boolean}>} applied: adjustments became part of the pixels
   */
  async function resize(width, height, stretch) {
    OTPhotoFormats.checkPixels(width, height);
    const { size } = peRender, same = Math.abs(width * size.height - height * size.width) <= Math.max(size.width, size.height);
    const applied = await peRender.applySettings(), wanted = { width, height };
    if (stretch && !same) {
      await peRender.reframe(wanted, (ctx, { main }) => {
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(main, 0, 0, width, height);
      }, () => null);
      return { applied, cut: false };
    }
    const part = G.largest(size, width / height), scale = width / part.w;
    await peRender.reframe(wanted, (ctx, { base }) => {
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(base, part.x - part.w / 2, part.y - part.h / 2, part.w, part.h, 0, 0, width, height);
    }, along({ from: part, to: middleOf(wanted), scale }, wanted));
    return { applied, cut: !same };
  }

  return { crop, turn, mirror, resize };
})();
