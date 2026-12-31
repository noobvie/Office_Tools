/* The tool panels that change the photo's pixels: resize, brushes, replace colour and remove background.
   Global peTools. */
const peTools = (() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const number = id => Number($(id).value);
  const stage = $('peStage');

  let panel = 'adjust';

  function report(id, message, kind = '') {
    $(id).textContent = message;
    $(id).className = 'status-bar ' + kind;
  }

  /* Every edit of the photo's own pixels starts with peRender.applySettings(). The sliders that it sets
     back are in another panel, so the user is told. */
  const APPLIED = 'Adjustments were applied to the photo.';

  /** Runs a job on the photo that is on screen now. An error ends up in the panel's own message line. */
  async function run(status, job) {
    try {
      await peState.onPhoto(job);
    } catch (e) {
      report(status, e.message, 'err');
    }
  }

  /** The pixel of the photo under the pointer. */
  function photoPoint(e) {
    const { x, y } = peRender.pointAt(e);
    return { x: Math.round(x), y: Math.round(y) };
  }

  /* ── resize ── */

  const PRESETS = [
    ['Passport', [['US Passport', 600, 600], ['International (ICAO)', 413, 531]]],
    ['Facebook', [['Profile', 170, 170], ['Cover', 851, 315], ['Post', 1200, 630]]],
    ['LinkedIn', [['Profile', 400, 400], ['Cover', 1584, 396]]],
    ['YouTube', [['Channel Art', 2560, 1440], ['Thumbnail', 1280, 720], ['Profile', 800, 800]]],
    ['Instagram', [['Post (square)', 1080, 1080], ['Story', 1080, 1920]]],
    ['Twitter/X', [['Profile', 400, 400], ['Header', 1500, 500]]],
  ];

  const make = (tag, className, textContent) => Object.assign(document.createElement(tag), { className, textContent });

  for (const [group, sizes] of PRESETS) {
    $('presetGrid').append(make('div', 'preset-group-label', group), ...sizes.map(([name, w, h]) => {
      const button = make('button', 'preset-btn', '');
      button.type = 'button';
      button.append(make('strong', '', name), make('span', 'preset-size', `${w} × ${h}`));
      button.addEventListener('click', () => resize(w, h));
      return button;
    }));
  }

  const resize = (w, h) => run('resizeStatus', async photo => {
    let done = {};
    await peUndo.around(photo, 'Resize', async () => { done = await peReframe.resize(w, h, !$('resizeCut').checked); });
    report('resizeStatus', [`✅ Resized to ${w} × ${h} px.`,
      done.cut && 'The borders were cut off evenly. To keep another part, undo this and use Crop first.',
      done.applied && APPLIED].filter(Boolean).join(' '), 'ok');
  });

  /** Typing one side sets the other while the ratio is locked. */
  function follow(from, to, ratio) {
    $(from).addEventListener('input', () => {
      if ($('resizeLock').checked && number(from) > 0) $(to).value = Math.max(1, Math.round(number(from) * ratio(peRender.size)));
    });
  }
  follow('resizeW', 'resizeH', ({ width, height }) => height / width);
  follow('resizeH', 'resizeW', ({ width, height }) => width / height);

  $('applyResizeBtn').addEventListener('click', () => {
    const w = Math.round(number('resizeW')), h = Math.round(number('resizeH'));
    if (w >= 1 && h >= 1) resize(w, h);
    else report('resizeStatus', 'Enter valid width and height.', 'err');
  });

  /* ── brushes ── */

  const BRUSHES = ['erase', 'blur-brush', 'sharpen-brush'];
  const isBrush = () => BRUSHES.includes($('shapeMode').value);

  /** The part of the photo between two corners, `inset` pixels away from its borders; null if none. */
  function area(left, top, right, bottom, inset = 0) {
    const { width, height } = peRender.size;
    const x = Math.max(inset, Math.round(left)), y = Math.max(inset, Math.round(top));
    const w = Math.min(width - inset, Math.round(right)) - x, h = Math.min(height - inset, Math.round(bottom)) - y;
    return w > 0 && h > 0 ? { x, y, width: w, height: h } : null;
  }

  function erase(from, to, r) {
    // One pixel more than the brush, for its soft edge.
    const box = area(Math.min(from.x, to.x) - r - 1, Math.min(from.y, to.y) - r - 1,
      Math.max(from.x, to.x) + r + 1, Math.max(from.y, to.y) + r + 1);
    if (!box) return;
    peRender.edit(box, ctx => {
      ctx.save();
      ctx.globalCompositeOperation = 'destination-out';
      ctx.beginPath();
      ctx.arc(to.x, to.y, r, 0, Math.PI * 2);
      ctx.fill();
      // A quick movement reports points far apart: join them.
      ctx.lineWidth = 2 * r;
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(to.x, to.y);
      ctx.stroke();
      ctx.restore();
    });
    const { photo } = peState;
    if (photo.hasTransparency) return;
    photo.hasTransparency = true;
    peState.changed();
  }

  function filterAround(point, r, inset, filter) {
    const box = area(point.x - r, point.y - r, point.x + r, point.y + r, inset);
    if (!box) return;
    peRender.edit(box, ctx => {
      const patch = ctx.getImageData(box.x, box.y, box.width, box.height);
      filter(patch.data, box.width, box.height);
      ctx.putImageData(patch, box.x, box.y);
    });
  }

  // Of one touch; painting over a place again adds to it. On a large photo a small blur would not show.
  const blurRadius = () => Math.max(5, Math.round(Math.min(peRender.size.width, peRender.size.height) / 250));
  const SHARPEN_AMOUNT = 1;

  function dab(mode, from, to, r) {
    if (mode === 'erase') erase(from, to, r);
    else if (mode === 'blur-brush') filterAround(to, r, 0, (rgba, w, h) => OTEnhance.blur(rgba, w, h, blurRadius()));
    else filterAround(to, r, 1, (rgba, w, h) => OTEnhance.sharpenManual(rgba, w, h, SHARPEN_AMOUNT));
  }

  /* A stroke from pressing to releasing. Its points wait in `points` until the adjustments are applied, which
     takes a moment on a large photo. */
  let gesture = null;

  function paintPoints(g) {
    if (!g.ready) return;
    for (const point of g.points.splice(0)) {
      dab(g.mode, g.last || point, point, g.radius);
      g.last = point;
    }
    if (!g.ended) return;
    peRender.endEdit();
    peUndo.endStroke();
  }

  const BRUSH_STEPS = { erase: 'Erase', 'blur-brush': 'Blur brush', 'sharpen-brush': 'Sharpen brush' };

  const startBrush = g => run('shapeStatus', async photo => {
    try {
      await peUndo.startStroke(photo, BRUSH_STEPS[g.mode]);
      if (await peRender.applySettings()) report('shapeStatus', APPLIED);
      g.ready = true;
      paintPoints(g);
    } catch (e) {
      peUndo.endStroke();
      throw e;
    }
  });

  /** Brush strokes of a finger begin when it moves or leaves: a second finger may follow, to zoom. */
  const TOUCH_PX = 6;

  stage.addEventListener('pointerdown', e => {
    if (panel !== 'shapes' || !isBrush() || e.button !== 0 || !e.isPrimary) return;
    stage.setPointerCapture(e.pointerId);             // the movement may leave the photo
    gesture = {
      photo: peState.photo, mode: $('shapeMode').value, radius: Math.max(1, peRender.toPixels(number('brushSize')) / 2),
      points: [photoPoint(e)], last: null, ready: false, ended: false,
      waits: e.pointerType === 'touch', x: e.clientX, y: e.clientY,
    };
    if (!gesture.waits) startBrush(gesture);
  });

  stage.addEventListener('pointermove', e => {
    if (!gesture || gesture.photo !== peState.photo || !e.isPrimary) return;
    gesture.points.push(photoPoint(e));
    if (gesture.waits && Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y) >= TOUCH_PX) {
      gesture.waits = false;
      startBrush(gesture);
    }
    paintPoints(gesture);
  });

  function endGesture({ type }) {
    const g = gesture;
    gesture = null;
    if (!g || (g.waits && (type === 'pointercancel' || g.photo !== peState.photo))) return;
    if (g.waits) startBrush(g);
    if (g.photo !== peState.photo) {                 // the keyboard can change the photo meanwhile
      peUndo.endStroke();
      return;
    }
    g.ended = true;
    paintPoints(g);
  }

  stage.addEventListener('pointerup', e => { if (e.isPrimary) endGesture(e); });
  // The browser took the movement over, for example for a system gesture.
  stage.addEventListener('pointercancel', endGesture);

  /* ── replace colour ── */

  const sample = point => run('replaceStatus', async photo => {
    const { width, height } = peRender.size;
    photo.sampled = await peRender.colourAt({ x: Math.min(point.x, width - 1), y: Math.min(point.y, height - 1) });
    report('replaceStatus', '');
    peState.changed();
  });

  /** Every pixel whose colour is within the tolerance of `from`, anywhere in the photo. */
  function replaceColour(rgba, from, to, tolerance) {
    for (let i = 0; i < rgba.length; i += 4) {
      if (Math.abs(rgba[i] - from[0]) <= tolerance && Math.abs(rgba[i + 1] - from[1]) <= tolerance &&
          Math.abs(rgba[i + 2] - from[2]) <= tolerance) {
        rgba[i] = to[0];
        rgba[i + 1] = to[1];
        rgba[i + 2] = to[2];
      }
    }
  }

  $('applyReplaceBtn').addEventListener('click', () => run('replaceStatus', async photo => {
    const tolerance = number('replaceTol');
    const to = [1, 3, 5].map(i => parseInt($('replaceColor').value.slice(i, i + 2), 16));
    let applied = false;
    await peUndo.around(photo, 'Replace color', async () => {
      applied = await peRender.applySettings();
      await peRender.editPixels(rgba => replaceColour(rgba, photo.sampled, to, tolerance));
    });
    photo.sampled = null;
    report('replaceStatus', '✅ Color replaced.' + (applied ? ' ' + APPLIED : ''), 'ok');
    peState.changed();
  }));

  $('clearReplaceBtn').addEventListener('click', () => {
    peState.photo.sampled = null;
    report('replaceStatus', '');
    peState.changed();
  });

  /* ── remove background ── */

  const cutProgress = OTPhotoUi.progressControl({
    box: $('bgProgress'), bar: $('bgProgressBar'), text: $('bgProgressText'), cancel: $('bgCancel'),
  });

  function showCutStage({ stage: step, done, total }) {
    if (step === 'download') {
      cutProgress.update({ done, total });
      $('bgProgressText').textContent = 'Loading the AI model…';
    } else {
      $('bgProgressBar').removeAttribute('value');             // how long it will take is not known
      $('bgProgressText').textContent = step === 'start' ? 'Starting the AI model…' : 'Finding the subject…';
    }
  }

  $('removeBgBtn').addEventListener('click', () => run('bgStatus', async photo => {
    const signal = cutProgress.start();
    report('bgStatus', '');
    OTPhotoUi.passFocus($('removeBgBtn'), $('bgCancel'));
    try {
      let applied = false;
      await peUndo.around(photo, 'Remove background', async () => {
        applied = await peRender.cutOut(canvas => OTCutout.findSubject(canvas, { signal, onProgress: showCutStage }));
      }, `The background of ${photo.name} was removed.`);
      report('bgStatus', '✅ Background removed. The photo will be saved as PNG.' + (applied ? ' ' + APPLIED : ''), 'ok');
    } catch (e) {
      if (!signal.aborted) throw e;
      report('bgStatus', 'Cancelled. The photo was not changed.');
    } finally {
      cutProgress.finish('');
    }
  }));

  /* ── the photo and the panels ── */

  stage.addEventListener('click', e => {
    if (panel === 'replace') sample(photoPoint(e));
  });

  /** Shows the value of a control next to it. */
  function showValue(id, output, unit) {
    const show = () => { $(output).textContent = $(id).value + unit; };
    $(id).addEventListener('input', show);
    show();
  }
  const showSize = () => { $('brushSizeVal').textContent = `${$('brushSize').value}% · ${peRender.toPixels(number('brushSize'))} px`; };
  $('brushSize').addEventListener('input', showSize);

  showValue('replaceTol', 'vTol', '');
  showValue('replaceColor', 'replaceHex', '');

  let shown = null;

  peState.onChange(photo => {
    showSize();

    const hex = photo.sampled && '#' + photo.sampled.map(v => v.toString(16).padStart(2, '0')).join('');
    $('sampledSwatch').style.background = hex || '';
    $('sampledHex').textContent = hex || '(click image)';
    $('applyReplaceBtn').disabled = !hex;

    if (photo === shown) return;
    shown = photo;
    for (const id of ['resizeStatus', 'shapeStatus', 'replaceStatus', 'bgStatus']) report(id, '');
  });

  return {
    /** Does the chosen mode of the Shapes panel paint instead of drawing shapes? */
    isBrush,
    /** The panel that clicks and movements on the photo belong to now. */
    use(name) {
      panel = name;
      stage.dataset.panel = name;
    },
  };
})();
