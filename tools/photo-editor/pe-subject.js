/* Finding the subject of a photo with the AI model, and showing how far it is. Global peSubject. The panels that
   need a subject share this; the model itself is in js/photo-cutout.js. */
const peSubject = (() => {
  'use strict';

  return {
    /** parts = { box, bar, text, cancel }: the elements of a panel that show the progress */
    finder(parts) {
      const progress = OTPhotoUi.progressControl(parts), { bar, text } = parts;

      /** done, total: of the download, in bytes */
      const show = which => ({ stage, done, total }) => {
        if (stage === 'download') {
          progress.update({ done, total });
          text.textContent = which + 'Loading the AI model…';
        } else {
          bar.removeAttribute('value');              // how long it will take is not known
          text.textContent = which + (stage === 'start' ? 'Starting the AI model…' : 'Finding the subject…');
        }
      };

      return {
        /** Shows the progress. -> AbortSignal of its Cancel button */
        start: () => progress.start(),
        finish: () => progress.finish(''),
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
