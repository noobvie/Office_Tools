/* The photo on screen, and what a photo is. Global peState; every other pe-*.js file builds on it.

   A photo is one object:
     id, file, name     the file as it was opened. For a photo of the last visit, see pe-autosave.js, file is empty
                        unless it is a RAW file
     state              'waiting' -> 'opening' -> 'ready', or 'unusable'; 'saving' while its file is made
     error              why it could not be opened or saved, or ''
     prepared           what OTPhotoFormats.prepare() made of the file; brings the untouched photo back
     raw                how a RAW file was asked to be read: { method, exposure }, see OTPhotoFormats.prepare()
     note               what the user should know about the opened file
     sourceFormat       the export format offered first, a key of OTPhotoBatch.OUTPUTS
     transparent        the file itself has transparent parts
     thumb              { blob, edits }: a small copy without settings, texts and shapes, or null. It shows the
                        photo's pixels as they are now when its `edits` is that of the photo
     thumbUrl           object URL of the picture in the list, which has all of them; '' before there is one
     size               { width, height } on screen, once it was there: a small device scales photos down
     stats              OTEnhance.analyse() of the pixels as they are now, or null until needed
     auto               Auto Enhance: { on, strength }, strength in percent
     look               the ready-made mood on it: { id, strength }, see photo-looks.js, or null
     adj                the seven sliders, see OTEnhance.NEUTRAL
     overlays           texts and shapes, oldest first; see pe-overlays.js
     cut                what is shown of the pixels and what is behind them: { mask, back, shadow }, see
                        pe-backdrop.js; null = all of the photo
     sampled            the color picked for Replace Color as [r, g, b], or null
     hasTransparency    something was erased from the pixels
     frame              where the opened photo is in the photo of now, after cropping, turning and resizing: see
                        peGeometry.relative(); null = nothing was moved
     edits              0 = the pixels are those of `prepared`; else a number that changes with every edit of
                        the pixels, and that no other edit ever had
     edited             { blob, width, height }: the changed pixels, stored when the photo left the screen.
                        null when there are none, or when the canvases in pe-render.js are ahead of them
     saved              fingerprint() of what was downloaded last, or ''. Undo does not change what was downloaded
     history            the steps that can be undone, see pe-history.js; null until the file was read
   `auto`, `look`, `adj`, `cut` and each text or shape are replaced and never changed in place: the history keeps them.
   Nothing else on the page remembers anything about a photo, except the canvases of the one on screen. */
const peState = (() => {
  'use strict';

  let photo = null, lastId = 0, lastEdit = 0;
  const listeners = [];

  const neutralSettings = () => ({ auto: { on: false, strength: 100 }, look: null, adj: { ...OTEnhance.NEUTRAL } });

  const noEdits = () => ({
    stats: null, ...neutralSettings(), overlays: [], cut: null, sampled: null, hasTransparency: false,
    frame: null, edits: 0, edited: null,
  });

  const create = file => ({
    id: ++lastId, file, name: file.name, state: 'waiting', error: '',
    prepared: null, raw: { method: 'quick', exposure: 0 }, note: '', sourceFormat: 'jpg', transparent: false, thumb: null, thumbUrl: '', size: null, saved: '', history: null, ...noEdits(),
  });

  /** Tells the panels that something about the photo on screen changed, so that they show it. */
  const changed = () => { if (photo) listeners.forEach(show => show(photo)); };

  /** The photo's settings for OTEnhance.renderBands(). Auto Enhance needs photo.stats. */
  function settingsOf({ stats, auto, look, adj }) {
    const recipe = auto.on && stats ? OTEnhance.autoRecipe(stats) : null;
    return { auto: recipe && OTEnhance.atStrength(recipe, auto.strength / 100), look: OTLooks.settingsOf(look), adj: { ...adj } };
  }

  /** The photo's pixels without settings, texts and shapes, as { blob, width, height }. For the photo on
      screen call peRender.store() first. */
  const pixelsOf = target => target.edited || target.prepared;

  const hasSettings = ({ auto, look, adj }) =>
    (auto.on && auto.strength > 0) || (!!look && look.strength > 0) || !OTEnhance.isNeutral({ adj });

  const isEdited = target => target.edits > 0 || target.overlays.length > 0 || !!target.cut || hasSettings(target);

  /** The same text as long as the photo looks the same. */
  const fingerprint = ({ edits, overlays, auto, look, adj, cut }) =>
    JSON.stringify([edits, overlays, auto.on ? auto.strength : 0, look && look.strength > 0 ? look : null, adj, peBackdrop.printOf(cut)]);

  /** Has the photo transparent parts because of an edit? Only PNG keeps them. */
  const isTransparent = ({ cut, hasTransparency }) => (cut ? cut.back.kind === 'none' : hasTransparency);

  const isSaved = target => target.saved === fingerprint(target);

  /* ── one long job at a time ── */

  let line = Promise.resolve();

  /** Runs a job that replaces pixels after all earlier ones. Meanwhile the controls marked
      data-pe-lock do not react, so that nothing changes under it. */
  function exclusive(job) {
    const result = line.then(async () => {
      const controls = document.querySelectorAll('[data-pe-lock]'), focused = document.activeElement;
      controls.forEach(el => { el.inert = true; });
      try {
        return await job();
      } finally {
        controls.forEach(el => { el.inert = false; });
        // inert takes the keyboard focus away
        if (focused && document.activeElement === document.body) focused.focus({ preventScroll: true });
      }
    });
    line = result.catch(() => {});
    return result;
  }

  /** Resolves when no such job is running. */
  const idle = () => line;

  /** exclusive() for a job that the user asked for on the photo on screen. While it waits, another photo can
      take that place, and an edit must not land there: the job is dropped then. job(photo) */
  function onPhoto(job) {
    const asked = photo;
    return exclusive(async () => { if (asked && asked === photo) await job(asked); });
  }

  /** The line at the bottom of the window, for what can be undone and for hints. */
  const notice = OTPhotoUi.noticeBar({
    box: document.getElementById('peUndo'), text: document.getElementById('peUndoText'),
    undo: document.getElementById('undoBtn'), close: document.getElementById('peUndoClose'),
  });

  /** Shows a message under the toolbar. kind: '', 'ok' or 'err'. */
  function say(message, kind = '') {
    const el = document.getElementById('mainStatus');
    el.textContent = message;
    el.className = 'status-bar ' + kind;
  }

  return {
    get photo() { return photo; },
    select(next) { photo = next; },
    onChange(show) { listeners.push(show); },
    create, changed, settingsOf, pixelsOf, hasSettings, isEdited, isSaved, isTransparent, fingerprint, exclusive, idle, onPhoto, notice, say,
    /** The number for `edits` after the pixels were changed. */
    nextEdit: () => ++lastEdit,
    /** Everything about a photo that an edit, a reset or reading its file anew can change. peRender.restore()
        puts it back. */
    stateOf: target => Object.fromEntries(
      ['size', 'prepared', 'raw', 'note', 'thumb', ...Object.keys(noEdits())].map(key => [key, target[key]])),
    resetSettings: target => Object.assign(target, neutralSettings()),
    resetEdits: target => Object.assign(target, noEdits()),
  };
})();
