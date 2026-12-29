/* ---------- Photo cut-out: what is the subject, and what is background ------------------
   Global OTCutout. The work happens in photo-cutout-worker.js, and nothing is loaded before the first call.

     const mask = await OTCutout.findSubject(canvas, { signal, onProgress });
     context.globalCompositeOperation = 'destination-in';
     context.drawImage(mask, 0, 0, width, height);
     mask.close(); */
(function (root) {
  'use strict';

  // The worker gets the same ?v= as this script, so that a cached old one never meets a new one.
  const WORKER_URL = document.currentScript.src.replace('photo-cutout.js', 'photo-cutout-worker.js');
  // The loaded network needs a lot of memory, but the next photo is much faster while it is there.
  const KEEP_MS = 60_000;

  let worker = null, timer = 0;

  function stop() {
    if (worker) worker.terminate();
    worker = null;
  }

  /**
   * @param {HTMLCanvasElement} canvas  the photo; a copy of about 1000 to 2000 pixels is enough
   * @param {{signal?:AbortSignal, onProgress?:function}} [options]  one call at a time.
   *   onProgress({ stage, done, total }): stage is 'download' with bytes, then 'start', then 'find'
   * @returns {Promise<ImageBitmap>} square whatever the photo's shape; its alpha says how much of each
   *   pixel stays. Close it after use. Rejects with a message for the user, or with AbortError.
   */
  async function findSubject(canvas, { signal, onProgress = () => {} } = {}) {
    clearTimeout(timer);
    const bitmap = await createImageBitmap(canvas);
    if (signal) signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const settle = (done, value, keep) => {
        if (signal) signal.removeEventListener('abort', abort);
        if (keep) timer = setTimeout(stop, KEEP_MS);
        else stop();
        done(value);
      };
      const abort = () => settle(reject, signal.reason);
      if (signal) signal.addEventListener('abort', abort);
      try {
        worker = worker || new Worker(WORKER_URL);
      } catch {
        settle(reject, new Error('This browser cannot remove backgrounds.'));
        return;
      }
      worker.onmessage = ({ data }) => {
        if (data.mask) settle(resolve, data.mask, true);
        else if (data.error) settle(reject, new Error(data.error), true);
        else onProgress(data);
      };
      worker.onerror = e => {
        e.preventDefault();
        settle(reject, new Error('The background could not be removed. The browser may be too old or out of memory.'));
      };
      worker.postMessage({ bitmap }, [bitmap]);
    });
  }

  root.OTCutout = Object.freeze({ findSubject });
})(self);
