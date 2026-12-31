/* The parts of a photo that a brush changed, as they were before. Global peTiles, module.exports in node.

   A brush stroke touches a small part of a photo that may have 45 megapixels, so only squares that it reached
   are kept. swap() exchanges them with the photo's pixels: called once it undoes the stroke, called again it
   does it anew. */
const peTiles = (() => {
  'use strict';

  const SIDE = 256;

  const create = ({ width, height }) => ({ width, height, tiles: new Map(), bytes: 0 });

  /** Keeps what is inside the rectangle, before it is changed. Squares that are kept already stay as they are. */
  function save(kept, ctx, { x, y, width, height }) {
    for (let row = Math.floor(y / SIDE); row * SIDE < y + height; row++) {
      for (let column = Math.floor(x / SIDE); column * SIDE < x + width; column++) {
        const key = row + '/' + column;
        if (kept.tiles.has(key)) continue;
        const left = column * SIDE, top = row * SIDE;
        const image = ctx.getImageData(left, top, Math.min(SIDE, kept.width - left), Math.min(SIDE, kept.height - top));
        kept.tiles.set(key, { left, top, image });
        kept.bytes += image.data.length;
      }
    }
  }

  function swap(kept, ctx) {
    for (const tile of kept.tiles.values()) {
      const { left, top, image } = tile;
      tile.image = ctx.getImageData(left, top, image.width, image.height);
      ctx.putImageData(image, left, top);
    }
  }

  const api = Object.freeze({
    create, save, swap,
    /** False when the photo has another size than when the squares were kept. */
    fits: (kept, { width, height }) => kept.width === width && kept.height === height,
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  return api;
})();
