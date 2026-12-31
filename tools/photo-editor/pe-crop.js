/* The Crop panel: a frame on the photo with handles and proportions, straightening, turning and mirroring.
   Global peCrop.

   Until it is applied, the crop is only shown: the frame lies over the photo, and for straightening the page
   turns the picture under it. It is applied by its button, and also when the user goes on with something else,
   so that nobody gets another photo than the one on screen. */
const peCrop = (() => {
  'use strict';

  const G = peGeometry;
  const $ = id => document.getElementById(id);
  const stage = $('peStage'), box = $('peCropBox'), slider = $('cropAngle');
  const showHandles = peHandles.create($('peCropHandles'));
  const LEAST_PX = 24;                     // on screen

  /** id: width to height; 0 = any, 'original' = as the photo is */
  const SHAPES = {
    free: 0, original: 0, '1:1': 1, '4:5': 4 / 5, '3:4': 3 / 4, '4:3': 4 / 3, '2:3': 2 / 3, '3:2': 3 / 2, '9:16': 9 / 16, '16:9': 16 / 9,
  };

  let open = false;                        // the panel is on screen
  let frame = null, angle = 0, shape = 'free';
  let shownFor = '';                       // which pixels the frame was made for
  let drag = null;

  const full = ({ width, height }) => ({ x: width / 2, y: height / 2, w: width, h: height, angle: 0 });
  const keyOf = photo => photo && [photo.id, photo.edits, peRender.size.width, peRender.size.height].join();
  const ratio = () => (shape === 'original' ? peRender.size.width / peRender.size.height : SHAPES[shape]);
  const scale = () => peRender.size.width / (stage.clientWidth || 1);

  function isPending() {
    if (!open || !frame || !peState.photo) return false;
    const { width, height } = peRender.size;
    return angle !== 0 || Math.round(frame.w) !== width || Math.round(frame.h) !== height;
  }

  /* ── what the page shows ── */

  function show() {
    const on = open && !!peState.photo && !!frame, { size } = peRender, picture = $('pePicture');
    $('peCrop').hidden = !on;
    $('peCropHandles').hidden = !on;
    picture.style.transform = on && angle ? `rotate(${angle}deg) scale(${G.coverFactor(size, angle)})` : '';
    if (!on) return;
    peHandles.cover(box, frame, size);
    const px = scale(), factor = G.coverFactor(size, angle);
    showHandles(peHandles.sidesFor(frame.w / px, frame.h / px, !!ratio()), frame, size, px);
    slider.value = angle;
    $('cropAngleVal').textContent = `${angle > 0 ? '+' : angle < 0 ? '−' : ''}${Math.abs(angle).toFixed(1)}°`;
    $('cropSize').textContent = `${Math.floor(Math.round(frame.w) / factor)} × ${Math.floor(Math.round(frame.h) / factor)} px`;
    for (const button of $('cropShapes').children) button.setAttribute('aria-pressed', button.dataset.shape === shape);
    $('applyCropBtn').disabled = $('resetCropBtn').disabled = !isPending();
  }

  function reset() {
    frame = peState.photo ? full(peRender.size) : null;
    angle = 0;
    shape = 'free';
    drag = null;
    shownFor = keyOf(peState.photo);
    show();
  }

  function setFrame(next) {
    frame = next;
    show();
  }

  for (const id of Object.keys(SHAPES)) {
    const button = Object.assign(document.createElement('button'), { type: 'button', className: 'btn btn-secondary btn-sm' });
    button.dataset.shape = id;
    button.textContent = { free: 'Free', original: 'Original' }[id] || id;
    button.title = { '1:1': 'Square', '4:5': 'Portrait post', '9:16': 'Story, short video', '16:9': 'Wide screen' }[id] || '';
    button.addEventListener('click', () => {
      shape = id;
      const wanted = ratio();
      // As large as possible, around the same middle.
      setFrame(wanted ? G.inside({ ...G.largest(peRender.size, wanted), x: frame.x, y: frame.y }, peRender.size) : frame);
    });
    $('cropShapes').append(button);
  }

  slider.addEventListener('input', () => { angle = Number(slider.value); show(); });
  slider.addEventListener('dblclick', () => { angle = 0; show(); });

  /* ── applying ── */

  /** Runs one change of the photo. An error ends up in the panel's own message line, or at the top when there
      is a message: the panel may be gone by then. */
  async function run(label, change, message = '') {
    const status = $('cropStatus');
    status.textContent = '';
    status.className = 'status-bar';
    try {
      await peState.onPhoto(photo => peUndo.around(photo, label, change, message));
    } catch (e) {
      if (message) {
        peState.say(e.message, 'err');
        return;
      }
      status.textContent = e.message;
      status.className = 'status-bar err';
    }
  }

  function apply(message) {
    if (!isPending()) return Promise.resolve();
    const { w, h } = frame, { width, height } = peRender.size, wanted = [frame, angle];
    const label = Math.round(w) === width && Math.round(h) === height ? 'Straighten' : 'Crop';
    return run(label, () => peReframe.crop(...wanted), message);
  }

  $('applyCropBtn').addEventListener('click', async () => {
    await apply();
    OTPhotoUi.passFocus($('applyCropBtn'), $('stepBackBtn'));        // it has nothing left to do, and is disabled
  });
  $('resetCropBtn').addEventListener('click', () => {
    reset();
    OTPhotoUi.passFocus($('resetCropBtn'), box);
  });

  /** Turns or mirrors the photo at once; a crop that was not applied yet goes along. */
  function changeAll(label, change, map, turned) {
    return run(label, async () => {
      const before = { frame, angle, shape, size: peRender.size };
      await change();
      const [w, h] = turned ? [before.frame.h, before.frame.w] : [before.frame.w, before.frame.h];
      const to = full(peRender.size), point = G.mapPoint(before.frame, { from: full(before.size), to, ...map });
      const other = before.shape.split(':').reverse().join(':');
      reset();
      frame = { ...to, ...point, w, h };
      angle = map.mirror ? -before.angle : before.angle;
      shape = !turned || !SHAPES[before.shape] ? before.shape : other in SHAPES ? other : 'free';
      show();
    });
  }

  $('turnLeftBtn').addEventListener('click', () => changeAll('Rotate left', () => peReframe.turn(-1), { angle: -90 }, true));
  $('turnRightBtn').addEventListener('click', () => changeAll('Rotate right', () => peReframe.turn(1), { angle: 90 }, true));
  $('mirrorXBtn').addEventListener('click', () => changeAll('Flip', () => peReframe.mirror('x'), { mirror: 'x' }));
  $('mirrorYBtn').addEventListener('click', () => changeAll('Flip', () => peReframe.mirror('y'), { mirror: 'y' }));

  /* ── with the pointer ── */

  stage.addEventListener('pointerdown', e => {
    if (!open || !frame || e.button !== 0 || !e.isPrimary) return;
    const { handle } = e.target.dataset;
    if (!handle && e.target !== box) return;
    drag = { handle, frame, from: peRender.pointAt(e) };
    stage.setPointerCapture(e.pointerId);
    e.preventDefault();
    box.focus({ preventScroll: true });
  });

  stage.addEventListener('pointermove', e => {
    if (!drag || !e.isPrimary) return;
    const { handle, frame: f, from } = drag, { size } = peRender, point = peRender.pointAt(e);
    const dx = point.x - from.x, dy = point.y - from.y;
    if (!handle) {
      setFrame(G.inside({ ...f, x: f.x + dx, y: f.y + dy }, size));
      return;
    }
    const side = peHandles.SIDES[handle], start = G.cornerOf(f, side);
    setFrame(G.resizedInside(f, side, { x: start.x + dx, y: start.y + dy }, size, { keepShape: !!ratio() || e.shiftKey, least: LEAST_PX * scale() }));
  });

  stage.addEventListener('pointerup', e => { if (e.isPrimary) drag = null; });
  function cancel() {
    if (!drag) return;
    const { frame: before } = drag;
    drag = null;
    setFrame(before);
  }
  stage.addEventListener('pointercancel', cancel);

  /* ── with the keyboard ── */

  const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

  document.addEventListener('keydown', e => {
    if (!open || !frame || e.ctrlKey || e.metaKey || e.altKey) return;
    const { size } = peRender, step = Math.max(1, Math.round(scale())) * (e.shiftKey ? 10 : 1);
    if (e.key === 'Escape') {
      if (!drag && e.target !== document.body && !e.target.closest('#peStage, #panelCrop')) return;
      if (drag) cancel();
      else reset();
    } else if (e.target !== box) {
      return;
    } else if (e.key === 'Enter') {
      $('applyCropBtn').click();
    } else if (ARROWS[e.key]) {
      const [x, y] = ARROWS[e.key];
      setFrame(G.inside({ ...frame, x: frame.x + x * step, y: frame.y + y * step }, size));
    } else if (['+', '=', '-'].includes(e.key)) {
      const factor = e.key === '-' ? Math.max(1 / 1.05, Math.min(1, LEAST_PX * scale() / Math.min(frame.w, frame.h)))
        : Math.min(1.05, size.width / frame.w, size.height / frame.h);
      setFrame(G.inside({ ...frame, w: frame.w * factor, h: frame.h * factor }, size));
    } else {
      return;
    }
    e.preventDefault();
  });

  /* ── the page ── */

  peBatch.onChange(() => { if (open && keyOf(peState.photo) !== shownFor) reset(); });
  new ResizeObserver(show).observe(stage);
  peHandles.isCoarse.addEventListener('change', show);

  /** Applies a crop that is still only shown. What the user asked for next comes after it. */
  function finish() {
    if (!isPending()) return;
    apply(`${peState.photo.name} was cropped.`);
    reset();                               // it is on its way, and must not be applied once more
  }

  return {
    finish,
    /** The panel came on screen, or left it. */
    show(on) {
      if (on === open) return;
      if (!on) finish();
      open = on;
      reset();
    },
  };
})();
