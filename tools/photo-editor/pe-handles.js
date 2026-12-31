/* Frames with handles on the photo, for the selected text or shape and for cropping. Global peHandles.
   Positions are in pixels of the full-size photo; on screen they are percentages, so that a frame stays right
   when the photo changes its size there. */
const peHandles = (() => {
  'use strict';

  const isCoarse = matchMedia('(pointer: coarse)');
  const MARGIN_PX = 9;                     // so that a handle on the border of the photo is not cut in half

  const SIDES = { nw: [-1, -1], n: [0, -1], ne: [1, -1], e: [1, 0], se: [1, 1], s: [0, 1], sw: [-1, 1], w: [-1, 0] };

  /** Which corners and sides fit without covering each other or all of the thing itself. w, h: on screen.
      corners: only those, for something that keeps its proportions */
  function sidesFor(w, h, corners = false) {
    const size = isCoarse.matches ? 40 : 20;
    if (w < 2 * size || h < 1.2 * size) return ['se'];
    const free = corners ? [] : [...(w >= 3 * size ? ['n', 's'] : []), ...(h >= 3 * size ? ['e', 'w'] : [])];
    return ['nw', 'ne', 'se', 'sw', ...free];
  }

  const CURSORS = ['ew', 'nwse', 'ns', 'nesw'];
  function cursorFor([x, y], angle) {
    const degrees = Math.atan2(y, x) * 180 / Math.PI + angle;
    return CURSORS[(Math.round(degrees / 45) % 4 + 4) % 4] + '-resize';
  }

  /** Puts the middle of an element on a point, not closer than `margin` to the border of the photo. */
  function place(el, { x, y }, size, margin = 0) {
    el.style.left = Math.min(size.width - margin, Math.max(margin, x)) / size.width * 100 + '%';
    el.style.top = Math.min(size.height - margin, Math.max(margin, y)) / size.height * 100 + '%';
  }

  /** Lays an element exactly over a frame. */
  function cover(el, f, size) {
    place(el, f, size);
    el.style.width = f.w / size.width * 100 + '%';
    el.style.height = f.h / size.height * 100 + '%';
    el.style.setProperty('--turn', f.angle + 'deg');
  }

  /** Adds handles to `layer`; data-handle has the name of each, a key of SIDES or one of `more`.
      @returns {function} show(names, f, size, px, points): only these handles, around the frame f. px = pixels of
        the photo per pixel on screen, points = where those of `more` are */
  function create(layer, more = []) {
    const handles = Object.fromEntries([...Object.keys(SIDES), ...more].map(name => {
      const handle = document.createElement('span');
      handle.className = 'pe-handle';
      handle.dataset.handle = name;
      layer.append(handle);
      return [name, handle];
    }));
    return (names, f, size, px, points = {}) => {
      for (const [name, handle] of Object.entries(handles)) {
        handle.hidden = !names.includes(name);
        if (handle.hidden) continue;
        place(handle, points[name] || peGeometry.cornerOf(f, SIDES[name]), size, MARGIN_PX * px);
        handle.style.cursor = SIDES[name] ? cursorFor(SIDES[name], f.angle) : 'grab';
      }
    };
  }

  return { SIDES, isCoarse, sidesFor, cover, create };
})();
