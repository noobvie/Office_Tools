/* Zooming the photo and moving it around in its frame. Global peView.

   The stage (#peStage) gets larger than its place (#peFit), and the frame (#canvasWrap) cuts it off. It really
   has that size on the page, so everything that measures the stage stays right: pointers, brushes, handles.
   `zoom` 1 shows the whole photo; `centre` is the part of the photo in the middle of the frame, 0 to 1 each way.
   The numbers come from pe-geometry.js.

   Fingers and the mouse belong to the tools first. Moving the photo is what is left: with two fingers, the space
   bar or the middle button always, and with one finger or the left button where no tool wants the movement. */
const peView = (() => {
  'use strict';

  const G = peGeometry;
  const $ = id => document.getElementById(id);
  const wrap = $('canvasWrap'), fitBox = $('peFit'), stage = $('peStage');

  const STEP = 1.5;                        // of the buttons and keys
  const PIXEL_MAX = 8;                     // a pixel of the photo gets that large on screen
  const MOVE_PX = 4;                       // below that, a press is a click

  let zoom = 1, centre = { x: 0.5, y: 0.5 };
  let shownFor = '';
  const listeners = [];

  /* ── sizes ── */

  /** frame: what the user looks through; fit: the whole photo in it. On screen, in pixels. */
  function sizes() {
    const { width, height } = fitBox.getBoundingClientRect();
    return { frame: { width: wrap.clientWidth, height: wrap.clientHeight }, fit: { width, height } };
  }

  /** Pixels on screen per pixel of the photo while all of it is shown. */
  const fitScale = () => fitBox.clientWidth / (peRender.size.width || 1);
  const most = () => Math.max(4, PIXEL_MAX / (fitScale() || 1));

  /** Lays the stage where zoom and centre want it. */
  function show() {
    const { frame, fit } = sizes();
    if (!fit.width) return;
    centre = G.keptCentre(centre, zoom, frame, fit);
    const { x, y } = G.stageOffset(centre, zoom, fit);
    stage.style.setProperty('--zoom', zoom);
    stage.style.transform = zoom > 1 ? `translate(${Math.round(x)}px, ${Math.round(y)}px)` : '';
    wrap.classList.toggle('pe-zoomed', zoom > 1);
    const percent = Math.round(fitScale() * zoom * 100), whole = zoom === 1;
    $('zoomBtn').textContent = percent + '%';
    $('zoomBtn').title = whole ? 'Look closer' : 'Show the whole photo (0)';
    $('zoomBtn').setAttribute('aria-label', `Zoom ${percent}%. ${whole ? 'Look closer' : 'Show the whole photo'}`);
    $('zoomOutBtn').disabled = whole;
    $('zoomInBtn').disabled = zoom >= most();
    listeners.forEach(tell => tell());
  }

  /** The point of an event in the frame. */
  function pointIn({ clientX, clientY }) {
    const box = wrap.getBoundingClientRect();
    return { x: clientX - box.left - wrap.clientLeft, y: clientY - box.top - wrap.clientTop };
  }

  /** The part of the photo, 0 to 1, at a point of the frame. */
  function spotAt(point) {
    const { frame, fit } = sizes();
    return G.spotAt(point, centre, zoom, frame, fit);
  }

  /** Shows the photo at `next`, with `spot` of it at `point` of the frame. */
  function place(next, spot, point) {
    const { frame, fit } = sizes();
    zoom = Math.min(most(), Math.max(1, next));
    centre = G.centreFor(spot, point, zoom, frame, fit);
    show();
  }

  const middle = () => ({ x: wrap.clientWidth / 2, y: wrap.clientHeight / 2 });
  const zoomTo = (next, point = middle()) => place(next, spotAt(point), point);

  function whole() {
    zoom = 1;
    show();
  }

  /* ── buttons, wheel and keys ── */

  $('zoomInBtn').addEventListener('click', () => { zoomTo(zoom * STEP); OTPhotoUi.passFocus($('zoomInBtn'), $('zoomOutBtn')); });
  $('zoomOutBtn').addEventListener('click', () => { zoomTo(zoom / STEP); if ($('zoomOutBtn').disabled) OTPhotoUi.passFocus($('zoomOutBtn'), $('zoomBtn')); });
  $('zoomBtn').addEventListener('click', () => {
    if (zoom > 1) whole();
    else zoomTo(Math.max(2, 1 / fitScale()));
  });

  // With Ctrl it zooms, which is also what two fingers on a touchpad send. Alone it moves a photo that is larger
  // than its frame, and at the end of that the page.
  wrap.addEventListener('wheel', e => {
    if (!peState.photo) return;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? wrap.clientHeight : 1;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      zoomTo(zoom * Math.exp(-Math.max(-20, Math.min(20, e.deltaY * unit)) / 100), pointIn(e));
      return;
    }
    if (zoom === 1) return;
    const before = centre, [dx, dy] = e.shiftKey && !e.deltaX ? [e.deltaY, 0] : [e.deltaX, e.deltaY];
    moveBy(-dx * unit, -dy * unit);
    if (before.x !== centre.x || before.y !== centre.y) e.preventDefault();
  }, { passive: false });

  /** Moves the photo by so many pixels on screen. */
  function moveBy(x, y) {
    const from = middle();
    place(zoom, spotAt(from), { x: from.x + x, y: from.y + y });
  }

  const ARROWS = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };

  document.querySelector('.pe-view').addEventListener('keydown', e => {
    if (!peState.photo || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const { target, key } = e, frames = target.matches('.pe-box, .pe-crop-box');       // they have these keys themselves
    if (key === '0') whole();
    else if ((key === '+' || key === '=') && !frames) zoomTo(zoom * STEP);
    else if (key === '-' && !frames) zoomTo(zoom / STEP);
    else if (ARROWS[key] && target === wrap && zoom > 1) moveBy(ARROWS[key][0] * 60, ARROWS[key][1] * 60);
    else return;
    e.preventDefault();
  });

  /* ── the space bar ── */

  let space = false;

  /** A key that someone presses on the keyboard's own way through the page is not for the photo. */
  const isFree = el => !OTPhotoUi.isTyping(el) && (el === wrap || !el.matches('button, a, select, input, summary, [role=button]') || !el.matches(':focus-visible'));

  function setSpace(on) {
    space = on;
    wrap.classList.toggle('pe-hand', on);
  }
  document.addEventListener('keydown', e => {
    if (e.key !== ' ' || (!space && (zoom === 1 || !wrap.matches(':hover') || !isFree(e.target)))) return;
    e.preventDefault();
    setSpace(true);
  });
  document.addEventListener('keyup', e => {
    if (e.key !== ' ' || !space) return;
    e.preventDefault();                                              // or it presses a button
    setSpace(false);
  });
  addEventListener('blur', () => setSpace(false));

  /* ── moving with the pointer ── */

  let pan = null;                          // { id, spot, x, y, moved }
  const fingers = new Map();               // on the photo: pointer id -> point in the frame
  let pinch = null;                        // { zoom, spot, distance }; without spot it is over, and fingers are left

  function startPan(e, moved) {
    pan = { id: e.pointerId, spot: spotAt(pointIn(e)), x: e.clientX, y: e.clientY, moved };
    stage.setPointerCapture(e.pointerId);
    wrap.classList.toggle('pe-moving', moved);
  }

  /** The first two fingers: how far apart they are, and what is between them. */
  function pair() {
    const [a, b] = fingers.values();
    return { point: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
  }

  function startPinch() {
    // The first finger may have begun to draw or to move something. The tools drop that when it is cancelled.
    for (const pointerId of fingers.keys()) stage.dispatchEvent(new PointerEvent('pointercancel', { pointerId, isPrimary: true, bubbles: true }));
    endPan();
    const { point, distance } = pair();
    pinch = { zoom, spot: spotAt(point), distance };
  }

  function endPan() {
    pan = null;
    wrap.classList.remove('pe-moving');
  }

  // Before the tools get it.
  wrap.addEventListener('pointerdown', e => {
    if (!peState.photo) return;
    if (e.pointerType === 'touch') {
      if (e.isPrimary) fingers.clear();                              // some release was never told
      fingers.set(e.pointerId, pointIn(e));
      if (fingers.size === 2) startPinch();
      if (fingers.size > 1) e.stopPropagation();
      return;
    }
    if (e.button !== 1 && !(space && e.button === 0)) return;
    e.stopPropagation();
    if (zoom > 1) startPan(e, true);
  }, true);

  // After the tools: one that wants the movement has captured the pointer.
  wrap.addEventListener('pointerdown', e => {
    if (zoom > 1 && !pan && e.button === 0 && e.isPrimary && !stage.hasPointerCapture(e.pointerId) && !e.defaultPrevented) startPan(e, false);
  });

  wrap.addEventListener('pointermove', e => {
    if (!fingers.has(e.pointerId)) return;
    fingers.set(e.pointerId, pointIn(e));
    if (!pinch) return;
    e.stopPropagation();
    if (!pinch.spot || fingers.size < 2) return;
    const { point, distance } = pair();
    place(pinch.zoom * distance / pinch.distance, pinch.spot, point);
  }, true);

  wrap.addEventListener('pointermove', e => {
    if (!pan || e.pointerId !== pan.id) return;
    pan.moved = pan.moved || Math.hypot(e.clientX - pan.x, e.clientY - pan.y) >= MOVE_PX;
    if (!pan.moved) return;
    wrap.classList.add('pe-moving');
    place(zoom, pan.spot, pointIn(e));
  });

  let moved = false;                       // the click that comes now ends a movement

  function release(e) {
    if (!e.isTrusted) return;                                        // from startPinch()
    if (fingers.delete(e.pointerId) && pinch) {
      e.stopPropagation();
      pinch.spot = null;                                             // the finger that is left does nothing
      if (!fingers.size) pinch = null;
    }
    if (!pan || e.pointerId !== pan.id) return;
    ({ moved } = pan);
    setTimeout(() => { moved = false; });
    endPan();
  }
  for (const type of ['pointerup', 'pointercancel']) wrap.addEventListener(type, release, true);
  wrap.addEventListener('click', e => { if (moved) e.stopPropagation(); }, true);

  // Or the browser scrolls or zooms the page with these.
  wrap.addEventListener('mousedown', e => { if (e.button === 1) e.preventDefault(); });
  for (const type of ['touchstart', 'touchmove']) {
    wrap.addEventListener(type, e => { if (e.touches.length > 1 && e.cancelable) e.preventDefault(); }, { passive: false });
  }

  /* ── the page ── */

  peBatch.onChange(() => {
    const photo = peState.photo || peBatch.wanted, { width, height } = peRender.size;
    const key = photo && [photo.id, width, height].join();
    if (key === shownFor) return;
    shownFor = key;
    whole();                                                         // another photo, or it was cropped
  });
  new ResizeObserver(show).observe(wrap);
  new ResizeObserver(show).observe(fitBox);

  return {
    whole,
    get isWhole() { return zoom === 1; },
    /** Calls tell() when the photo has another place or size on screen. */
    onChange(tell) { listeners.push(tell); },
    /** The part of the photo that is seen, in its pixels. */
    seen() {
      const { frame } = sizes(), { width, height } = peRender.size, inside = v => Math.max(0, Math.min(1, v));
      const from = spotAt({ x: 0, y: 0 }), to = spotAt({ x: frame.width, y: frame.height }), x = inside(from.x) * width, y = inside(from.y) * height;
      return { x, y, width: inside(to.x) * width - x, height: inside(to.y) * height - y };
    },
    /** The point of the photo in the middle of what is seen. */
    middle: () => ({ x: centre.x * peRender.size.width, y: centre.y * peRender.size.height }),
    /** Moves the photo so that a point of it can be seen. */
    reveal({ x, y }) {
      const { width, height } = peRender.size, { frame, fit } = sizes(), spot = { x: x / width, y: y / height };
      const at = { x: frame.width / 2 + (spot.x - centre.x) * fit.width * zoom, y: frame.height / 2 + (spot.y - centre.y) * fit.height * zoom };
      if (at.x < 0 || at.y < 0 || at.x > frame.width || at.y > frame.height) place(zoom, spot, middle());
    },
  };
})();
