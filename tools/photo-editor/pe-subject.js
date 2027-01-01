/* The AI models as the panels use them: how far one is, and finding the subject of a photo. Global peSubject. The
   models themselves are in js/photo-cutout.js and js/photo-erase.js. */
const peSubject = (() => {
  'use strict';

  /** @param parts  { box, bar, text, cancel }: the elements of a panel that show the progress
      @param {function} doing  ({ isSlow }) -> what to say while the model works */
  function progress(parts, doing) {
    const control = OTPhotoUi.progressControl(parts), { bar, text } = parts;
    return {
      /** Shows the progress. -> AbortSignal of its Cancel button */
      start: () => control.start(),
      finish: () => control.finish(''),
      /** which: 'Photo 2 of 5: ' or ''. -> onProgress of OTAi.ask() */
      show: which => ({ stage, done, total, isSlow }) => {
        if (stage === 'download') {
          control.update({ done, total });
          text.textContent = which + 'Loading the AI model…';
        } else {
          bar.removeAttribute('value');              // how long it will take is not known
          text.textContent = which + (stage === 'start' ? 'Starting the AI model…' : doing({ isSlow }));
        }
      },
    };
  }

  return {
    progress,
    finder(parts) {
      const { start, finish, show } = progress(parts, () => 'Finding the subject…');
      return {
        start,
        finish,
        /** The mask for a photo of this size, see pe-backdrop.js. Between start() and finish().
            @param picture  a copy of the photo's pixels, large enough for the network
            @param {string} [which]  'Photo 2 of 5: ' */
        async find(picture, size, signal, which = '') {
          const found = await OTCutout.findSubject(picture, { signal, onProgress: show(which) });
          try {
            return peBackdrop.maskFrom(found, size);
          } finally {
            found.close();
          }
        },
      };
    },
  };
})();
