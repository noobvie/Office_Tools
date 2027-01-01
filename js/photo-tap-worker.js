/* ---------- Finds the thing at a place of a photo ---------------------------------------
   The worker of photo-tap.js. In: { rgba, key, point }, see find() there. Out: { choices, best }. Looking at a picture
   takes most of the time and is done once for each key. The model and how it is loaded: photo-ai-worker.js. */
'use strict';

importScripts('photo-ai-worker.js' + location.search, 'photo-tap.js' + location.search);

const { SIDE, lightOf, choicesFrom } = OTTap;
const MEAN = [0.485, 0.456, 0.406], SPREAD = [0.229, 0.224, 0.225];        // of the pictures it was trained with
const SEEN = {                                       // what the first network tells the second one
  'image_embeddings.0': [1, 32, 256, 256], 'image_embeddings.1': [1, 64, 128, 128], 'image_embeddings.2': [1, 256, 64, 64],
};

const network = openNetwork(MODELS.tap);
let last = { key: '', seen: null, light: null };

async function look(rgba) {
  const size = SIDE * SIDE, input = new Float32Array(3 * size);
  for (let i = 0; i < size; i++) for (let c = 0; c < 3; c++) input[c * size + i] = (rgba[i * 4 + c] / 255 - MEAN[c]) / SPREAD[c];
  const values = await network.run({ pixel_values: [input, [1, 3, SIDE, SIDE]] }, Object.keys(SEEN));
  return Object.fromEntries(Object.entries(SEEN).map(([name, shape]) => [name, [values[name], shape]]));
}

answerWith(async ({ rgba, key, point }) => {
  if (last.key !== key) last = { key, seen: await look(rgba), light: lightOf(rgba) };
  const { iou_scores: scores, pred_masks: masks } = await network.run({
    input_points: [Float32Array.of(point.x * SIDE, point.y * SIDE), [1, 1, 1, 2]],
    input_labels: [BigInt64Array.of(1n), [1, 1, 1]],
    input_boxes: [new Float32Array(0), [1, 0, 4]],
    ...last.seen,
  }, ['iou_scores', 'pred_masks'], 1);
  const result = choicesFrom(masks, scores, point, last.light);
  if (!result.choices.length) throw new Error('Nothing was found at this place. Try another one, or the brush.');
  return { result, transfer: result.choices.map(c => c.alpha.buffer) };
});
