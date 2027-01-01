/* ---------- The AI models that work on photos, each in a worker of its own ---------------
   Global OTAi, for photo-cutout.js and photo-erase.js. Nothing is loaded before the first call.

     const result = await OTAi.ask('photo-cutout-worker.js', { bitmap }, [bitmap], { signal, onProgress, failed }); */
(function (root) {
  'use strict';

  // The workers get the same ?v= as this script, so that a cached old one never meets a new one.
  const [, FOLDER, VERSION] = document.currentScript.src.match(/^(.*\/)[^/]*?(\?.*)?$/);
  // A loaded network needs a lot of memory, but the next photo is much faster while it is there.
  const KEEP_MS = 60_000;

  let current = null, timer = 0;            // { file, worker }: only one network is in memory

  function stop() {
    if (current) current.worker.terminate();
    current = null;
  }

  function workerFor(file) {
    if (current && current.file !== file) stop();
    current = current || { file, worker: new Worker(`${FOLDER}${file}${VERSION || ''}`) };
    return current.worker;
  }

  /**
   * @param {string} file  the worker
   * @param {{signal?:AbortSignal, onProgress?:function, failed:string}} options  one call at a time.
   *   onProgress({ stage, done, total }): stage is 'download' with bytes, then 'start', then 'run'
   *   failed: what to tell the user when the worker itself breaks down
   * @returns {Promise} what the worker found. Rejects with a message for the user, or with the signal's reason
   */
  function ask(file, message, transfer, { signal, onProgress = () => {}, failed }) {
    clearTimeout(timer);
    return new Promise((resolve, reject) => {
      const settle = (done, value, keep) => {
        if (signal) signal.removeEventListener('abort', abort);
        if (keep) timer = setTimeout(stop, KEEP_MS);
        else stop();
        done(value);
      };
      const abort = () => settle(reject, signal.reason);
      if (signal) signal.throwIfAborted();
      if (signal) signal.addEventListener('abort', abort);
      let worker;
      try {
        worker = workerFor(file);
      } catch {
        settle(reject, new Error(failed));
        return;
      }
      worker.onmessage = ({ data }) => {
        if (data.result) settle(resolve, data.result, true);
        else if (data.error) settle(reject, new Error(data.error), true);
        else onProgress(data);
      };
      worker.onerror = e => {
        e.preventDefault();
        settle(reject, new Error(failed + ' The browser may be too old or out of memory.'));
      };
      worker.postMessage(message, transfer);
    });
  }

  root.OTAi = Object.freeze({ ask });
})(self);
