/* Wiring: opening files, the parts of the page that appear with a photo, the tool panels, leaving. */
(() => {
  'use strict';

  const $ = id => document.getElementById(id);

  /* ── opening ── */

  $('openFileInput').accept = OTPhotoFormats.accept + ',' + pePdf.accept;
  $('openFormats').textContent = [...OTPhotoFormats.FORMATS, pePdf].map(f => f.label).join(' · ');
  $('openLimits').textContent = OTPhotoFormats.limitsText;
  OTPhotoUi.bindDropZone($('openDrop'), $('openFileInput'), peBatch.add);
  // Anywhere else on the page, or the browser would leave the page and open the file itself.
  OTPhotoUi.bindDrop(document.body, peBatch.add);
  $('addBtn').addEventListener('click', () => $('openFileInput').click());

  /* ── what the page shows ── */

  let hadPhoto = false;

  peBatch.onChange(() => {
    const { photo } = peState;
    // Between two photos the editor stays: hiding it would make the page jump.
    const open = !!photo || !!(peBatch.wanted && $('openDrop').hidden);
    $('openDrop').hidden = open;
    $('topToolbar').hidden = $('editorArea').hidden = !open;
    // The drop zone had the keyboard focus, and is gone. The toolbar takes it as soon as it is not locked.
    if (open && !hadPhoto) peState.exclusive(async () => {}).then(() => OTPhotoUi.passFocus($('openDrop'), $('addBtn')));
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
    let before = null;
    try {
      await peRender.store();
      before = peState.editsOf(photo);
    } catch { /* no memory for a copy: the reset works, but cannot be undone */ }
    try {
      await peRender.reset();
    } catch (e) {
      peState.say('The original photo could not be read again: ' + e.message, 'err');
      return;
    }
    peState.say(edited && before ? '' : '↺ All edits reset.');
    if (!edited || !before) return;
    offered = { photo, run };
    peState.notice.offer(`All edits of ${photo.name} were reset.`, run);

    function run() {
      offered = null;
      peState.exclusive(() => peRender.restore(photo, before)).catch(e => peState.say(e.message, 'err'));
    }
  }

  let offered = null;
  // New edits after a reset would be lost by undoing it.
  peState.onChange(photo => {
    if (offered && offered.photo === photo && peState.isEdited(photo)) peState.notice.clear(offered.run);
  });

  $('resetBtn').addEventListener('click', () => peState.onPhoto(reset));

  /* ── panels ── */

  OTPhotoUi.choice(document.querySelectorAll('.panel-btn'), button => {
    const { panel } = button.dataset;
    document.querySelectorAll('.panel-content').forEach(p => p.classList.toggle('active', p.dataset.panel === panel));
    button.scrollIntoView({ block: 'nearest', inline: 'nearest' });    // on a phone the buttons are a row that scrolls
    peTools.use(panel);
  });

  // The photo stays in view below the site's header, whose height depends on theme and width.
  const header = document.querySelector('.site-header');
  new ResizeObserver(() => document.body.style.setProperty('--header', header.offsetHeight + 'px')).observe(header);

  /* ── leaving ── */

  window.addEventListener('beforeunload', e => {
    if (peBatch.photos.some(p => peState.isEdited(p) && !peState.isSaved(p))) e.preventDefault();
  });

  initThemeToggle('themeToggle');
})();
