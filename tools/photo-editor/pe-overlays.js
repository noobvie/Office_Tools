/* Texts and shapes on a photo. Global peOverlays, module.exports in node. Needs pe-geometry.js.

   They stay data until a file is made, so that they can be undone; the editor and "Download all" draw
   them with the same functions. Positions and sizes are in pixels of the full-size photo. */
const peOverlays = (() => {
  'use strict';

  /* One of them is
       { id, type: 'text', text, font, size, color, bold, italic, opacity, x, y, centred, angle } or
       { id, type: 'shape', shape: 'rect'|'circle'|'line'|'arrow', x1, y1, x2, y2, fill, fillOpacity, stroke, strokeW, angle }
     x, y of a text: the left end of its base line, or the middle of it when centred. angle: degrees around the middle
     of the whole; 0 for lines and arrows, which are turned by their ends. The id stays when it is changed. */

  let lastId = 0;
  const create = o => ({ angle: 0, ...o, id: ++lastId });

  const isLine = o => o.shape === 'line' || o.shape === 'arrow';

  /* ── drawing ── */

  function draw(ctx, o) {
    ctx.save();
    if (o.angle) {
      const { x, y } = frameOf(o);
      ctx.translate(x, y);
      ctx.rotate(o.angle * Math.PI / 180);
      ctx.translate(-x, -y);
    }
    (o.type === 'text' ? drawText : drawShape)(ctx, o);
    ctx.restore();
  }

  const LENGTHS = ['x', 'y', 'size', 'x1', 'y1', 'x2', 'y2', 'strokeW'];

  /** The same texts and shapes for a photo that is `factor` times as wide. */
  const scaled = (overlays, factor) => overlays.map(o => ({
    ...o, ...Object.fromEntries(LENGTHS.filter(key => key in o).map(key => [key, o[key] * factor])),
  }));

  const fontOf = o => `${o.bold ? 'bold ' : ''}${o.italic ? 'italic ' : ''}${o.size}px ${o.font}`;

  function drawText(ctx, o) {
    ctx.globalAlpha = o.opacity;
    ctx.font = fontOf(o);
    ctx.fillStyle = o.color;
    ctx.textAlign = o.centred ? 'center' : 'left';
    ctx.fillText(o.text, o.x, o.y);
  }

  function drawShape(ctx, o) {
    ctx.fillStyle = o.fill;
    ctx.strokeStyle = o.stroke;
    ctx.lineWidth = o.strokeW;
    ctx.beginPath();
    if (isLine(o)) {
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

  /* ── frames, see pe-geometry.js ── */

  let ruler = null;

  /** The box around a text or a shape. That of a line lies along it, from its start to its end. */
  function frameOf(o) {
    if (o.type === 'text') {
      ruler = ruler || document.createElement('canvas').getContext('2d');
      ruler.font = fontOf(o);
      // The height of the font and not of these letters, or the box would jump while someone types.
      const { width: w, fontBoundingBoxAscent: up = o.size * 0.9, fontBoundingBoxDescent: down = o.size * 0.25 } = ruler.measureText(o.text);
      return { x: o.centred ? o.x : o.x + w / 2, y: o.y + (down - up) / 2, w, h: up + down, angle: o.angle };
    }
    const middle = { x: (o.x1 + o.x2) / 2, y: (o.y1 + o.y2) / 2 }, dx = o.x2 - o.x1, dy = o.y2 - o.y1;
    if (isLine(o)) return { ...middle, w: Math.hypot(dx, dy), h: o.strokeW, angle: Math.atan2(dy, dx) * 180 / Math.PI };
    return { ...middle, w: Math.abs(dx), h: Math.abs(dy), angle: o.angle };
  }

  const tenth = v => Math.round(v * 10) / 10;

  /** The same text or shape in another frame. A text keeps its proportions; the height counts. */
  function inFrame(o, frame) {
    if (o.type === 'text') {
      const before = frameOf(o), size = frame.h === before.h ? o.size : Math.max(1, tenth(o.size * frame.h / before.h));
      const next = { ...o, size, angle: tenth(frame.angle) }, now = frameOf(next);
      return { ...next, x: tenth(o.x + frame.x - now.x), y: tenth(o.y + frame.y - now.y) };
    }
    const upright = isLine(o) ? frame : { ...frame, angle: 0 }, flat = isLine(o) ? 0 : 1;
    const a = peGeometry.cornerOf(upright, [-1, -flat]), b = peGeometry.cornerOf(upright, [1, flat]);
    return {
      ...o, x1: tenth(a.x), y1: tenth(a.y), x2: tenth(b.x), y2: tenth(b.y), angle: isLine(o) ? 0 : tenth(frame.angle),
    };
  }

  /** The same text or shape with other properties. The start of a turned text stays where it is, though its
      middle, around which it is turned, does not. */
  function changed(o, changes) {
    if (isLine(o) && 'angle' in changes) return inFrame(o, { ...frameOf(o), angle: changes.angle });
    const next = { ...o, ...changes };
    if (o.type !== 'text' || !o.angle || 'angle' in changes) return next;
    const start = t => { const f = frameOf(t); return peGeometry.toPhoto(f, { x: t.x - f.x, y: t.y - f.y }); };
    const before = start(o), now = start(next);
    return { ...next, x: tenth(next.x + before.x - now.x), y: tenth(next.y + before.y - now.y) };
  }

  /** The same text or shape after the whole photo was turned, mirrored or scaled; map as for peGeometry.mapPoint(). */
  function mapped(o, map) {
    const { scale = 1 } = map, next = o.type === 'text' ? o : { ...o, strokeW: o.strokeW * scale };
    if (!isLine(o)) return inFrame(next, peGeometry.mapFrame(frameOf(o), map));
    const a = peGeometry.mapPoint({ x: o.x1, y: o.y1 }, map), b = peGeometry.mapPoint({ x: o.x2, y: o.y2 }, map);
    return { ...next, x1: tenth(a.x), y1: tenth(a.y), x2: tenth(b.x), y2: tenth(b.y) };
  }

  /** The topmost one at this point of the photo, or null. reach = how far beside it still counts */
  function at(overlays, point, reach) {
    return overlays.findLast(o => {
      const kind = o.shape === 'rect' ? (o.fillOpacity ? 'box' : 'frame') : o.shape === 'circle' ? (o.fillOpacity ? 'ellipse' : 'ring') : 'box';
      return peGeometry.contains(frameOf(o), point, reach, kind, o.type === 'shape' && !isLine(o) ? o.strokeW : 0);
    }) || null;
  }

  const NAMES = { rect: 'Rectangle', circle: 'Circle', line: 'Line', arrow: 'Arrow' };

  const api = Object.freeze({
    create, scaled, draw, isLine, frameOf, inFrame, changed, mapped, at,
    /** What a user calls it. */
    nameOf: o => (o.type === 'text' ? `“${o.text.trim()}”` : NAMES[o.shape]),
    /** All of them. size = that of the photo they were placed on, if the canvas has another one. */
    drawAll(ctx, overlays, size = ctx.canvas) {
      ctx.save();
      ctx.scale(ctx.canvas.width / size.width, ctx.canvas.height / size.height);
      overlays.forEach(o => draw(ctx, o));
      ctx.restore();
    },
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  return api;
})();
