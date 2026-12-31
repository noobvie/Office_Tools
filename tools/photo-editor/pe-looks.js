/* The Looks panel: small pictures of the photo on screen in every look, its strength, looks for all photos,
   and the user's own LUT files. Global peLooks. The looks themselves are in js/photo-looks.js. */
const peLooks = (() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const { nextTask } = OTPhotoRender;

  const NONE = '';                         // the first button: no look
  const SHORT_SIDE = 150;                  // pixels of a small picture, on a screen with two pixels per point
  const PAUSE_MS = 120;

  const grid = $('lookGrid'), range = $('lookStrength');
  const isLut = file => /\.cube$/i.test(file.name);

  let open = false;                        // the panel is on screen; without it nothing is drawn

  function report(message, kind = '') {
    $('lookStatus').textContent = message;
    $('lookStatus').className = 'status-bar ' + kind;
  }

  /** Gives the photo on screen a look, or null for none. */
  function set(look) {
    peState.photo.look = look;
    peRender.update();
    peState.changed();
  }

  /* ── the buttons ── */

  const buttons = new Map();               // id of a look -> { button, canvas }

  function makeButton({ id, name }) {
    const button = $('lookItem').content.firstElementChild.cloneNode(true);
    button.querySelector('.look-name').textContent = button.title = name;
    button.addEventListener('click', () => {
      const { look } = peState.photo;
      if ((look ? look.id : NONE) !== id) set(id === NONE ? null : { id, strength: 100 });       // as its picture shows it
    });
    buttons.set(id, { button, canvas: button.querySelector('canvas') });
    grid.append(button);
  }

  function addMissing() {
    for (const look of [{ id: NONE, name: 'No look' }, ...OTLooks.list]) if (!buttons.has(look.id)) makeButton(look);
  }

  /* ── their pictures ── */

  let drawn = null, latest = 0, timer = 0;

  /** What the pictures depend on: everything about the photo but its look, texts and shapes. */
  function wantedNow() {
    const { photo } = peState;
    if (photo.auto.on) peRender.measure();
    const settings = { ...peState.settingsOf(photo), look: null };
    return { photo, edits: photo.edits, prepared: photo.prepared, count: buttons.size, settings, key: OTEnhance.keyOf(settings) };
  }

  const isDrawn = wanted => !!drawn && ['photo', 'edits', 'prepared', 'count', 'key'].every(name => drawn[name] === wanted[name]);

  function drawSoon() {
    if (!open || !peState.photo || isDrawn(wantedNow())) return;
    clearTimeout(timer);
    timer = setTimeout(draw, PAUSE_MS);
  }

  async function draw() {
    if (!open || !peState.photo) return;
    const mine = ++latest, wanted = wantedNow(), { width: fullWidth, height: fullHeight } = peRender.size;
    drawn = wanted;
    const shape = Math.min(3, Math.max(fullWidth, fullHeight) / Math.min(fullWidth, fullHeight));
    const plain = peRender.sample(Math.round(SHORT_SIDE * shape)), { width, height } = plain;
    const settings = OTEnhance.atScale(wanted.settings, width / fullWidth);
    for (const [id, { canvas }] of buttons) {
      const picture = new ImageData(new Uint8ClampedArray(plain.data), width, height);
      OTEnhance.render(picture.data, width, height, { ...settings, look: OTLooks.settingsOf(id === NONE ? null : { id, strength: 100 }) });
      Object.assign(canvas, { width, height });
      canvas.getContext('2d').putImageData(picture, 0, 0);
      await nextTask();
      if (mine !== latest) return;         // the photo changed: the next round draws all of them again
    }
  }

  /* ── strength, all photos ── */

  range.addEventListener('input', () => set({ ...peState.photo.look, strength: Number(range.value) }));
  range.addEventListener('change', peRender.finishSoon);
  OTPhotoUi.holdToCompare($('lookCompare'), $('peOriginal'), peRender.compare);

  $('lookAllBtn').addEventListener('click', () => {
    const { look } = peState.photo, all = `all ${peBatch.usable().length} photos`;
    peBatch.setForAll('look', () => look && { ...look },
      look ? `The look “${OTLooks.nameOf(look.id)}” is on ${all}.` : `The looks were removed from ${all}.`);
    if (!look) OTPhotoUi.passFocus($('lookAllBtn'), peState.notice.undo);        // it has nothing left to do, and is disabled
  });

  peState.onChange(photo => {
    const { look } = photo, chosen = look ? look.id : NONE;
    if (buttons.size <= OTLooks.list.length) addMissing();           // a photo of the last visit brought its own
    for (const [id, { button }] of buttons) button.setAttribute('aria-pressed', id === chosen);
    range.disabled = !look;
    range.value = look ? look.strength : 100;
    $('lookStrengthValue').textContent = look ? look.strength + '%' : '';
    $('lookCompare').disabled = !peState.hasSettings(photo);
    $('lookAllBtn').textContent = look ? 'Use this look for all photos' : 'Remove the look from all photos';
    $('lookAllBtn').disabled = !look && !peBatch.usable().some(p => p.look);
    drawSoon();
  });

  /* ── LUT files ── */

  /** Adds the user's LUT files. A single one is put on the photo at once. */
  async function importFiles(files) {
    const added = [], problems = [];
    report('Reading…');
    for (const file of files) {
      try {
        if (file.size > OTLut.MAX_FILE_BYTES) throw new Error('This file is too large for a LUT.');
        added.push(OTLooks.add(file.name.replace(/\.cube$/i, ''), OTLut.parseCube(await file.text())));
      } catch (e) {
        problems.push(`${file.name}: ${e.message}`);
      }
    }
    addMissing();
    const done = added.length && (added.length === 1 ? `“${OTLooks.nameOf(added[0])}” was added.` : `${added.length} LUTs were added.`);
    const message = [done, ...problems].filter(Boolean).join(' ');
    report(message, problems.length ? 'err' : 'ok');
    if (!peState.photo) {                  // the panel comes with the first photo
      peState.say(message + (done ? ' You find it under Looks.' : ''), problems.length ? 'err' : 'ok');
      return;
    }
    await peState.onPhoto(async () => {
      if (!open) document.querySelector('.panel-btn[data-panel=looks]').click();
      if (added.length === 1) set({ id: added[0], strength: 100 });
      else peState.changed();              // draws the new pictures
      if (added.length) buttons.get(added[0]).button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }

  $('lutBtn').addEventListener('click', () => $('lutInput').click());
  $('lutInput').addEventListener('change', () => {
    const files = [...$('lutInput').files];
    $('lutInput').value = '';              // so that the same file can be chosen again
    if (files.length) importFiles(files);
  });

  addMissing();

  return {
    /** The panel came on screen, or left it. */
    show(on) {
      open = on;
      drawSoon();
    },
    /** Takes the LUTs out of files that were dropped on the page -> the other files. */
    take(files) {
      const luts = files.filter(isLut);
      if (luts.length) importFiles(luts);
      return files.filter(file => !isLut(file));
    },
  };
})();
