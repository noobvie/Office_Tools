/* The Text and Shapes panels: they make a text or a shape, edit the selected one, and list all that are on
   the photo. Global peObjects. Moving and sizing on the photo itself is in pe-select.js. */
const peObjects = (() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const number = id => Number($(id).value);
  const stage = $('peStage');
  const CLICK_PX = 4;

  let panel = 'goals';

  /* ── properties and their controls ── */

  const value = (id, key) => ({ id, key, get: el => el.value, set: (el, v) => { el.value = v; } });
  const checked = (id, key) => ({ id, key, get: el => el.checked, set: (el, v) => { el.checked = v; } });
  const percent = (id, key) => ({ id, key, get: el => Number(el.value) / 100, set: (el, v) => { el.value = Math.round(v * 100); } });
  const angle = id => ({ id, key: 'angle', get: el => Number(el.value), set: (el, v) => { el.value = Math.round(v); } });
  const toPercent = pixels => pixels / Math.min(peRender.size.width, peRender.size.height) * 100;
  const size = (id, key, least) => ({
    id, key, get: el => Math.max(least, peRender.toPixels(Number(el.value))), set: (el, v) => { el.value = toPercent(v); },
  });

  const FIELDS = {
    text: [
      value('textFont', 'font'), size('textSize', 'size', 1), value('textColor', 'color'), checked('textBold', 'bold'),
      checked('textItalic', 'italic'), percent('textOpacity', 'opacity'), angle('textAngle'),
    ],
    shape: [
      value('shapeFill', 'fill'), percent('shapeFillOpacity', 'fillOpacity'), value('shapeStroke', 'stroke'),
      size('shapeStrokeW', 'strokeW', 0), angle('shapeAngle'),
    ],
  };

  /** What the controls say, for a new text or shape. It starts upright. */
  const chosen = type => Object.fromEntries(FIELDS[type].filter(f => f.key !== 'angle').map(f => [f.key, f.get($(f.id))]));

  const selectedOf = type => { const o = peSelect.current; return o && o.type === type ? o : null; };

  for (const [type, fields] of Object.entries(FIELDS)) {
    for (const { id, key, get } of fields) {
      $(id).addEventListener('input', () => {
        if (selectedOf(type)) peSelect.change({ [key]: get($(id)) });
        showValues();
      });
      $(id).addEventListener('change', () => { if (selectedOf(type)) peRender.finishSoon(); });
    }
  }

  function showValues() {
    if (!peState.photo) return;
    for (const [type, id, key] of [['text', 'textSize', 'size'], ['shape', 'shapeStrokeW', 'strokeW']]) {
      const o = selectedOf(type), pixels = o ? o[key] : peRender.toPixels(number(id));
      $(id + 'Val').textContent = `${o ? Math.round(toPercent(pixels) * 10) / 10 : $(id).value}% · ${Math.round(pixels)} px`;
    }
    for (const id of ['textOpacity', 'shapeFillOpacity']) $(id + 'Val').textContent = $(id).value + '%';
    for (const id of ['textAngle', 'shapeAngle']) $(id + 'Val').textContent = $(id).value + '°';
  }

  /* ── text ── */

  const input = $('textInput');

  function placeText(position) {
    const text = input.value.trim();
    if (!text) {
      input.focus();
      peState.notice.say('Type your text first.');
      return;
    }
    peSelect.add({ type: 'text', text, ...position, ...chosen('text') });
  }

  /** Without a pointer, or without a place in mind. A third of the letters' size lies below the middle. */
  function placeTextInMiddle() {
    const { x, y } = peView.middle();
    placeText({ x, y: Math.round(y + peRender.toPixels(number('textSize')) / 3), centred: true });
  }

  /** A text as the controls of the panel describe it, centred at the 'top', in the 'middle' or at the 'bottom' of
      the photo, and smaller when it would not fit. Not on the photo yet. */
  function textFor(text, place) {
    const { width, height } = peRender.size, o = { type: 'text', text, x: Math.round(width / 2), y: 0, centred: true, ...chosen('text') };
    const { w } = peOverlays.frameOf({ angle: 0, ...o });
    if (w > 0.9 * width) o.size = Math.max(1, Math.floor(o.size * 0.9 * width / w));
    o.y = Math.round({ top: height * 0.05 + o.size * 0.85, middle: height / 2 + o.size / 3, bottom: height * 0.95 - o.size * 0.25 }[place]);
    return o;
  }

  /** The selected text is finished; what is typed now is another one. */
  function startAnother() {
    peSelect.select(null);
    input.value = '';
    input.focus();
  }

  const nextText = () => (selectedOf('text') ? startAnother() : placeTextInMiddle());
  $('placeTextBtn').addEventListener('click', nextText);
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) nextText(); });
  // An empty text could not be found on the photo any more, so the last letter stays until there is another.
  input.addEventListener('input', () => { if (selectedOf('text') && input.value.trim()) peSelect.change({ text: input.value }); });
  input.addEventListener('change', () => { const o = selectedOf('text'); if (o) input.value = o.text; });

  /* ── shapes ── */

  function shapeBetween(from, e) {
    const mode = $('shapeMode').value, flat = mode === 'line' || mode === 'arrow', point = peRender.pointAt(e);
    const to = !e.shiftKey ? point : flat ? peGeometry.straight(from, point) : peGeometry.square(from, point);
    const { x: x1, y: y1 } = from;
    return { type: 'shape', shape: mode, ...Object.fromEntries(Object.entries({ x1, y1, x2: to.x, y2: to.y }).map(([k, v]) => [k, Math.round(v)])), ...chosen('shape') };
  }

  function showMode() {
    const brush = peTools.isBrush();
    $('shapeOpts').hidden = brush;
    $('brushOpts').hidden = !brush;
    $('shapeHint').textContent = brush ? 'Click and drag to paint over the area.'
      : 'Drag on the photo to draw a shape. Click one to change it.';
  }

  $('shapeMode').addEventListener('change', () => { peSelect.select(null); showMode(); });

  /* ── on the photo ── */

  let press = null;                        // of the pointer where there was no text or shape
  let asksForText = false;                 // the last press found no text to put there

  stage.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !e.isPrimary || !peState.photo) return;
    if (['crop', 'replace', 'eraser'].includes(panel) || peBrush.isOn()) return;
    if (peSelect.grab(e)) return;
    press = {
      photo: peState.photo, start: peRender.pointAt(e), x: e.clientX, y: e.clientY,
      draws: panel === 'shapes', places: panel === 'text' && !peSelect.current, moved: false,
    };
    leave();
    if (press.draws) stage.setPointerCapture(e.pointerId);           // the movement may leave the photo
  });

  stage.addEventListener('pointermove', e => {
    if (!press || !e.isPrimary || press.photo !== peState.photo) return;
    press.moved = press.moved || Math.hypot(e.clientX - press.x, e.clientY - press.y) >= CLICK_PX;
    if (press.draws && press.moved) peRender.showDraft(shapeBetween(press.start, e));
  });

  stage.addEventListener('pointerup', e => {
    const p = press;
    if (!p || !e.isPrimary) return;
    press = null;
    if (p.photo !== peState.photo) return;           // the keyboard can change the photo meanwhile
    if (p.draws && p.moved) peSelect.add(shapeBetween(p.start, e));
    else if (p.places && !p.moved) {
      asksForText = !input.value.trim();
      placeText({ x: Math.round(p.start.x), y: Math.round(p.start.y) });
    }
  });
  // After a touch the browser makes a mouse press of it, and that gives the photo the focus.
  stage.addEventListener('click', () => {
    if (asksForText) input.focus();
    asksForText = false;
  });
  // The browser took the movement over, for example to scroll.
  stage.addEventListener('pointercancel', () => {
    if (press && press.draws && press.photo === peState.photo) peRender.showDraft(null);
    press = null;
  });

  /** Nothing is selected any more, and the next text starts empty. */
  function leave() {
    if (selectedOf('text')) input.value = '';
    peSelect.select(null);
  }

  /* ── the list of them ── */

  const lists = document.querySelectorAll('.pe-objects');

  function showList(list, current) {
    const { overlays } = peState.photo, items = new Map([...list.querySelectorAll('button')].map(b => [Number(b.dataset.id), b]));
    const wanted = overlays.map(o => {
      const button = items.get(o.id) || Object.assign(document.createElement('button'), { type: 'button', className: 'btn btn-secondary btn-sm' });
      button.dataset.id = o.id;
      button.textContent = peOverlays.nameOf(o);
      button.setAttribute('aria-pressed', o === current);
      return button;
    });
    list.hidden = !wanted.length;
    const place = list.lastElementChild;
    if (wanted.length !== place.children.length || wanted.some((b, i) => b !== place.children[i])) place.replaceChildren(...wanted);
  }

  lists.forEach(list => list.addEventListener('click', e => {
    const { id } = e.target.dataset;
    if (!id) return;
    peSelect.select(Number(id));
    peSelect.openPanel(peSelect.current);
    peView.reveal(peOverlays.frameOf(peSelect.current));
  }));

  /* ── what the panels show ── */

  let shown = 0;                           // id of the text in the field

  peSelect.onChange(o => {
    if (!peState.photo) return;
    if (o) for (const { id, key, set } of FIELDS[o.type]) if (key in o) set($(id), o[key]);
    const text = selectedOf('text'), shape = selectedOf('shape');
    // While someone types, the field is ahead of the text: it may be empty for a moment.
    if (text && (text.id !== shown || document.activeElement !== input)) input.value = text.text;
    shown = text ? text.id : 0;
    if (shape && $('shapeMode').value !== shape.shape) {
      $('shapeMode').value = shape.shape;
      showMode();
    }
    $('textAngleRow').hidden = !text;
    $('shapeAngleRow').hidden = !shape;
    $('textTitle').textContent = text ? '✏️ Edit Text' : '✏️ Add Text';
    $('placeTextBtn').textContent = text ? 'Add another text' : 'Place in the middle';
    $('textHint').textContent = text ? 'Drag it on the photo to move it. Its corners change the size, the round arrow turns it.'
      : 'Click on the photo where the text should start, or place it in the middle.';
    lists.forEach(list => showList(list, o));
    showValues();
  });
  showMode();

  return {
    textFor,
    /** The panel that clicks and movements on the photo belong to now. It edits what is selected, or that is left. */
    use(name) {
      panel = name;
      const o = peSelect.current;
      if (o && name !== (o.type === 'text' ? 'text' : 'shapes')) leave();
    },
  };
})();
