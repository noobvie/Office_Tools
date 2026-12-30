/* ---------- Photo tasks: one line for all pixel work ------------------------------------
   Global OTPhotoTasks, module.exports in node. Needs photo-worker.js.

     const { blob } = await OTPhotoTasks.run('render', { blob, width, height, edits, type, quality }, { signal });

   Tasks run in js/photo-worker.js, or on the page when no worker can be used. Those of the whole page
   wait in one line, so there is never more than one photo's worth of pixels in memory. */
(function (root) {
  'use strict';

  // The worker must have the same ?v= as this script: see photo-worker.js.
  const SCRIPT = typeof document !== 'undefined' && document.currentScript ? document.currentScript.src : '';
  const WORKER_URL = SCRIPT.replace('photo-tasks.js', 'photo-worker.js');

  const cancelled = () => new DOMException('Cancelled', 'AbortError');
  const throwIfCancelled = signal => { if (signal && signal.aborted) throw cancelled(); };

  let worker = null;                        // Promise of a Worker, or of null when the page must do the work

  function startWorker() {
    return new Promise(resolve => {
      let w;
      try {
        if (typeof OffscreenCanvas === 'undefined') throw new Error('no OffscreenCanvas');
        w = new Worker(WORKER_URL);         // throws from file:, and where Worker is missing
      } catch {
        resolve(null);
        return;
      }
      const settle = ok => {
        w.onmessage = w.onerror = null;
        if (!ok) w.terminate();
        resolve(ok ? w : null);
      };
      w.onmessage = e => settle(e.data.ready);
      w.onerror = e => { e.preventDefault(); settle(false); };       // the script is missing or blocked
    });
  }

  function runInWorker(w, task, input, { signal, once }) {
    return new Promise((resolve, reject) => {
      const finish = (settle, value) => {
        w.onmessage = w.onerror = null;
        if (signal) signal.removeEventListener('abort', stop);
        settle(value);
      };
      // A running task cannot be interrupted, so its worker ends with it. The next task starts a new one.
      const abandon = error => { w.terminate(); worker = null; finish(reject, error); };
      const stop = () => abandon(cancelled());
      if (signal) signal.addEventListener('abort', stop);
      w.onmessage = ({ data }) => {
        if (once) { w.terminate(); worker = null; }
        if (data.output) finish(resolve, data.output);
        else finish(reject, Object.assign(new Error(data.error), { code: data.code }));
      };
      w.onerror = e => {
        e.preventDefault();
        abandon(new Error('This photo could not be processed. The browser may be out of memory.'));
      };
      w.postMessage({ task, input }, input.bitmap ? [input.bitmap] : []);
    });
  }

  let line = Promise.resolve();

  /**
   * Runs one task of photo-worker.js after all earlier ones.
   * @param {{signal?:AbortSignal, paint?:function, once?:boolean}} [options]  rejects with AbortError when
   *   cancelled. A function cannot be sent to a worker, so a task with `paint` runs on the page. once: the
   *   worker ends with the task, for one that leaves much memory in use
   */
  function run(task, input, { signal, paint, once } = {}) {
    const result = line.then(async () => {
      throwIfCancelled(signal);
      if (!paint) {
        worker = worker || startWorker();
        const w = await worker;
        throwIfCancelled(signal);
        if (w) return runInWorker(w, task, input, { signal, once });
      }
      return root.OTPhotoRender.tasks[task](input, {
        paint,
        onYield: root.OTPhotoRender.nextTask,
        isCancelled: () => !!signal && signal.aborted,
      });
    });
    line = result.catch(() => {});
    return result;
  }

  const api = Object.freeze({ run });
  root.OTPhotoTasks = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
