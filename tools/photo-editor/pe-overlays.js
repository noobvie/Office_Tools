/* Texts and shapes on a photo. Global peOverlays.

   They stay data until a file is made, so that they can be undone; the editor and "Download all" draw
   them with the same functions. Positions and sizes are in pixels of the full-size photo. */
const peOverlays = (() => {
  'use strict';

  /** x, y of a text: the left end of its base line, or the middle of it when centred.
      { type: 'text', text, font, size, color, bold, italic, opacity, x, y, centred } or
      { type: 'shape', shape: 'rect'|'circle'|'line'|'arrow', x1, y1, x2, y2, fill, fillOpacity, stroke, strokeW } */
  function draw(ctx, o) {
    ctx.save();
    (o.type === 'text' ? drawText : drawShape)(ctx, o);
    ctx.restore();
  }

  const LENGTHS = ['x', 'y', 'size', 'x1', 'y1', 'x2', 'y2', 'strokeW'];

  /** The same texts and shapes for a photo that is `factor` times as wide. */
  const scaled = (overlays, factor) => overlays.map(o => ({
    ...o, ...Object.fromEntries(LENGTHS.filter(key => key in o).map(key => [key, o[key] * factor])),
  }));

  function drawText(ctx, o) {
    ctx.globalAlpha = o.opacity;
    ctx.font = `${o.bold ? 'bold ' : ''}${o.italic ? 'italic ' : ''}${o.size}px ${o.font}`;
    ctx.fillStyle = o.color;
    ctx.textAlign = o.centred ? 'center' : 'left';
    ctx.fillText(o.text, o.x, o.y);
  }

  function drawShape(ctx, o) {
    ctx.fillStyle = o.fill;
    ctx.strokeStyle = o.stroke;
    ctx.lineWidth = o.strokeW;
    ctx.beginPath();
    if (o.shape === 'line' || o.shape === 'arrow') {
      ctx.moveTo(o.x1, o.y1);
      ctx.lineTo(o.x2, o.y2);
      ctx.stroke();
      if (o.shape === 'arrow') drawArrowHead(ctx, o);
      return;
    }
    const x = Math.min(o.x1, o.x2), y = Math.min(o.y1, o.y2);
    const w = Math.abs(o.x2 - o.x1), h = Math.abs(o.y2 - o.y1);
    if (o.shape === 'rect') ctx.rect(x, y, w, h);
    else ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    ctx.globalAlpha = o.fillOpacity;
    ctx.fill();
    ctx.globalAlpha = 1;
    if (o.strokeW > 0) ctx.stroke();
  }

  function drawArrowHead(ctx, { x1, y1, x2, y2, strokeW }) {
    const angle = Math.atan2(y2 - y1, x2 - x1), size = Math.max(12, 5 * strokeW);
    ctx.fillStyle = ctx.strokeStyle;
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    for (const side of [-Math.PI / 6, Math.PI / 6]) {
      ctx.lineTo(x2 - size * Math.cos(angle + side), y2 - size * Math.sin(angle + side));
    }
    ctx.fill();
  }

  return {
    scaled,
    draw,
    /** All of them. size = that of the photo they were placed on, if the canvas has another one. */
    drawAll(ctx, overlays, size = ctx.canvas) {
      ctx.save();
      ctx.scale(ctx.canvas.width / size.width, ctx.canvas.height / size.height);
      overlays.forEach(o => draw(ctx, o));
      ctx.restore();
    },
  };
})();
