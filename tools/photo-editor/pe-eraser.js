/* The Magic eraser panel: what is painted over goes away, and an AI model makes up what was behind it. Global
   peEraser. The filling itself is in js/photo-erase.js.

   The marks are strokes and no edit of the photo: they are gone when the photo's pixels change in any other way. */
const peEraser = (() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const MARKS_SIDE = 1600;

  const canvas = $('markCanvas'), ctx = canvas.getContext('2d', { willReadFrequently: true });
  let panel = '', isWorking = false;
  let strokes = [];                        // { points, radius }, in pixels of the photo
  let markedOn = '';                       // which photo, and which of its pixels

  function report(message, kind = '') {
    $('eraserStatus').textContent = message;
    $('eraserStatus').className = 'status-bar ' + kind;
  }

  const progress = peSubject.progress({
    box: $('eraserProgress'), bar: $('eraserProgressBar'), text: $('eraserProgressText'), cancel: $('eraserCancel'),
  }, ({ isSlow }) => (isSlow ? 'Erasing… Without a graphics card this can take half a minute.' : 'Erasing…'));

  /* ── the marks ── */

  const keyOf = photo => [photo.id, photo.edits, photo.size.width, photo.size.height].join('/');

  function drawStroke({ points, radius }, from = 0) {
    const scale = canvas.width / peRender.size.width;
    ctx.lineWidth = Math.max(1, 2 * radius * scale);
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.strokeStyle = getComputedStyle(canvas).color;
    ctx.beginPath();
    const line = points.slice(Math.max(0, from - 1));
    line.forEach(({ x, y }, i) => (i ? ctx.lineTo(x * scale, y * scale) : ctx.moveTo(x * scale, y * scale)));
    ctx.lineTo(line.at(-1).x * scale + 0.01, line.at(-1).y * scale);           // of no length at all, nothing would be drawn
    ctx.stroke();
  }

  function setStrokes(next) {
    strokes = next;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    strokes.forEach(stroke => drawStroke(stroke));
    show();
  }

  function show() {
    for (const id of ['eraseBtn', 'eraseBackBtn', 'eraseClearBtn']) $(id).disabled = !strokes.length;
    canvas.hidden = panel !== 'eraser' || !strokes.length;
  }

  peBrush.add({
    isOn: () => panel === 'eraser' && !isWorking,
    size: () => Number($('eraserSize').value),
    start(stroke) {
      if (!strokes.length) {
        Object.assign(canvas, OTPhotoRender.fit(stroke.photo.size.width, stroke.photo.size.height, { longest: MARKS_SIDE }));
        markedOn = keyOf(stroke.photo);
      }
      report('');
      strokes.push(stroke);
      drawStroke(stroke);
      stroke.drawn = stroke.points.length;
      show();
    },
    move(stroke) {
      if (!strokes.includes(stroke)) return;         // taken back with the keyboard
      drawStroke(stroke, stroke.drawn);
      stroke.drawn = stroke.points.length;
    },
    end() {},
  });

  /* ── erasing ── */

  /** Fills every marked place; the photo changes when all of them are ready. */
  async function erase(photo) {
    const { width, height } = canvas, { data } = ctx.getImageData(0, 0, width, height);
    const alpha = Uint8Array.from({ length: width * height }, (_, i) => data[i * 4 + 3]);
    const areas = OTErase.areasOf({ width, height, alpha }, peRender.size), patches = [];
    const signal = progress.start();
    isWorking = true;
    report('');
    OTPhotoUi.passFocus($('eraseBtn'), $('eraserCancel'));
    try {
      for (const [i, area] of areas.entries()) {
        const which = areas.length > 1 ? `Place ${i + 1} of ${areas.length}: ` : '';
        patches.push({ ...area, picture: await OTErase.fill(peRender.pixels, canvas, area, { signal, onProgress: progress.show(which) }) });
      }
      await peUndo.startStroke(photo, 'Magic eraser', { keepsSettings: true });
      try {
        for (const { x, y, side, picture } of patches) {
          peRender.mend({ x, y, width: Math.min(side, peRender.size.width - x), height: Math.min(side, peRender.size.height - y) }, base => {
            base.save();
            base.imageSmoothingQuality = 'high';
            base.globalCompositeOperation = 'source-atop';           // what is transparent stays so
            base.drawImage(picture, x, y, side, side);
            base.restore();
          });
        }
      } finally {
        peUndo.endStroke();
      }
      setStrokes([]);
      peRender.update();
      peState.changed();
      report('✅ Erased. If something is left, paint over it and erase again.', 'ok');
    } catch (e) {
      report(signal.aborted ? 'Cancelled. The photo was not changed.' : e.message, signal.aborted ? '' : 'err');
    } finally {
      OTPhotoRender.release(...patches.map(p => p.picture));
      progress.finish();
      isWorking = false;
    }
  }

  $('eraseBtn').addEventListener('click', async () => {
    await peState.onPhoto(erase);
    OTPhotoUi.passFocus($('eraserCancel'), strokes.length ? $('eraseBtn') : $('eraserSize'));
  });
  $('eraseClearBtn').addEventListener('click', () => {
    setStrokes([]);
    OTPhotoUi.passFocus($('eraseClearBtn'), $('eraserSize'));
  });

  const takeBack = () => setStrokes(strokes.slice(0, -1));
  $('eraseBackBtn').addEventListener('click', () => {
    takeBack();
    OTPhotoUi.passFocus($('eraseBackBtn'), $('eraserSize'));
  });

  // The last mark is the last thing that was done. Before pe-undo.js, which would undo a step of the photo.
  document.addEventListener('keydown', e => {
    if (panel !== 'eraser' || isWorking || !strokes.length || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'z') return;
    if (OTPhotoUi.isTyping(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    takeBack();
  }, true);

  const showSize = () => { $('eraserSizeVal').textContent = `${$('eraserSize').value}% · ${peRender.toPixels(Number($('eraserSize').value))} px`; };
  $('eraserSize').addEventListener('input', showSize);

  let shown = null;

  peState.onChange(photo => {
    showSize();
    if (strokes.length && photo.size && keyOf(photo) !== markedOn) setStrokes([]);
    if (photo === shown) return;
    shown = photo;
    report('');
  });

  return {
    /** The panel that movements on the photo belong to now. */
    use(name) {
      panel = name;
      show();
    },
  };
})();
