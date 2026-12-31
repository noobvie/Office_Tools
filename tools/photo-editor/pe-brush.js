/* Painting on the photo with the pointer, for every tool that has a brush. Global peBrush.

     peBrush.add({ isOn, size, start, move, end });
       isOn()         does it paint now? One of them at a time
       size()         thickness in percent, see peRender.toPixels()
       start(stroke)  { photo, radius, points }: radius and points in pixels of the photo. New points are added at
                      the end, and the tool takes out what it has painted
       move(stroke)   there are more points
       end(stroke)    the last one was there. Another photo may be on screen by now, chosen with the keyboard */
const peBrush = (() => {
  'use strict';

  /** A stroke of a finger begins when it moves or leaves: a second finger may follow, to zoom. */
  const TOUCH_PX = 6;

  const stage = document.getElementById('peStage');
  const brushes = [];
  let current = null;                      // { brush, stroke, waits, x, y }

  const active = () => brushes.find(b => b.isOn());

  function pointOf(e) {
    const { x, y } = peRender.pointAt(e);
    return { x: Math.round(x), y: Math.round(y) };
  }

  stage.addEventListener('pointerdown', e => {
    const brush = active(), { photo } = peState;
    if (!brush || !photo || e.button !== 0 || !e.isPrimary) return;
    stage.setPointerCapture(e.pointerId);             // the movement may leave the photo
    const stroke = { photo, radius: Math.max(1, peRender.toPixels(brush.size()) / 2), points: [pointOf(e)] };
    current = { brush, stroke, waits: e.pointerType === 'touch', x: e.clientX, y: e.clientY };
    if (!current.waits) brush.start(stroke);
  });

  stage.addEventListener('pointermove', e => {
    if (!current || current.stroke.photo !== peState.photo || !e.isPrimary) return;
    const { brush, stroke } = current;
    stroke.points.push(pointOf(e));
    if (!current.waits) {
      brush.move(stroke);
    } else if (Math.hypot(e.clientX - current.x, e.clientY - current.y) >= TOUCH_PX) {
      current.waits = false;
      brush.start(stroke);
    }
  });

  function finish({ type }) {
    if (!current) return;
    const { brush, stroke, waits } = current;
    current = null;
    if (waits) {
      if (type === 'pointercancel' || stroke.photo !== peState.photo) return;
      brush.start(stroke);
    }
    brush.end(stroke);
  }
  stage.addEventListener('pointerup', e => { if (e.isPrimary) finish(e); });
  // The browser took the movement over, or a second finger came.
  stage.addEventListener('pointercancel', finish);

  return {
    add(brush) { brushes.push(brush); },
    isOn: () => !!active(),
  };
})();
