/* Undo and redo for the photo on screen: the two buttons below it, Ctrl+Z and Ctrl+Y. Global peUndo.

   Each photo has its own history (pe-history.js). Changes of settings, texts and shapes become a step by
   themselves, because peState.changed() tells of each. A step that changes pixels is announced before, so that
   there is a way back: around() for the whole photo, startStroke() and endStroke() for a brush. */
const peUndo = (() => {
  'use strict';

  // Of all photos together. One 45-megapixel photo as a PNG has 50 to 100 MB.
  const MAX_BYTES = 256e6;

  const back = document.getElementById('stepBackBtn'), forward = document.getElementById('stepForwardBtn');

  let working = false;             // a step that changes pixels, or undo itself: what is seen now is not a step
  let stroke = null;               // { photo, label, tiles, kept } while a brush is on the photo
  let offered = null;              // { photo, state, run }: the message that offers to take back `state`
  let gesture = 0, gestures = 0;   // number of the pointer press that is going on; how many there were

  addEventListener('pointerdown', () => { gesture = ++gestures; }, true);
  for (const type of ['pointerup', 'pointercancel']) addEventListener(type, () => { setTimeout(() => { gesture = 0; }); }, true);

  /* ── the history of a photo ── */

  function stateNow(photo) {
    return { data: { ...peState.stateOf(photo), overlays: [...photo.overlays] }, print: peState.fingerprint(photo) };
  }

  const NO_COPY = 'This step cannot be undone: there was not enough memory for a copy of the photo.';

  const current = ({ history }) => history.states[history.at];

  /** Starts a new history: for a photo that was just read, or when there is no way back. */
  function begin(photo) {
    photo.history = peHistory.create(stateNow(photo));
  }

  function forget(photo) {
    begin(photo);
    peState.say(NO_COPY);
  }

  /** Makes a step of what changed since the last one. Without a change it only brings up to date what is not
      visible, such as the stored pixels.
      @param {{label?:string, tiles?:object, merge?:boolean}} [step]  label is needed for changed pixels.
        merge: it may go on with the last step */
  function record(photo, { label = '', tiles = null, merge = false } = {}) {
    if (!photo.history) return;                      // it is still being read
    const before = current(photo), now = stateNow(photo);
    if (peHistory.isSame(before, now)) {
      before.data = now.data;
      return;
    }
    if (!label && !peHistory.samePixels(before, now)) {
      begin(photo);                                  // changed without notice, so there is nothing to go back to
      return;
    }
    const found = peHistory.describe(before, now);
    const isNew = peHistory.add(photo.history, {
      ...now, tiles, label: label || found.label, kind: merge && !label ? found.kind : '', gesture, time: performance.now(),
    });
    if (isNew) saveMemory(photo);
  }

  /** Leaves out the oldest steps while there is too much to keep, those of the photo at hand last. */
  function saveMemory(photo) {
    const photos = [...peBatch.photos.filter(p => p !== photo && p.history), photo];
    let total = photos.reduce((sum, p) => sum + peHistory.bytes(p.history), 0);
    for (const { history } of photos) {
      while (total > MAX_BYTES) {
        const before = peHistory.bytes(history);
        if (!peHistory.drop(history)) break;
        total += peHistory.bytes(history) - before;
      }
    }
  }

  /** The last step was taken back by other means: goes back in the history too. */
  function takenBack(photo) {
    const { history } = photo;
    if (!history) return;
    const now = stateNow(photo), previous = history.states[history.at - 1];
    if (!peHistory.isSame(current(photo), now) && previous && peHistory.isSame(previous, now)) history.at--;
    record(photo);
  }

  /* ── steps that change pixels ── */

  /**
   * Runs change(), which may replace all pixels of the photo on screen, as one step. Inside peState.exclusive()
   * only. When change() rejects, it should have left the photo as it was.
   * @param {string} [message]  shown together with Undo, for a step that takes much away
   * @returns {Promise<boolean>} false when there was no memory for a copy, so that it cannot be undone
   */
  async function around(photo, label, change, message = '') {
    let kept = true;
    working = true;
    try {
      try {
        await peRender.store();
      } catch {
        kept = false;                                // the step itself works all the same
      }
      record(photo);
      peState.say('');
      await change();
    } finally {
      working = false;
      if (kept) record(photo, { label });
      else forget(photo);
      show();
    }
    if (kept && message) offer(photo, message);
    return kept;
  }

  /** Before a brush touches the photo on screen, and before peRender.applySettings(). Inside
      peState.exclusive() only. keepsSettings: applySettings() will not be called */
  async function startStroke(photo, label, { keepsSettings = false } = {}) {
    endStroke();
    const mine = stroke = { photo, label, tiles: null, kept: true };
    if (!keepsSettings && (photo.auto.on || peState.hasSettings(photo))) {
      // They become part of all pixels, not only of those under the brush.
      try {
        if (await peRender.store()) peState.say('');
      } catch {
        mine.kept = false;
      }
      record(photo);
    } else {
      record(photo);
      mine.tiles = peRender.keepTiles();
    }
  }

  /** After the last edit of a stroke. The photo may be off the screen by now. */
  function endStroke() {
    if (!stroke) return;
    const { photo, label, tiles, kept } = stroke;
    stroke = null;
    peRender.dropTiles();
    if (kept) record(photo, { label, tiles });
    else forget(photo);
    show();
  }

  /* ── undo and redo ── */

  /** Goes one step back (-1) or forward (1). Inside peState.exclusive() only. */
  async function move(photo, by) {
    record(photo);
    const { history } = photo, from = current(photo), to = history.states[history.at + by];
    if (!to) return;
    const other = !peHistory.samePixels(from, to), { tiles, label } = by < 0 ? from : to;
    const visible = photo === peState.photo;
    if (tiles && !(visible && peTiles.fits(tiles, peRender.size))) {
      begin(photo);                                  // opened again at another size, to save memory
      show();
      throw new Error('This step cannot be undone any more, because the photo was made smaller to save memory.');
    }
    working = true;
    try {
      if (other && !tiles && visible) {
        await peRender.store();                      // for the way back
        record(photo);
      }
      await peRender.restore(photo, { ...to.data, overlays: [...to.data.overlays] }, tiles);
      history.at += by;
      to.kind = '';                                  // the next change is a step of its own
      peState.say(`${by < 0 ? 'Undone' : 'Done again'}: ${label}.`);
    } finally {
      working = false;
      show();
    }
  }

  /** Shows a message with an Undo that takes back the last steps of the photo on screen. */
  function offer(photo, message, steps = 1) {
    const state = current(photo);
    const run = () => {
      offered = null;
      peState.exclusive(async () => {
        if (current(photo) !== state) return;
        for (let i = 0; i < steps; i++) await move(photo, -1);
      }).catch(e => peState.say(e.message, 'err'));
    };
    offered = { photo, state, run };
    peState.notice.offer(message, run);
  }

  /** One step back, as part of another job. -> what was undone, or '' */
  async function stepBack(photo) {
    const label = peHistory.undoLabel(photo.history);
    await move(photo, -1);
    return label;
  }

  async function step(by) {
    try {
      await peState.onPhoto(async photo => { if (!stroke) await move(photo, by); });
    } catch (e) {
      peState.say(e.message, 'err');
    }
  }

  /* ── the page ── */

  const isMac = /Mac|iP/.test(navigator.platform);
  const KEYS = isMac ? { undo: '⌘Z', redo: '⇧⌘Z' } : { undo: 'Ctrl+Z', redo: 'Ctrl+Y' };

  function show() {
    const { photo } = peState, history = photo && photo.history;
    const undo = history ? peHistory.undoLabel(history) : '', redo = history ? peHistory.redoLabel(history) : '';
    back.disabled = !undo;
    forward.disabled = !redo;
    back.title = undo ? `Undo: ${undo} (${KEYS.undo})` : 'Nothing to undo';
    forward.title = redo ? `Redo: ${redo} (${KEYS.redo})` : 'Nothing to redo';
    // Another step came after it, or it was taken back.
    if (offered && current(offered.photo) !== offered.state) {
      const { run } = offered;
      offered = null;
      peState.notice.clear(run);
    }
  }

  for (const [button, by, other] of [[back, -1, forward], [forward, 1, back]]) {
    button.addEventListener('click', async () => {
      await step(by);
      if (button.disabled) OTPhotoUi.passFocus(button, other);
    });
  }

  document.addEventListener('keydown', e => {
    if (!(isMac ? e.metaKey : e.ctrlKey) || e.altKey || !peState.photo || OTPhotoUi.isTyping(e.target)) return;
    const key = e.key.toLowerCase(), redo = key === 'y' || (key === 'z' && e.shiftKey);
    if (!redo && key !== 'z') return;
    e.preventDefault();
    step(redo ? 1 : -1);
  });

  peState.onChange(photo => {
    if (!working && !stroke) record(photo, { merge: true });
    show();
  });

  return { begin, record, takenBack, around, offer, back: stepBack, startStroke, endStroke };
})();
