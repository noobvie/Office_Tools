/* The Background panel: finding the subject, what is behind it, its shadow, and brushes for its edge. For the
   photo on screen and for all. Global peBackground. How it is drawn is in pe-backdrop.js. */
const peBackground = (() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const number = id => Number($(id).value);
  const stage = $('peStage'), ghost = $('ghostCanvas');

  const COLORS = [
    ['White', '#ffffff'], ['Light gray', '#e8eaed'], ['Gray', '#9aa0a6'], ['Black', '#111111'], ['Beige', '#efe4d6'],
    ['Pink', '#f8d3dc'], ['Light blue', '#cfe4f7'], ['Mint', '#cdebdd'], ['Yellow', '#ffdf80'], ['Red', '#d64545'], ['Blue', '#2f6fde'],
  ];
  const GRADIENTS = [
    ['Studio', '#ffffff', '#c9ced6'], ['Sky', '#7db8f0', '#e6f3ff'], ['Sunset', '#ff8f7a', '#ffd9a8'], ['Lilac', '#a993dc', '#f6cfea'],
    ['Lagoon', '#1f6f78', '#9fdccb'], ['Night', '#10202c', '#40647a'],
  ];
  const NONE = { kind: 'none' };

  let panel = '';
  let brush = '';                          // 'keep', 'drop' or '' while no brush is chosen

  function report(message, kind = '') {
    $('bgStatus').textContent = message;
    $('bgStatus').className = 'status-bar ' + kind;
  }

  /* ── finding the subject ── */

  const progress = OTPhotoUi.progressControl({
    box: $('bgProgress'), bar: $('bgProgressBar'), text: $('bgProgressText'), cancel: $('bgCancel'),
  });

  /** done, total: of the download, in bytes. which: 'Photo 2 of 5: ' */
  const showStage = which => ({ stage: step, done, total }) => {
    if (step === 'download') {
      progress.update({ done, total });
      $('bgProgressText').textContent = which + 'Loading the AI model…';
    } else {
      $('bgProgressBar').removeAttribute('value');             // how long it will take is not known
      $('bgProgressText').textContent = which + (step === 'start' ? 'Starting the AI model…' : 'Finding the subject…');
    }
  };

  /** The mask for a photo. picture: a copy of its pixels, large enough for the network */
  async function find(picture, size, options) {
    const found = await OTCutout.findSubject(picture, options);
    try {
      return peBackdrop.maskFrom(found, size);
    } finally {
      found.close();
    }
  }

  /** Looks for the subject of the photo on screen and puts `back` behind it. */
  const cutOut = (back, from) => peState.onPhoto(async photo => {
    const signal = progress.start();
    report('');
    OTPhotoUi.passFocus(from, $('bgCancel'));
    try {
      const mask = await find(peRender.smallCopy(), peRender.size, { signal, onProgress: showStage('') });
      peRender.setCut({ mask, back, shadow: 0 });
      peState.notice.say('');
      report(back.kind === 'none' ? '✅ Background removed. Choose another one, or save the photo as PNG.' : '✅ The background is new.', 'ok');
    } catch (e) {
      report(signal.aborted ? 'Cancelled. The photo was not changed.' : e.message, signal.aborted ? '' : 'err');
    } finally {
      progress.finish('');
    }
  });

  /* ── what is behind it ── */

  function setBack(back) {
    const { cut } = peState.photo;
    report('');
    peRender.setCut({ ...cut, back });
  }

  /** What the user chose, after the subject was found if it has to be. */
  function choose(back, from) {
    if (peState.photo.cut) setBack(back);
    else cutOut(back, from);
  }

  function swatch(name, back, css) {
    const button = Object.assign(document.createElement('button'), { type: 'button', className: 'bg-swatch', title: name });
    button.setAttribute('aria-label', name);
    button.style.background = css;
    button.back = back;
    button.addEventListener('click', () => choose(back, button));
    return button;
  }
  $('bgSwatches').append(
    ...COLORS.map(([name, color]) => swatch(name, { kind: 'color', color }, color)),
    ...GRADIENTS.map(([name, from, to]) => swatch(name, { kind: 'gradient', from, to }, `linear-gradient(${from}, ${to})`)));

  $('removeBgBtn').addEventListener('click', () => choose(NONE, $('removeBgBtn')));
  $('bgBlurBtn').addEventListener('click', () => choose({ kind: 'blur', strength: number('bgBlur') }, $('bgBlurBtn')));
  $('bgBlur').addEventListener('input', () => { showValues(); if (kindOf(peState.photo) === 'blur') setBack({ kind: 'blur', strength: number('bgBlur') }); });

  // While the color window is open, the photo follows. Without a cut-out it waits for the final color.
  $('bgColor').addEventListener('input', () => { if (peState.photo.cut) setBack({ kind: 'color', color: $('bgColor').value }); });
  $('bgColor').addEventListener('change', () => { if (!peState.photo.cut) choose({ kind: 'color', color: $('bgColor').value }, $('bgColor')); });

  $('bgPhotoBtn').addEventListener('click', () => $('bgPhotoInput').click());
  $('bgPhotoInput').accept = OTPhotoFormats.accept;
  $('bgPhotoInput').addEventListener('change', async () => {
    const [file] = $('bgPhotoInput').files, { photo } = peState;
    $('bgPhotoInput').value = '';                    // so that the same file can be chosen again
    if (!file) return;
    report(`Opening ${file.name}…`);
    try {
      const image = await peBackdrop.picture((await OTPhotoFormats.prepare(file, { method: 'quick', exposure: 0 })).blob);
      if (photo !== peState.photo) return;
      report('');
      choose({ kind: 'photo', image }, $('bgPhotoBtn'));
    } catch (e) {
      report(`${file.name}: ${e.message}`, 'err');
    }
  });

  $('bgShadow').addEventListener('input', () => peRender.setCut({ ...peState.photo.cut, shadow: number('bgShadow') }));
  for (const id of ['bgShadow', 'bgBlur', 'bgColor']) $(id).addEventListener('change', peRender.finishSoon);

  $('bgBackBtn').addEventListener('click', () => {
    report('');
    peRender.setCut(null);
    OTPhotoUi.passFocus($('bgBackBtn'), $('removeBgBtn'));
  });

  /* ── all photos ── */

  /** Finds the subject of every photo that has none yet. A photo without one stays as it is, and so do those that
      are left when the user cancels. -> { masks: Map photo -> mask, missed, cancelled } */
  async function findAll(photos) {
    const signal = progress.start(), masks = new Map(), missed = [];
    $('bgCancel').focus({ preventScroll: true });
    try {
      await peRender.store();                        // so that the photo on screen is data like the others
      for (const [i, photo] of photos.entries()) {
        const onProgress = showStage(`Photo ${i + 1} of ${photos.length}: `);
        try {
          const picture = await OTPhotoBatch.proxy(peState.pixelsOf(photo).blob, 1600, { signal });
          try {
            masks.set(photo, await find(picture, picture, { signal, onProgress }));
          } finally {
            OTPhotoRender.release(picture);
          }
        } catch (e) {
          if (signal.aborted) break;
          missed.push({ photo, message: e.message });
        }
      }
    } finally {
      progress.finish('');
    }
    return { masks, missed, cancelled: signal.aborted };
  }

  $('bgAllBtn').addEventListener('click', () => peState.onPhoto(async shown => {
    const { back, shadow } = shown.cut;
    report('');
    try {
      const todo = peBatch.usable().filter(p => !p.cut);
      const { masks, missed, cancelled } = todo.length ? await findAll(todo) : { masks: new Map(), missed: [] };
      const maskOf = photo => (photo.cut ? photo.cut.mask : masks.get(photo)), done = peBatch.usable().filter(maskOf).length;
      peBatch.setForAll('cut', photo => (maskOf(photo) ? { mask: maskOf(photo), back, shadow } : photo.cut), `${done} photos have this background now.`);
      report([cancelled && 'Cancelled. Photos that were not reached are as before.',
        missed.length === 1 && `${missed[0].photo.name}: ${missed[0].message}`,
        missed.length > 1 && `${missed.length} photos were not changed: ${missed.map(m => m.photo.name).join(', ')}. ${missed[0].message}`,
      ].filter(Boolean).join(' '), missed.length ? 'err' : '');
    } catch (e) {
      report(e.message, 'err');
    }
    OTPhotoUi.passFocus($('bgCancel'), $('bgAllBtn'));
  }));

  /* ── the edge ── */

  function setBrush(name) {
    brush = name;
    $('bgKeepBtn').setAttribute('aria-pressed', brush === 'keep');
    $('bgDropBtn').setAttribute('aria-pressed', brush === 'drop');
    $('bgBrushRow').hidden = !brush;
    stage.classList.toggle('pe-paints', !!brush);
    showGhost();
  }
  $('bgKeepBtn').addEventListener('click', () => setBrush(brush === 'keep' ? '' : 'keep'));
  $('bgDropBtn').addEventListener('click', () => setBrush(brush === 'drop' ? '' : 'drop'));

  let ghostFor = null;

  /** What was cut off shines through while it can be brought back. */
  async function showGhost() {
    const { photo } = peState, on = brush === 'keep' && !!photo, key = on && photo.id + '/' + photo.edits;
    if (key === ghostFor) return;
    ghostFor = key;
    stage.classList.remove('pe-ghost');
    if (!on) {
      Object.assign(ghost, { width: 0, height: 0 });
      return;
    }
    const drawn = await peRender.drawToned(ghost).catch(() => false);
    if (drawn && ghostFor === key) stage.classList.add('pe-ghost');
  }

  let painted = null;                      // { cut, ctx, last } of the stroke that is going on

  function paintMask({ photo, points, radius }) {
    if (!painted || photo !== peState.photo) return;
    const { cut, ctx } = painted, scale = ctx.canvas.width / peRender.size.width, r = Math.max(0.5, radius * scale);
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    ctx.lineWidth = 2 * r;
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.globalCompositeOperation = brush === 'drop' ? 'destination-out' : 'source-over';
    for (const point of points.splice(0)) {
      const from = painted.last || point;
      ctx.beginPath();
      ctx.moveTo(from.x * scale, from.y * scale);
      ctx.lineTo(point.x * scale + 0.01, point.y * scale);           // of no length at all, nothing would be drawn
      ctx.stroke();
      painted.last = point;
      left = Math.min(left, from.x, point.x);
      right = Math.max(right, from.x, point.x);
      top = Math.min(top, from.y, point.y);
      bottom = Math.max(bottom, from.y, point.y);
    }
    if (right < left) return;
    const away = radius + 3 / scale;                                 // the edge of the mask is soft by a pixel of its own
    peRender.showCut({ ...cut, mask: { ...cut.mask, canvas: ctx.canvas } }, { left: left - away, top: top - away, right: right + away, bottom: bottom + away });
  }

  peBrush.add({
    isOn: () => panel === 'removebg' && !!brush,
    size: () => number('bgBrushSize'),
    start(stroke) {
      const { cut } = stroke.photo;
      if (!cut) return;
      painted = { cut, ctx: peBackdrop.openMask(cut.mask), last: null };
      paintMask(stroke);
    },
    move: paintMask,
    end({ photo }) {
      if (!painted) return;
      const { cut, ctx } = painted;
      painted = null;
      const mask = peBackdrop.readMask(ctx);
      if (photo === peState.photo) peRender.setCut(photo.cut === cut ? { ...cut, mask } : photo.cut);     // else it was undone meanwhile
      OTPhotoRender.release(ctx.canvas);
    },
  });

  /* ── what the panel shows ── */

  const kindOf = ({ cut }) => (cut ? cut.back.kind : '');

  function showValues() {
    $('bgBlurVal').textContent = $('bgBlur').value + '%';
    $('bgShadowVal').textContent = $('bgShadow').value + '%';
    $('bgBrushVal').textContent = `${$('bgBrushSize').value}% · ${peRender.toPixels(number('bgBrushSize'))} px`;
  }
  $('bgBrushSize').addEventListener('input', showValues);

  let shown = null;

  peState.onChange(photo => {
    const { cut } = photo, kind = kindOf(photo), press = (el, on) => el.setAttribute('aria-pressed', on);
    if (photo !== shown) report('');
    shown = photo;
    if (!cut && brush) setBrush('');
    $('bgMore').hidden = !cut;
    $('bgBlurRow').hidden = kind !== 'blur';
    press($('removeBgBtn'), kind === 'none');
    press($('bgBlurBtn'), kind === 'blur');
    press($('bgPhotoBtn'), kind === 'photo');
    const back = cut && JSON.stringify(cut.back);
    for (const button of $('bgSwatches').children) press(button, JSON.stringify(button.back) === back);
    if (kind === 'blur') $('bgBlur').value = cut.back.strength;
    if (kind === 'color') $('bgColor').value = cut.back.color;
    if (cut) $('bgShadow').value = cut.shadow;
    showValues();
    showGhost();
  });

  return {
    /** The panel that is on screen now. */
    use(name) {
      panel = name;
      setBrush('');
    },
  };
})();
