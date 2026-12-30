/* Page 1 of a PDF as a photo. Global pePdf.

   PDF is not in the table of photo-formats.js: every row there is offered by the Image Converter as well,
   and that converts photos, not documents. The result has the shape of OTPhotoFormats.prepare(). */
const pePdf = (() => {
  'use strict';

  const CDN = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';
  const SCALE = 2;                          // a PDF page has no pixels of its own: 144 per inch

  async function load() {
    await OTPhotoFormats.loadScript(CDN + 'pdf.min.js',
      'sha384-/1qUCSGwTur9vjf/z9lmu/eCUYbpOTgSjmpbMQZ1/CtX2v/WcAIKqRv+U1DUCG6e');
    pdfjsLib.GlobalWorkerOptions.workerSrc = CDN + 'pdf.worker.min.js';
    return pdfjsLib;
  }

  async function prepare(file) {
    OTPhotoFormats.checkFile(file);
    const lib = await load();
    const loading = lib.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false });
    const canvas = document.createElement('canvas');
    try {
      let pdf;
      try {
        pdf = await loading.promise;
      } catch {
        throw new Error('This PDF could not be opened. It may be damaged or protected by a password.');
      }
      const page = await pdf.getPage(1);
      const viewport = page.getViewport({ scale: SCALE });
      const width = Math.floor(viewport.width), height = Math.floor(viewport.height);
      OTPhotoFormats.checkPixels(width, height);
      Object.assign(canvas, { width, height });
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      const png = await OTPhotoRender.encode(canvas, 'image/png');
      return {
        blob: png, width, height, source: 'pdf', finished: false,
        warning: pdf.numPages > 1 ? `This PDF has ${pdf.numPages} pages. Only the first one is opened.` : '',
      };
    } finally {
      OTPhotoRender.release(canvas);
      loading.destroy();
    }
  }

  return {
    label: 'PDF (page 1)',
    accept: '.pdf,application/pdf',
    match: file => file.type === 'application/pdf' || /\.pdf$/i.test(file.name),
    prepare,
  };
})();
