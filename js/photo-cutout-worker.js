/* ---------- Finds the main subject of a photo ------------------------------------------
   The worker of photo-cutout.js. In: { bitmap }. Out: an ImageBitmap whose alpha says how much of each pixel
   stays. The model and how it is loaded: photo-ai-worker.js. */
'use strict';

importScripts('photo-ai-worker.js' + location.search);

const SIDE = 1024;                          // the network takes and gives square pictures of this size
const MIN_SUBJECT = 0.001;                  // less of the photo than this is noise, not a subject

const network = openNetwork(MODELS.subject);

function toInput(ctx, bitmap) {
  ctx.fillStyle = 'white';                  // behind transparent parts, which would be black otherwise
  ctx.fillRect(0, 0, SIDE, SIDE);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, SIDE, SIDE);
  bitmap.close();
  const { data } = ctx.getImageData(0, 0, SIDE, SIDE), size = SIDE * SIDE;
  const input = new Float32Array(3 * size);       // all red values, then green, then blue, from -0.5 to 0.5
  for (let i = 0; i < size; i++) {
    for (let c = 0; c < 3; c++) input[c * size + i] = (data[i * 4 + c] - 128) / 256;
  }
  return input;
}

answerWith(async ({ bitmap }) => {
  const canvas = new OffscreenCanvas(SIDE, SIDE), ctx = canvas.getContext('2d', { willReadFrequently: true });
  // 0 = background to 1 = subject, for each pixel
  const { output: values } = await network.run({ input: [toInput(ctx, bitmap), [1, 3, SIDE, SIDE]] }, ['output']);
  const image = ctx.createImageData(SIDE, SIDE);
  let subject = 0;
  values.forEach((value, i) => {
    image.data[i * 4 + 3] = value * 255;
    if (value > 0.5) subject++;
  });
  if (subject < MIN_SUBJECT * values.length) {
    throw new Error('No clear subject was found, so the photo was not changed. This works best with a person, an animal or an object in front.');
  }
  ctx.putImageData(image, 0, 0);
  const result = canvas.transferToImageBitmap();
  return { result, transfer: [result] };
});
