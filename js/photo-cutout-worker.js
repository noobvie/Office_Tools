/* ---------- Finds the main subject of a photo ------------------------------------------
   The worker of photo-cutout.js. In: { bitmap }. Out: any number of { stage, done, total }, then
   { mask } or { error }. mask is an ImageBitmap whose alpha says how much of each pixel stays.

   Network and weights: IS-Net, https://huggingface.co/imgly/isnet-general-onnx (MIT), in the form with
   8-bit weights by xrds (MIT). Runtime: ONNX Runtime Web (MIT). The npm package @imgly/background-removal
   runs the same network but is under the AGPL, which this site cannot accept.

   The photo stays here. Only the files below are fetched, once: they are kept in Cache Storage, because
   Hugging Face redirects to an address that changes, which the browser's own cache does not recognise.
   Every file is compared with its SHA-256 before use, also when it comes from that cache. To change a
   version, change url, bytes and sha256 together. */
'use strict';

const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
const FILES = {
  // This build runs on the graphics card and on the processor, in one thread, so the page needs no
  // cross-origin isolation.
  runtime: {
    url: ORT + 'ort.webgpu.bundle.min.mjs', bytes: 122491,
    sha256: 'c90275ffcd0e74e8929f527840ce9339399bfd45f11a74887e4b81a893907b70',
  },
  wasm: {
    url: ORT + 'ort-wasm-simd-threaded.asyncify.wasm', bytes: 28747738,
    sha256: 'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec',
  },
  model: {
    url: 'https://huggingface.co/xrds/isnet-general-onnx-int8/resolve/71eff2372ec9c8edbc6ca637ded591423d23b65a/onnx/model_quantized.onnx',
    bytes: 44229662,
    sha256: '3b21a6706dc8d6e4ba9f5b31ebc6940f6c785b58862e27bb25daa9dd4424b87f',
  },
};
const CACHE = 'ot-photo-cutout';
const SIDE = 1024;                          // the network takes and gives square pictures of this size
const MIN_SUBJECT = 0.001;                  // less of the photo than this is noise, not a subject

/* ---- files ---- */

async function isIntact(bytes, { sha256 }) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') === sha256;
}

async function openCache() {
  try {
    const cache = await caches.open(CACHE), wanted = Object.values(FILES).map(f => f.url);
    for (const { url } of await cache.keys()) if (!wanted.includes(url)) await cache.delete(url);     // earlier versions
    return cache;
  } catch {
    return null;                            // private window or no space: downloaded again next time
  }
}

/** onBytes(n) after every n bytes that are there. @returns {Promise<Uint8Array>} */
async function load(file, cache, onBytes) {
  const kept = cache && await cache.match(file.url).catch(() => null);
  if (kept) {
    const bytes = new Uint8Array(await kept.arrayBuffer());
    if (await isIntact(bytes, file)) {
      onBytes(file.bytes);
      return bytes;
    }
  }
  const bytes = new Uint8Array(file.bytes);
  let filled = 0;
  try {
    const response = await fetch(file.url);
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const reader = response.body.getReader();
    for (let part; !(part = await reader.read()).done; filled += part.value.length) {
      bytes.set(part.value, filled);        // throws when there is more than expected
      onBytes(part.value.length);
    }
  } catch {
    throw new Error('The AI model could not be downloaded. Check your connection and try again.');
  }
  if (filled !== file.bytes || !await isIntact(bytes, file)) {
    throw new Error('The downloaded AI model is damaged or was changed, so it is not used. Try again.');
  }
  if (cache) await cache.put(file.url, new Response(bytes)).catch(() => {});
  return bytes;
}

/* ---- the network ---- */

let ort = null, session = null;
let useCard = null;                         // the graphics card; null = not known yet

/** False also for an adapter that only imitates a graphics card: the processor is faster by itself. */
async function hasGraphicsCard() {
  try {
    const adapter = await navigator.gpu.requestAdapter();
    return !!adapter && !adapter.info.isFallbackAdapter;
  } catch {
    return false;
  }
}

async function start() {
  const cache = await openCache();
  const total = Object.values(FILES).reduce((sum, f) => sum + f.bytes, 0);
  let done = 0;
  const count = n => { done += n; postMessage({ stage: 'download', done, total }); };
  const [runtime, wasm, model] = await Promise.all(Object.values(FILES).map(file => load(file, cache, count)));
  postMessage({ stage: 'start' });
  if (!ort) {
    const url = URL.createObjectURL(new Blob([runtime], { type: 'text/javascript' }));
    try {
      ort = await import(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    ort.env.logLevel = 'error';
    Object.assign(ort.env.wasm, { numThreads: 1, wasmBinary: wasm });
  }
  session = await ort.InferenceSession.create(model, {
    executionProviders: [useCard ? 'webgpu' : 'wasm'], logSeverityLevel: 3,
  });
}

async function run(input) {
  postMessage({ stage: 'find' });
  const { output } = await session.run({ input: new ort.Tensor('float32', input, [1, 3, SIDE, SIDE]) }, ['output']);
  const values = await output.getData();
  if (!values.every(Number.isFinite)) throw new Error('The AI model gave no usable result.');
  return values;
}

/** @returns {Promise<Float32Array>} 0 = background to 1 = subject, for each pixel */
async function infer(input) {
  if (useCard === null) useCard = await hasGraphicsCard();
  try {
    if (!session) await start();
    return await run(input);
  } catch (e) {
    if (!useCard || !ort) throw e;          // without ort, a download failed
    // A driver problem, or too little graphics memory. The processor gives the same result, only later.
    useCard = false;
    session = null;
    await start();
    return run(input);
  }
}

/* ---- pixels ---- */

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

async function findSubject(bitmap) {
  const canvas = new OffscreenCanvas(SIDE, SIDE), ctx = canvas.getContext('2d', { willReadFrequently: true });
  const values = await infer(toInput(ctx, bitmap));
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
  return canvas.transferToImageBitmap();
}

onmessage = async ({ data: { bitmap } }) => {
  try {
    const mask = await findSubject(bitmap);
    postMessage({ mask }, [mask]);
  } catch (e) {
    postMessage({ error: e.message || String(e) });
  }
};
