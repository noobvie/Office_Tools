/* The Magic eraser panel: what is marked on the photo goes away, and an AI model makes up what was behind it. Or only
   what is marked stays. Things are marked with a tap, by another AI model, or painted over. Global peEraser.

   The marks are in pe-marks.js, the models in js/photo-tap.js and js/photo-erase.js. */
const peEraser = (() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const stage = $('peStage'), dot = $('tapDot');
  const CLICK_PX = 6;

  let panel = '', isWorking = false;
  let way = 'tap';                         // or 'brush'
  let area = null, areaOf = '';            // what the network looked at for the last tap, and in which pixels

  function report(message, kind = '') {
    $('eraserStatus').textContent = message;
    $('eraserStatus').className = 'status-bar ' + kind;
  }

  let doing = () => '';                    // what to say while a model works
  const progress = peSubject.progress({
    box: $('eraserProgress'), bar: $('eraserProgressBar'), text: $('eraserProgressText'), cancel: $('eraserCancel'),
  }, how => doing(how));

  /** -> AbortSignal. Call end() afterwards. */
  function begin(what) {
    doing = what;
    isWorking = true;
    report('');
    return progress.start();
  }

  function end() {
    progress.finish();
    isWorking = false;
  }

  /* ── marking with a tap ── */

  async function mark(photo, point) {
    const key = peMarks.keyOf(photo), signal = begin(() => 'Looking at the photo…');
    dot.style.left = point.x / peRender.size.width * 100 + '%';
    dot.style.top = point.y / peRender.size.height * 100 + '%';
    dot.hidden = false;
    try {
      area = OTTap.areaFor(point, peView.seen(), peRender.size, areaOf === key ? area : null);
      areaOf = key;
      peMarks.addThing(photo, area, await OTTap.find(peRender.pixels, key, area, point, { signal, onProgress: progress.show('') }));
    } catch (e) {
      report(signal.aborted ? '' : e.message, 'err');
    } finally {
      dot.hidden = true;
      end();
    }
  }

  let press = null;                        // where the pointer went down

  stage.addEventListener('pointerdown', e => { if (e.isPrimary) press = { x: e.clientX, y: e.clientY }; });
  stage.addEventListener('click', e => {
    if (panel !== 'eraser' || way !== 'tap' || isWorking || !peState.photo) return;
    if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > CLICK_PX) return;
    const { x, y } = peRender.pointAt(e), { width, height } = peRender.size;
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    report('');
    if (peMarks.dropAt({ x, y })) return;
    isWorking = true;                                // from now on: the job may have to wait for another one
    peState.onPhoto(photo => mark(photo, { x, y })).finally(() => { isWorking = false; });
  });

  for (const [id, by] of [['markSmallerBtn', -1], ['markLargerBtn', 1]]) {
    $(id).addEventListener('click', () => {
      peMarks.resize(by);
      OTPhotoUi.passFocus($(id), $(by < 0 ? 'markLargerBtn' : 'markSmallerBtn'));
    });
  }

  /* ── marking with the brush ── */

  peBrush.add({
    isOn: () => panel === 'eraser' && way === 'brush' && !isWorking,
    size: () => Number($('eraserSize').value),
    start(stroke) {
      report('');
      peMarks.addStroke(stroke.photo, stroke);
    },
    move: peMarks.extend,
    end() {},
  });

  /* ── what the panel shows ── */

  function showWay() {
    const brush = way === 'brush';
    $('eraserSizeRow').hidden = !brush;
    $('eraserHint').textContent = brush ? 'Paint over all of it, with its shadow.'
      : 'Tap things on the photo. Tap one again to let it go. Zoom in first for small things.';
    stage.classList.toggle('pe-paints', brush && panel === 'eraser');
  }

  OTPhotoUi.choice($('eraserWays').children, button => {
    ({ way } = button.dataset);
    report('');
    showWay();
  });

  peMarks.onChange(() => {
    for (const id of ['eraseBtn', 'markKeepBtn', 'eraseBackBtn', 'eraseClearBtn']) $(id).disabled = !peMarks.any;
    for (const [id, by] of [['markSmallerBtn', -1], ['markLargerBtn', 1]]) {
      const can = peMarks.canResize(by);
      $(id).hidden = can === null;
      $(id).disabled = !can;
    }
  });

  const showSize = () => { $('eraserSizeVal').textContent = `${$('eraserSize').value}% · ${peRender.toPixels(Number($('eraserSize').value))} px`; };
  $('eraserSize').addEventListener('input', showSize);

  /* ── erasing ── */

  /** Fills every marked place; the photo changes when all of them are ready. */
  async function erase(photo) {
    const { canvas } = peMarks, { width, height } = canvas, { data } = peMarks.ctx.getImageData(0, 0, width, height);
    const alpha = Uint8Array.from({ length: width * height }, (_, i) => data[i * 4 + 3]);
    const areas = OTErase.areasOf({ width, height, alpha }, peRender.size), patches = [];
    const signal = begin(({ isSlow }) => (isSlow ? 'Erasing… Without a graphics card this can take half a minute.' : 'Erasing…'));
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
      peMarks.clear();
      peRender.update();
      peState.changed();
      report('✅ Erased. If something is left, such as its shadow, mark that and erase again.', 'ok');
    } catch (e) {
      report(signal.aborted ? 'Cancelled. The photo was not changed.' : e.message, signal.aborted ? '' : 'err');
    } finally {
      OTPhotoRender.release(...patches.map(p => p.picture));
      end();
    }
  }

  const control = () => (way === 'brush' ? $('eraserSize') : document.querySelector('#eraserWays .active'));

  $('eraseBtn').addEventListener('click', async () => {
    await peState.onPhoto(erase);
    OTPhotoUi.passFocus($('eraserCancel'), peMarks.any ? $('eraseBtn') : control());
  });
  $('markKeepBtn').addEventListener('click', () => peState.onPhoto(() => {
    const mask = peBackdrop.readMask(peMarks.ctx);
    peMarks.clear();
    document.querySelector('.panel-btn[data-panel=removebg]').click();
    peBackground.keep(mask);
  }));
  $('eraseClearBtn').addEventListener('click', () => {
    peMarks.clear();
    OTPhotoUi.passFocus($('eraseClearBtn'), control());
  });
  $('eraseBackBtn').addEventListener('click', () => {
    peMarks.takeBack();
    OTPhotoUi.passFocus($('eraseBackBtn'), control());
  });

  // The last mark is the last thing that was done. Before pe-undo.js, which would undo a step of the photo.
  document.addEventListener('keydown', e => {
    if (panel !== 'eraser' || isWorking || !peMarks.any || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'z') return;
    if (OTPhotoUi.isTyping(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    peMarks.takeBack();
  }, true);

  let shown = null;

  peState.onChange(photo => {
    showSize();
    if (photo === shown) return;
    shown = photo;
    report('');
  });

  return {
    /** The panel that movements on the photo belong to now. */
    use(name) {
      panel = name;
      peMarks.setShown(name === 'eraser');
      showWay();
    },
  };
})();
