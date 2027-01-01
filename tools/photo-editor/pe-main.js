/* Wiring: opening files, the parts of the page that appear with a photo, the tool panels, leaving. */
(() => {
  'use strict';

  const $ = id => document.getElementById(id);

  /* ── opening ── */

  /** Files that were dropped: photos, and LUTs for the Looks panel. */
  function addDropped(files) {
    const photos = peLooks.take(files);
    if (photos.length) peBatch.add(photos);
  }

  /** A picture that another program copied has no name of its own. */
  let pasted = 0;
  const named = file => (/^image\.\w+$/i.test(file.name) ? new File([file], file.name.replace(/^image/i, `pasted-${++pasted}`), { type: file.type }) : file);

  // One that is pasted is what the user wants to work on now, so it is shown.
  document.addEventListener('paste', e => {
    const files = [...e.clipboardData.files];
    if (!files.length || OTPhotoUi.isTyping(e.target)) return;       // text goes where the cursor is
    e.preventDefault();
    const photos = peLooks.take(files.map(named));
    if (!photos.length) return;
    peCrop.finish();
    peBatch.show(peBatch.add(photos)[0]);
  });

  $('openFileInput').accept = OTPhotoFormats.accept + ',' + pePdf.accept;
  $('openFormats').textContent = [...OTPhotoFormats.FORMATS, pePdf].map(f => f.label).join(' · ');
  $('openLimits').textContent = OTPhotoFormats.limitsText;
  OTPhotoUi.bindDropZone($('openDrop'), $('openFileInput'), addDropped);
  // Anywhere else on the page, or the browser would leave the page and open the file itself.
  OTPhotoUi.bindDrop(document.body, addDropped);
  $('addBtn').addEventListener('click', () => $('openFileInput').click());

  /* ── what the page shows ── */

  /** The tools are the bar at the bottom of a narrow window. */
  const isPhone = () => getComputedStyle(document.querySelector('.pe-tools')).position === 'fixed';
  const toPhoto = () => $('editorArea').scrollIntoView();

  let hadPhoto = false;

  peBatch.onChange(() => {
    const { photo } = peState;
    // Between two photos the editor stays: hiding it would make the page jump.
    const open = !!photo || !!(peBatch.wanted && $('openDrop').hidden);
    $('openDrop').hidden = open;
    $('topToolbar').hidden = $('editorArea').hidden = !open;
    // The drop zone had the keyboard focus, and is gone. The toolbar takes it as soon as it is not locked.
    if (open && !hadPhoto) {
      peState.exclusive(async () => {}).then(() => OTPhotoUi.passFocus($('openDrop'), $('addBtn')));
      if (isPhone()) requestAnimationFrame(toPhoto);
    }
    hadPhoto = open;
    const shown = photo || peBatch.wanted, size = shown && (shown.size || shown.prepared);
    if (!size) return;
    $('fmtBanner').textContent = shown.note;
    $('fmtBanner').hidden = !shown.note;
    $('canvasDims').textContent = `${size.width} × ${size.height} px`;
    $('resetBtn').textContent = peBatch.photos.length > 1 ? '↺ Reset this photo' : '↺ Reset all edits';
  });

  /** Back to the photo as it was opened, with one step back. */
  async function reset(photo) {
    const edited = peState.isEdited(photo);
    try {
      const undoable = edited && await peUndo.around(photo, 'Reset', peRender.reset, `All edits of ${photo.name} were reset.`);
      if (!undoable) peState.say('↺ All edits reset.');
    } catch (e) {
      peState.say('The original photo could not be read again: ' + e.message, 'err');
    }
  }

  $('resetBtn').addEventListener('click', () => peState.onPhoto(reset));

  /* ── panels ── */

  OTPhotoUi.choice(document.querySelectorAll('.panel-btn'), button => {
    const { panel } = button.dataset;
    document.querySelectorAll('.panel-content').forEach(p => p.classList.toggle('active', p.dataset.panel === panel));
    // On a phone the buttons are a row that scrolls. A column must not move the page: the click can come from the photo.
    if (button.parentElement.scrollWidth > button.parentElement.clientWidth) button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    peCrop.show(panel === 'crop');                   // first: a crop that is not applied yet is, before anything else
    peTools.use(panel);
    peBackground.use(panel);
    peObjects.use(panel);
    peEraser.use(panel);
    peGoals.show(panel === 'goals');
    peLooks.show(panel === 'looks');
    peCompare.use(panel);
  });

  // On a phone, a tool shows its panel, right below the photo. Only when the user chose it there: a text that was
  // touched on the photo opens its panel as well, and must not move.
  document.querySelector('.panel-list').addEventListener('click', e => { if (e.isTrusted && isPhone()) toPhoto(); });

  // The photo stays in view below the site's header, whose height depends on theme and width.
  const header = document.querySelector('.site-header');
  new ResizeObserver(() => document.body.style.setProperty('--header', header.offsetHeight + 'px')).observe(header);

  /* ── leaving ── */

  window.addEventListener('beforeunload', e => {
    if (peBatch.photos.some(p => peState.isEdited(p) && !peState.isSaved(p) && !peAutosave.has(p))) e.preventDefault();
  });

  initThemeToggle('themeToggle');
})();
