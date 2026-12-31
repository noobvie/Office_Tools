/* The selected text or shape on the photo: its frame with handles, moving, sizing and turning it with the
   pointer or the keyboard, and the buttons below the photo. Global peSelect.

   A movement only changes the preview. The photo gets the result when the pointer is released, as one step
   that can be undone; Escape drops it. The numbers come from pe-geometry.js. */
const peSelect = (() => {
  'use strict';

  const G = peGeometry;
  const $ = id => document.getElementById(id);
  const stage = $('peStage'), layer = $('peSelection'), box = $('peBox');

  const isCoarse = matchMedia('(pointer: coarse)');
  const CLICK_PX = 4;                      // on screen; below that, a press is a click and no movement
  const SNAP_PX = 6;
  const DOUBLE_MS = 400;

  let selected = null;                     // { photo, id }
  let drag = null;                         // the movement that is going on
  let lastClick = { id: 0, time: 0 };
  const listeners = [];

  /** The selected text or shape as the photo has it, or null. */
  function current() {
    const { photo } = peState;
    return (selected && selected.photo === photo && photo.overlays.find(o => o.id === selected.id)) || null;
  }

  /** Pixels of the photo per pixel on screen. */
  const scale = () => peRender.size.width / (stage.clientWidth || 1);

  /* ── the frame and its handles ── */

  const SIDES = { nw: [-1, -1], n: [0, -1], ne: [1, -1], e: [1, 0], se: [1, 1], s: [0, 1], sw: [-1, 1], w: [-1, 0] };
  const handles = Object.fromEntries([...Object.keys(SIDES), 'turn'].map(name => {
    const handle = document.createElement('span');
    handle.className = 'pe-handle';
    handle.dataset.handle = name;
    layer.append(handle);
    return [name, handle];
  }));

  /** Which handles fit without covering each other or all of the thing itself. Lengths on screen. */
  function visibleSides(o, w, h) {
    const size = isCoarse.matches ? 40 : 20;
    if (peOverlays.isLine(o)) return ['w', 'e'];
    if (w < 2 * size || h < 1.2 * size) return ['se'];
    const free = o.type === 'shape' ? [...(w >= 3 * size ? ['n', 's'] : []), ...(h >= 3 * size ? ['e', 'w'] : [])] : [];
    return ['nw', 'ne', 'se', 'sw', ...free];
  }

  /** The handle for turning lies above the frame, below it, or in it, wherever there is room. */
  function turnPoint(f, size, away) {
    const inside = p => p.x > away / 2 && p.y > away / 2 && p.x < size.width - away / 2 && p.y < size.height - away / 2;
    const spots = [-f.h / 2 - away, f.h / 2 + away, -f.h / 2 + away].map(y => G.toPhoto(f, { x: 0, y }));
    return spots.find(inside) || spots[2];
  }

  const CURSORS = ['ew', 'nwse', 'ns', 'nesw'];
  function cursorFor(name, f) {
    if (name === 'turn') return 'grab';
    const [x, y] = SIDES[name], degrees = Math.atan2(y, x) * 180 / Math.PI + f.angle;
    return CURSORS[(Math.round(degrees / 45) % 4 + 4) % 4] + '-resize';
  }

  function place(el, { x, y }, size, margin = 0) {
    el.style.left = Math.min(size.width - margin, Math.max(margin, x)) / size.width * 100 + '%';
    el.style.top = Math.min(size.height - margin, Math.max(margin, y)) / size.height * 100 + '%';
  }

  function show() {
    const o = (drag && drag.next) || current(), size = peRender.size;
    layer.hidden = !o || !size.width;
    showGuides(drag && drag.guides);
    if (layer.hidden) return;
    const f = peOverlays.frameOf(o), px = scale();
    place(box, f, size);
    box.style.width = f.w / size.width * 100 + '%';
    box.style.height = f.h / size.height * 100 + '%';
    box.style.setProperty('--turn', f.angle + 'deg');
    box.setAttribute('aria-label', `${peOverlays.nameOf(o)}, selected`);
    const sides = visibleSides(o, f.w / px, f.h / px);
    for (const [name, handle] of Object.entries(handles)) {
      handle.hidden = name === 'turn' ? peOverlays.isLine(o) : !sides.includes(name);
      if (handle.hidden) continue;
      place(handle, name === 'turn' ? turnPoint(f, size, (isCoarse.matches ? 36 : 28) * px) : G.cornerOf(f, SIDES[name]), size, 9 * px);
      handle.style.cursor = cursorFor(name, f);
    }
  }

  /** The lines that something is aligned to, as { x, y } on the photo or null. */
  function showGuides(guides) {
    for (const [id, axis, side, length] of [['peGuideX', 'x', 'left', 'width'], ['peGuideY', 'y', 'top', 'height']]) {
      const at = guides ? guides[axis] : null;
      $(id).hidden = at === null;
      if (at !== null) $(id).style[side] = `min(100% - 1px, ${at / peRender.size[length] * 100}%)`;
    }
  }

  /* ── selecting and changing ── */

  /** Every part of the page that shows the selection. */
  function tell() {
    const o = current();
    if (selected && !o) selected = null;                             // undone, removed, or another photo
    show();
    $('peObjectTools').hidden = !o;
    $('canvasDims').classList.toggle('pe-aside', !!o);
    if (o) {
      const { overlays } = peState.photo, at = overlays.indexOf(o);
      $('objectUpBtn').disabled = at === overlays.length - 1;
      $('objectDownBtn').disabled = at === 0;
    }
    listeners.forEach(listener => listener(o));
  }

  function select(id) {
    selected = id ? { photo: peState.photo, id } : null;
    tell();
  }

  const setOverlays = overlays => peRender.setOverlays(overlays);
  const replace = next => setOverlays(peState.photo.overlays.map(o => (o.id === next.id ? next : o)));

  /** Adds a text or shape on top of the others and selects it. */
  function add(o) {
    const added = peOverlays.create(o);
    selected = { photo: peState.photo, id: added.id };
    setOverlays([...peState.photo.overlays, added]);
  }

  /** Gives the selected one other properties. */
  function change(changes) {
    const o = current();
    if (o) replace(peOverlays.changed(o, changes));
  }

  function setFrame(o, frame) {
    replace(peOverlays.inFrame(o, G.kept(frame, peRender.size)));
  }

  function remove() {
    const o = current();
    if (o) setOverlays(peState.photo.overlays.filter(other => other !== o));
    const { activeElement: focused, body } = document;
    if (focused === body || focused.closest('[hidden]')) $('stepBackBtn').focus({ preventScroll: true });   // what had it is gone
  }

  function duplicate() {
    const o = current();
    if (!o) return;
    const f = peOverlays.frameOf(o), away = peRender.toPixels(4);
    add(peOverlays.inFrame(o, G.kept({ ...f, x: f.x + away, y: f.y + away }, peRender.size)));
  }

  /** One place up (1) or down (-1) among the others. */
  function reorder(by) {
    const o = current(), overlays = [...peState.photo.overlays], from = overlays.indexOf(o), to = from + by;
    if (!o || to < 0 || to >= overlays.length) return;
    overlays.splice(from, 1);
    overlays.splice(to, 0, o);
    setOverlays(overlays);
  }

  /** Opens the panel that edits a text or a shape. */
  function openPanel(o) {
    const button = document.querySelector(`.panel-btn[data-panel=${o.type === 'text' ? 'text' : 'shapes'}]`);
    if (button.getAttribute('aria-pressed') !== 'true') button.click();
  }

  /* ── with the pointer ── */

  const topmost = (e, point) => peOverlays.at(peState.photo.overlays, point, (e.pointerType === 'touch' ? 10 : 3) * scale());

  /** Begins to move, size or turn what is under the pointer. -> false when there is nothing */
  function grab(e) {
    const point = peRender.pointAt(e), own = current(), handle = e.target.dataset.handle;
    const over = topmost(e, point);
    // Inside its frame the selected one comes first, though another may lie on it. A click chooses that one.
    const o = own && (handle || e.target === box || over === own) ? own : over;
    if (!o) return false;
    drag = {
      o, before: selected, photo: peState.photo, frame: peOverlays.frameOf(o), handle, over: handle ? o : over || o,
      from: point, x: e.clientX, y: e.clientY, moved: false, next: null, guides: null,
    };
    if (o !== own) select(o.id);
    stage.setPointerCapture(e.pointerId);
    e.preventDefault();                    // no text of the page gets selected
    box.focus({ preventScroll: true });
    return true;
  }

  function moveTo(e) {
    const { o, frame, handle, from } = drag, point = peRender.pointAt(e), { size } = peRender, px = scale();
    const dx = point.x - from.x, dy = point.y - from.y;
    drag.guides = null;
    if (!handle) {
      const to = e.shiftKey ? (Math.abs(dx) > Math.abs(dy) ? { x: dx, y: 0 } : { x: 0, y: dy }) : { x: dx, y: dy };
      const moved = G.kept({ ...frame, x: frame.x + to.x, y: frame.y + to.y }, size);
      if (e.altKey) return peOverlays.inFrame(o, moved);
      drag.guides = G.snapped(moved, size, SNAP_PX * px);
      return peOverlays.inFrame(o, drag.guides.frame);
    }
    if (handle === 'turn') return peOverlays.inFrame(o, G.rotated(frame, from, point, e.shiftKey));
    const start = G.cornerOf(frame, SIDES[handle]), to = { x: start.x + dx, y: start.y + dy };
    if (peOverlays.isLine(o)) {
      const other = G.cornerOf(frame, handle === 'e' ? SIDES.w : SIDES.e), end = e.shiftKey ? G.straight(other, to) : to;
      return handle === 'e' ? { ...o, x2: Math.round(end.x), y2: Math.round(end.y) } : { ...o, x1: Math.round(end.x), y1: Math.round(end.y) };
    }
    return peOverlays.inFrame(o, G.resized(frame, SIDES[handle], to, { keepShape: o.type === 'text' || e.shiftKey, least: 6 * px }));
  }

  stage.addEventListener('pointermove', e => {
    if (!drag) {
      if (e.pointerType === 'mouse' && peState.photo) stage.classList.toggle('pe-over', !e.buttons && !!topmost(e, peRender.pointAt(e)));
      return;
    }
    if (!e.isPrimary || drag.photo !== peState.photo) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < CLICK_PX) return;
    drag.moved = true;
    drag.next = moveTo(e);
    peRender.showDraft(drag.next);
    show();
  });

  stage.addEventListener('pointerup', e => {
    if (!drag || !e.isPrimary) return;
    const { photo, moved, next, over } = drag;
    drag = null;
    if (photo !== peState.photo) return;
    if (moved) {
      const there = photo.overlays.some(o => o.id === next.id);      // it may have been undone meanwhile
      if (there) {
        replace(next);
        peRender.finishSoon();
      } else {
        peRender.showDraft(null);
        tell();
      }
      return;
    }
    const isDouble = lastClick.id === over.id && e.timeStamp - lastClick.time < DOUBLE_MS;
    lastClick = { id: over.id, time: e.timeStamp };
    select(over.id);
    if (!current()) return;
    openPanel(over);
    if (isDouble && over.type === 'text') $('textInput').select();
  });

  /** Drops a movement: Escape, or the browser took it over to scroll the page. */
  function cancel() {
    if (!drag) return;
    const { before, moved } = drag;
    drag = null;
    if (moved && peState.photo) peRender.showDraft(null);
    selected = before;
    tell();
  }
  stage.addEventListener('pointercancel', cancel);

  /* ── with the keyboard ── */

  const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  const isField = el => el.isContentEditable || el.matches('input, select, textarea');

  document.addEventListener('keydown', e => {
    const o = current(), { target } = e;
    if (!o || isField(target)) return;
    if (drag) {
      if (e.key === 'Escape') cancel();
      return;
    }
    const ctrl = e.ctrlKey || e.metaKey, frame = peOverlays.frameOf(o);
    // The page scrolls with these keys, unless the frame has the focus or a button that chooses among them.
    const atIt = target === box || !!target.closest('.pe-objects');
    if (e.key === 'Escape') select(null);
    else if (e.key === 'Delete' || (e.key === 'Backspace' && atIt)) remove();
    else if (ctrl && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'd') duplicate();
    else if (atIt && !ctrl && !e.altKey && ARROWS[e.key]) {
      const [x, y] = ARROWS[e.key], step = Math.max(1, Math.round(scale())) * (e.shiftKey ? 10 : 1);
      setFrame(o, { ...frame, x: frame.x + x * step, y: frame.y + y * step });
    } else if (atIt && !ctrl && ['+', '=', '-'].includes(e.key)) {
      const factor = e.key === '-' ? 1 / 1.05 : 1.05;
      setFrame(o, { ...frame, w: frame.w * factor, h: peOverlays.isLine(o) ? frame.h : frame.h * factor });
    } else return;
    e.preventDefault();
  });

  /* ── the page ── */

  for (const [id, action] of [['objectCopyBtn', duplicate], ['objectUpBtn', () => reorder(1)], ['objectDownBtn', () => reorder(-1)], ['objectDeleteBtn', remove]]) {
    $(id).addEventListener('click', action);
  }
  isCoarse.addEventListener('change', show);
  new ResizeObserver(show).observe(stage);
  peBatch.onChange(() => { if (!drag || drag.photo !== peState.photo) { drag = null; tell(); } });

  return {
    get current() { return current(); },
    select, add, change, grab, openPanel,
    /** listener(selected text or shape, or null) after every change of it or of the photo */
    onChange(listener) { listeners.push(listener); },
  };
})();
