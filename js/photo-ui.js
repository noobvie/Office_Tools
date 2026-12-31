/* ---------- Photo controls that more than one page uses --------------------------------
   Global OTPhotoUi. Every function binds behaviour to elements it is given; no page ids and no
   markup in here. The functions that only make text also work in node (module.exports).

     OTPhotoUi.bindDropZone(zone, input, files => add(files));
     const strength = OTPhotoUi.strengthControl({ toggle, range, output }, value => redraw(value));
     const progress = OTPhotoUi.progressControl({ box, bar, text, cancel });
     OTPhotoUi.holdToCompare(button, label, showOriginal => draw(showOriginal));
     const notice = OTPhotoUi.noticeBar({ box, text, undo, close });
     notice.offer('Removed a.jpg.', () => putBack());
     progress.finish(OTPhotoUi.describeRun({ done: 8, total: 10, failed: 2, verb: 'converted' })); */
(function (root) {
  'use strict';

  /** Moves the keyboard focus on when `from`, which had it, was hidden or disabled. Someone who is
      somewhere else by now stays there. */
  function passFocus(from, to) {
    if (document.activeElement === from || document.activeElement === document.body) to.focus({ preventScroll: true });
  }

  /** Is this a field for typing? It has an undo, a paste and keys of its own. */
  const isTyping = el => el.isContentEditable || el.matches('textarea, input:not([type=range], [type=checkbox], [type=color], [type=file])');

  /** Calls onFiles(File[]) for files dropped on `target`. The innermost target takes them. */
  function bindDrop(target, onFiles) {
    target.addEventListener('dragover', e => {
      if (!e.dataTransfer.types.includes('Files')) return;  // for example selected text on its way to a field
      e.preventDefault();
      e.stopPropagation();
      target.classList.add('dragover');
    });
    target.addEventListener('dragleave', () => target.classList.remove('dragover'));
    target.addEventListener('drop', e => {
      target.classList.remove('dragover');
      const files = Array.from(e.dataTransfer.files);
      if (!files.length) return;
      e.preventDefault();
      e.stopPropagation();
      onFiles(files);
    });
  }

  /**
   * Click, Enter, Space or drop on `zone`, or a pick in `input`, calls onFiles(File[]).
   * The input is emptied afterwards, so the same file can be added again after it was removed.
   */
  function bindDropZone(zone, input, onFiles) {
    zone.tabIndex = 0;
    zone.setAttribute('role', 'button');
    zone.addEventListener('click', e => { if (e.target !== input) input.click(); });   // the input's own click bubbles up here
    zone.addEventListener('keydown', e => {
      if (e.target !== zone || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();                                   // Space would scroll the page
      input.click();
    });
    bindDrop(zone, onFiles);
    input.addEventListener('change', () => {
      if (input.files.length) onFiles(Array.from(input.files));
      setTimeout(() => { input.value = ''; });              // later, so that other change listeners still see the files
    });
  }

  /** Calls show(true) while `button` is held with a pointer, Space or Enter, and show(false) after.
      `label` lies on the photo and says that this is the original. */
  function holdToCompare(button, label, show) {
    let held = false;
    const set = on => {
      if (on === held) return;
      held = on;
      label.hidden = !on;
      show(on);
    };
    button.style.touchAction = 'none';                      // a long press must not start scrolling
    button.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      button.setPointerCapture(e.pointerId);                // the release counts wherever the finger ends up
      set(true);
    });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) {
      button.addEventListener(type, () => set(false));
    }
    button.addEventListener('contextmenu', e => e.preventDefault());                   // long press on a phone
    const isKey = e => e.key === ' ' || e.key === 'Enter';
    button.addEventListener('keydown', e => { if (isKey(e)) { e.preventDefault(); set(true); } });
    button.addEventListener('keyup', e => { if (isKey(e)) set(false); });
  }

  /**
   * Auto Enhance's on/off and strength.
   * @param {{toggle:HTMLInputElement, range:HTMLInputElement, output:HTMLElement}} elements
   * @param {function} onChange  gets { on, strength } after the user changed something; strength in percent
   * @returns {{value:{on,strength}, set:function}} set() shows a value without calling onChange
   */
  function strengthControl({ toggle, range, output }, onChange) {
    const read = () => ({ on: toggle.checked, strength: Number(range.value) });
    const paint = () => {
      output.textContent = range.value + '%';
      range.disabled = toggle.disabled || !toggle.checked;
    };
    for (const el of [toggle, range]) el.addEventListener('input', () => { paint(); onChange(read()); });
    paint();
    return {
      get value() { return read(); },
      set({ on, strength }) {
        toggle.checked = on;
        range.value = strength;
        paint();
      },
    };
  }

  const SETTLE_MS = 400;

  /**
   * How RAW photos are read, and the exposure for the method that develops them. Reading takes seconds, so
   * onChange waits until the slider is released and rests.
   * @param {{method:HTMLSelectElement, exposure:HTMLInputElement, output:HTMLElement, row:HTMLElement}} elements
   *   row holds the slider and is hidden while it has no effect
   * @param {{id:string, label:string}[]} methods  of the format, see photo-formats.js
   * @param {function} onChange  gets { method, exposure }, exposure in EV
   * @returns {{value:{method,exposure}, set:function}} set() shows a value without calling onChange
   */
  function developControl({ method, exposure, output, row }, methods, onChange) {
    let timer = 0;
    const read = () => ({ method: method.value, exposure: Number(exposure.value) });
    const paint = () => {
      row.hidden = method.value !== 'develop';
      const ev = Number(exposure.value);
      output.textContent = `${ev > 0 ? '+' : ev < 0 ? '−' : ''}${Math.abs(ev)} EV`;
    };
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(() => onChange(read()), SETTLE_MS);
    };
    method.append(...methods.map(({ id, label }) => new Option(label, id)));
    exposure.addEventListener('input', paint);
    exposure.addEventListener('change', later);
    method.addEventListener('change', () => { paint(); later(); });
    paint();
    return {
      get value() { return read(); },
      set(value) {
        method.value = value.method;
        exposure.value = value.exposure;
        paint();
      },
    };
  }

  /** Buttons of which one is chosen, like tabs. aria-pressed tells which. onChoose(button) is optional. */
  function choice(buttons, onChoose = () => {}) {
    const choose = chosen => {
      for (const b of buttons) {
        b.classList.toggle('active', b === chosen);
        b.setAttribute('aria-pressed', b === chosen);
      }
    };
    choose([...buttons].find(b => b.classList.contains('active')));
    for (const b of buttons) b.addEventListener('click', () => { choose(b); onChoose(b); });
  }

  const NOTICE_MS = 6000;

  /**
   * One line at the bottom of the window: what was just done, with Undo, or a short hint.
   * `text` should be an aria-live region.
   * @returns {{offer:function, say:function, clear:function, undo:HTMLElement}}
   *   offer(message, run, expire) stays until it is used, closed or replaced by the next offer. run()
   *   takes the action back; expire() is called instead when that is no longer possible.
   *   say(message) shows a hint for a few seconds, and then the offer again. undo is the button.
   *   clear(run) withdraws the offer: any, or only the one with this run.
   */
  function noticeBar({ box, text, undo, close }) {
    let offered = null, hint = '', timer = 0;

    function paint() {
      const message = hint || (offered ? offered.message : '');
      box.hidden = !message;
      if (text.textContent !== message) text.textContent = message;     // set again, it would be read out again
      undo.hidden = !!hint || !offered;
    }
    function setHint(message) {
      clearTimeout(timer);
      hint = message;
      if (message) timer = setTimeout(() => setHint(''), NOTICE_MS);
      paint();
    }
    function replace(next) {
      const before = offered;
      offered = next;
      setHint('');
      if (before) before.expire();
    }

    undo.addEventListener('click', () => {
      const { run } = offered;
      offered = null;
      paint();
      run();
    });
    close.addEventListener('click', () => (hint ? setHint('') : replace(null)));
    return {
      undo,
      offer(message, run, expire = () => {}) { replace({ message, run, expire }); },
      say: setHint,
      clear(run) { if (offered && (!run || offered.run === run)) replace(null); },
    };
  }

  /**
   * Takes photos out of `list`, in place, and offers to put them back where they were.
   * @param {{nameOf:function, onBack:function, onGone:function}} host  onBack() after they are back,
   *   onGone(photo) for each one that can no longer come back
   */
  function removeWithUndo(notice, list, removed, { nameOf, onBack, onGone }) {
    const before = [...list], keep = photos => list.splice(0, list.length, ...photos);
    keep(before.filter(p => !removed.includes(p)));
    notice.offer(`Removed ${removed.length === 1 ? nameOf(removed[0]) : plural(removed.length)}.`, () => {
      const later = list.filter(p => !before.includes(p));
      keep([...before.filter(p => list.includes(p) || removed.includes(p)), ...later]);
      onBack();
    }, () => removed.filter(p => !list.includes(p)).forEach(onGone));
  }

  /**
   * "3 of 10" with a bar and a Cancel button. `text` should be an aria-live region.
   * @returns {{start:function, update:function, finish:function}}
   *   start() -> AbortSignal, aborted by the button. update({ done, total, item }) fits
   *   OTPhotoBatch.runQueue's onProgress. finish(message) hides bar and button and leaves the message.
   */
  function progressControl({ box, bar, text, cancel }) {
    let controller = null;
    cancel.addEventListener('click', () => {
      cancel.disabled = true;
      controller.abort();
    });
    return {
      start() {
        controller = new AbortController();
        box.hidden = bar.hidden = cancel.hidden = false;
        cancel.disabled = false;
        bar.value = 0;
        text.textContent = '';
        return controller.signal;
      },
      update({ done, total, item }) {
        bar.max = total;
        bar.value = done;
        if (item) text.textContent = `${done + 1} of ${total}`;
      },
      finish(message) {
        bar.hidden = cancel.hidden = true;
        if (text.textContent !== message) text.textContent = message;   // set again, it would be read out again
        box.hidden = !message;
      },
    };
  }

  /** What a photo in a list is doing. A page adds the states that only it has. */
  const STATES = Object.freeze({
    waiting: 'Waiting', opening: 'Opening…', ready: 'Ready', done: '✓ Done', failed: '✗ Failed',
  });

  const parts = (...list) => list.filter(Boolean).join(', ');
  const plural = n => `${n} ${n === 1 ? 'photo' : 'photos'}`;
  const unopenedText = n => n > 0 && `${n} could not be opened`;

  /**
   * How far the photos of a list are: "All 10 photos converted." or "7 of 10 photos converted,
   * 1 failed, 1 could not be opened."
   * @param {{done:number, total:number, verb:string, failed?:number, unopened?:number}} counts
   *   total counts every photo in the list, so the numbers add up whatever the last run had to do
   */
  function describeRun({ done, total, verb, failed = 0, unopened = 0 }) {
    const main = done < total ? `${done} of ${plural(total)} ${verb}` : total > 1 ? `All ${plural(total)} ${verb}` : `Photo ${verb}`;
    return parts(main, failed > 0 && `${failed} failed`, unopenedText(unopened)) + '.';
  }

  /** "9 photos, 1 could not be opened". total counts both. */
  const describeCount = (total, unopened = 0) => parts(plural(total - unopened), unopenedText(unopened));

  const NOTES = {
    flat: 'Nothing to improve in this picture',
    good: 'Already well exposed: light sharpening only',
    'low-key': 'dark scene, handled gently',
    'high-key': 'bright scene, handled gently',
    toned: 'tint kept',
    'coloured-light': 'colored light kept',
    brightened: 'brightened',
    darkened: 'darkened',
    contrast: 'more contrast',
    'white-balance': 'color cast reduced',
    saturation: 'slightly stronger colors',
  };

  const SCENES = ['low-key', 'high-key', 'toned', 'coloured-light'];   // why the change was held back

  /** The notes of OTEnhance.autoRecipe() as a short line: "Brightened, more contrast (tint kept)". */
  function describeRecipe(recipe) {
    const notes = recipe ? recipe.notes : [];
    const only = notes.find(n => n === 'flat' || n === 'good');
    if (only) return NOTES[only];
    const words = list => list.map(n => NOTES[n]).filter(Boolean).join(', ');
    const isScene = n => SCENES.includes(n);
    const changes = words(notes.filter(n => !isScene(n))), scene = words(notes.filter(isScene));
    const line = changes && scene ? `${changes} (${scene})` : changes || scene;
    return line.charAt(0).toUpperCase() + line.slice(1);
  }

  const api = Object.freeze({
    passFocus, isTyping, bindDrop, bindDropZone, holdToCompare, strengthControl, developControl, choice, noticeBar, removeWithUndo, progressControl,
    STATES, describeRun, describeCount, describeRecipe,
  });
  root.OTPhotoUi = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
