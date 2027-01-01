/* ---------- Fills a hole in a photo ----------------------------------------------------
   The worker of photo-erase.js. In: a square of the photo as RGBA bytes: { image } at the size of the network,
   { sharp } with largeSide pixels when there are more, { marked } with an alpha that says what has to go, and
   { inside } as from squareOf(). Out: { patch, side }, transparent where the photo stays. The model and how it is
   loaded: photo-ai-worker.js. */
'use strict';

importScripts('photo-ai-worker.js' + location.search, 'photo-erase.js' + location.search);

const { SIDE, holeOf, addDetail } = OTErase;

const network = openNetwork(MODELS.erase);

answerWith(async ({ marked, image, sharp, largeSide, inside }) => {
  const size = SIDE * SIDE, { hole, cover } = holeOf(Uint8Array.from({ length: size }, (_, i) => marked[i * 4 + 3]));
  const input = new Float32Array(4 * size);        // red, green, blue from 0 to 1, black in the hole; then the hole
  for (let i = 0; i < size; i++) {
    if (hole[i]) input[3 * size + i] = 1;
    else for (let c = 0; c < 3; c++) input[c * size + i] = image[i * 4 + c] / 255;
  }
  const { output: values } = await network.run({ input: [input, [1, 4, SIDE, SIDE]] }, ['output']);
  for (let i = 0; i < size; i++) {
    if (cover[i] > 0) for (let c = 0; c < 3; c++) image[i * 4 + c] = values[c * size + i] * 255;
    image[i * 4 + 3] = cover[i] * 255;
  }
  const patch = sharp ? addDetail(image, sharp, largeSide, { hole, cover }, inside) : image;
  return { result: { patch, side: sharp ? largeSide : SIDE }, transfer: [patch.buffer] };
});
