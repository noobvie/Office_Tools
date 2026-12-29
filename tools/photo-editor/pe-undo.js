/* Undo for a step that changes the photo on screen as a whole: reset, Remove Background, reading a RAW file
   anew. Global peUndo. */
const peUndo = (() => {
  'use strict';

  let offered = null;              // { photo, look, run }

  /**
   * Runs change() and then offers to take it back. Inside peState.exclusive() only. When change() rejects, it
   * must have left the photo as it was.
   * @returns {Promise<boolean>} false when there was no memory for a copy, so that it cannot be undone
   */
  async function around(photo, message, change) {
    let before = null;
    try {
      await peRender.store();
      before = peState.stateOf(photo);
    } catch { /* the step itself works all the same */ }
    peState.say('');
    await change();
    if (before) offer(photo, message, before);
    return !!before;
  }

  function offer(photo, message, before) {
    const run = () => {
      offered = null;
      peState.exclusive(() => peRender.restore(photo, before)).catch(e => peState.say(e.message, 'err'));
    };
    offered = { photo, look: peState.fingerprint(photo), run };
    peState.notice.offer(message, run);
  }

  // Edits made after the step would be lost by undoing it.
  peState.onChange(photo => {
    if (offered && offered.photo === photo && peState.fingerprint(photo) !== offered.look) peState.notice.clear(offered.run);
  });

  return { around };
})();
