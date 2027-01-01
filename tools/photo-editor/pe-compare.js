/* Before and after: a line on the photo with the photo as it was opened on its left. Global peCompare.

   "Before" is made from the opened file, and photo.frame says how cropping, turning and resizing moved it, so
   that both sides fit together. "After" is what is on screen anyway, and goes on showing every change. The line
   keeps its place in the frame while the photo is moved under it. */
const peCompare = (() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const wrap = $('canvasWrap'), stage = $('peStage'), line = $('peDivider'), button = $('compareBtn'), before = $('beforeCanvas');

  const LONGEST = 6000;                    // pixels: 24 megapixels, so that most photos are as sharp as "after"
  const DRAWING = ['eraser', 'text', 'shapes', 'replace', 'crop'];

  let on = false, at = 0.5;                // at: place of the line in what is seen of the photo, 0 to 1
  let made = null;                         // what is on `before`: { photo, prepared, frame, width, height }

  const wanted = () => {
    const { photo } = peState;
    return photo && { photo, prepared: photo.prepared, frame: photo.frame, ...peRender.size };
  };
  const isSame = (a, b) => !!a && !!b && Object.keys(a).every(key => a[key] === b[key]);

  /** Draws the opened photo, laid where it is in the photo of now. */
  async function make() {
    const mine = made = wanted(), { photo, prepared, frame, width, height } = mine;
    stage.classList.remove('pe-before');
    const size = OTPhotoRender.fit(width, height, { longest: LONGEST });
    const file = photo.edits ? await OTPhotoBatch.proxy(prepared.blob, LONGEST) : null;
    if (mine !== made) {                             // another photo by now, or switched off
      if (file) OTPhotoRender.release(file);
      return;
    }
    Object.assign(before, size);
    const ctx = before.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    if (file) {
      const [a, b, c, d, e, f] = frame || peGeometry.SAME;
      ctx.setTransform(a * size.width, b * size.height, c * size.width, d * size.height, e * size.width, f * size.height);
      ctx.drawImage(file, 0, 0, 1, 1);
      OTPhotoRender.release(file);
    } else {
      peRender.drawBase(ctx);
    }
    stage.classList.add('pe-before');
  }

  function empty() {
    made = null;
    stage.classList.remove('pe-before');
    Object.assign(before, { width: 0, height: 0 });
  }

  function refresh() {
    button.disabled = stage.dataset.panel === 'crop';
    if (!on) return;
    if (!peState.photo) empty();
    else if (!isSame(made, wanted())) {
      make().catch(e => {
        set(false);
        peState.say('The photo as it was could not be shown: ' + e.message, 'err');
      });
    }
  }

  function set(next) {
    on = next;
    wrap.classList.toggle('pe-comparing', on);
    line.hidden = $('peBefore').hidden = $('peAfter').hidden = !on;
    button.setAttribute('aria-pressed', on);
    if (!on) empty();
    refresh();
    place();
  }

  /* ── the line ── */

  /** The part of the frame with photo in it. */
  function seen() {
    const frame = wrap.getBoundingClientRect(), photo = stage.getBoundingClientRect(), left = frame.left + wrap.clientLeft;
    return { left, photo, from: Math.max(left, photo.left), to: Math.min(left + wrap.clientWidth, photo.right) };
  }

  function place() {
    if (!on) return;
    const { left, photo, from, to } = seen(), x = from + (to - from) * at;
    line.style.left = x - left + 'px';
    line.setAttribute('aria-valuenow', Math.round(at * 100));
    stage.style.setProperty('--split', (photo.width ? (x - photo.left) / photo.width * 100 : 0) + '%');
  }

  function moveTo(next) {
    at = Math.max(0, Math.min(1, next));
    place();
  }

  // On the whole photo a press anywhere moves the line. A larger one is moved itself, see pe-view.js.
  let held = null;
  wrap.addEventListener('pointerdown', e => {
    if (!on || e.button !== 0 || !e.isPrimary || (e.target !== line && !peView.isWhole)) return;
    held = e.pointerId;
    line.setPointerCapture(e.pointerId);
    e.preventDefault();
    line.focus({ preventScroll: true });
    follow(e);
  });
  function follow(e) {
    if (e.pointerId !== held) return;
    const { from, to } = seen();
    moveTo((e.clientX - from) / (to - from));
  }
  line.addEventListener('pointermove', follow);
  for (const type of ['pointerup', 'pointercancel']) line.addEventListener(type, () => { held = null; });

  const KEYS = { ArrowLeft: -0.02, ArrowDown: -0.02, ArrowRight: 0.02, ArrowUp: 0.02, PageDown: -0.2, PageUp: 0.2, Home: -1, End: 1 };
  line.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      set(false);
      button.focus({ preventScroll: true });
    } else if (e.key in KEYS) {
      moveTo(at + KEYS[e.key]);
    } else {
      return;
    }
    e.preventDefault();
  });

  button.addEventListener('click', () => set(!on));
  peBatch.onChange(refresh);
  peView.onChange(place);

  return {
    /** The tool panel that is on screen. Those that draw on the photo need all of it. */
    use(panel) {
      if (on && DRAWING.includes(panel)) set(false);
      else refresh();
    },
  };
})();
