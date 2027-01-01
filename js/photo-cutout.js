/* ---------- Photo cut-out: what is the subject, and what is background ------------------
   Global OTCutout. Needs photo-ai.js. The work happens in photo-cutout-worker.js.

     const mask = await OTCutout.findSubject(canvas, { signal, onProgress });
     context.globalCompositeOperation = 'destination-in';
     context.drawImage(mask, 0, 0, width, height);
     mask.close(); */
(function (root) {
  'use strict';

  /**
   * @param {HTMLCanvasElement} canvas  the photo; a copy of about 1000 to 2000 pixels is enough
   * @param {{signal?:AbortSignal, onProgress?:function}} [options]  see OTAi.ask()
   * @returns {Promise<ImageBitmap>} square whatever the photo's shape; its alpha says how much of each
   *   pixel stays. Close it after use. Rejects with a message for the user, or with AbortError.
   */
  async function findSubject(canvas, options = {}) {
    const bitmap = await createImageBitmap(canvas);
    return root.OTAi.ask('photo-cutout-worker.js', { bitmap }, [bitmap], { ...options, failed: 'The background could not be removed.' });
  }

  root.OTCutout = Object.freeze({ findSubject });
})(self);
