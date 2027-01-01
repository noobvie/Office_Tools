/* What is marked on the photo, to be erased or kept: strokes of the brush, and things that were tapped. Global peMarks.

   Marks are no edit of the photo, and no step to undo there. They are in pixels of the photo, so they are gone
   when its pixels change in any other way. */
const peMarks = (() => {
  'use strict';

  const LONGEST = 1600;

  const canvas = document.getElementById('markCanvas'), ctx = canvas.getContext('2d', { willReadFrequently: true });
  const listeners = [];
  let marks = [];                          // a stroke: { points, radius }, a thing: { area, choices, at }, see photo-tap.js
  let markedOn = '', isShown = false;

  /** Changes with the photo and with its pixels. */
  const keyOf = photo => [photo.id, photo.edits, photo.size.width, photo.size.height].join('/');
  const scale = () => canvas.width / peRender.size.width;

  function drawStroke({ points, radius }, from = 0) {
    const k = scale(), line = points.slice(Math.max(0, from - 1));
    ctx.lineWidth = Math.max(1, 2 * radius * k);
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.strokeStyle = getComputedStyle(canvas).color;
    ctx.beginPath();
    line.forEach(({ x, y }, i) => (i ? ctx.lineTo(x * k, y * k) : ctx.moveTo(x * k, y * k)));
    ctx.lineTo(line.at(-1).x * k + 0.01, line.at(-1).y * k);                   // of no length at all, nothing would be drawn
    ctx.stroke();
  }

  function drawThing({ area, choices, at }) {
    const k = scale(), { side, alpha } = choices[at];
    const picture = peBackdrop.openMask({ width: side, height: side, alpha });
    picture.globalCompositeOperation = 'source-in';
    picture.fillStyle = getComputedStyle(canvas).color;
    picture.fillRect(0, 0, side, side);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(picture.canvas, area.x * k, area.y * k, area.width * k, area.height * k);
    OTPhotoRender.release(picture.canvas);
  }

  function show() {
    canvas.hidden = !isShown || !marks.length;
    listeners.forEach(tell => tell());
  }

  function set(next) {
    marks = next;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const mark of marks) (mark.points ? drawStroke : drawThing)(mark);
    show();
  }

  function add(photo, mark) {
    if (!marks.length) {
      Object.assign(canvas, OTPhotoRender.fit(photo.size.width, photo.size.height, { longest: LONGEST }));
      markedOn = keyOf(photo);
    }
    set([...marks, mark]);
  }

  const last = () => marks.at(-1);
  const isOn = ({ area, choices, at }, { x, y }) => {
    const { side, alpha } = choices[at], px = Math.floor((x - area.x) / area.width * side), py = Math.floor((y - area.y) / area.height * side);
    return px >= 0 && py >= 0 && px < side && py < side && alpha[py * side + px] > 127;
  };

  peState.onChange(photo => { if (marks.length && photo.size && keyOf(photo) !== markedOn) set([]); });

  return {
    /** All of them on one canvas, opaque where something is marked. */
    canvas, ctx, keyOf,
    get any() { return marks.length > 0; },
    onChange(tell) { listeners.push(tell); },
    setShown(on) { isShown = on; show(); },
    clear() { set([]); },
    takeBack() { set(marks.slice(0, -1)); },

    /** A stroke that goes on: call extend() when it has more points. */
    addStroke(photo, stroke) {
      add(photo, stroke);
      stroke.drawn = stroke.points.length;
    },
    extend(stroke) {
      if (!marks.includes(stroke)) return;           // taken back with the keyboard
      drawStroke(stroke, stroke.drawn);
      stroke.drawn = stroke.points.length;
    },

    /** found: what OTTap.find() gave for this area */
    addThing(photo, area, { choices, best }) { add(photo, { area, choices, at: best }); },
    /** Takes back the thing at a point of the photo. -> false when there is none */
    dropAt(point) {
      const thing = marks.findLast(m => m.area && isOn(m, point));
      if (thing) set(marks.filter(m => m !== thing));
      return !!thing;
    },
    /** Can the last mark be a smaller (-1) or a larger (1) thing at the same place? null when it is no such mark */
    canResize(by) { return last() && last().area && last().choices.length > 1 ? !!last().choices[last().at + by] : null; },
    resize(by) { set([...marks.slice(0, -1), { ...last(), at: last().at + by }]); },
  };
})();
